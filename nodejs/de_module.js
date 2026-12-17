const dgram = require('dgram');
const { EventEmitter } = require('events');
const AsyncLock = require('async-lock');

const { ANDRUAV_PROTOCOL_TARGET_ID, ANDRUAV_PROTOCOL_MESSAGE_TYPE, ANDRUAV_PROTOCOL_MESSAGE_CMD, INTERMODULE_ROUTING_TYPE, CMD_COMM_SYSTEM, CMD_COMM_GROUP, CMD_COMM_INDIVIDUAL, CMD_TYPE_INTERMODULE, JSON_INTERMODULE_MODULE_KEY, JSON_INTERMODULE_MODULE_ID, JSON_INTERMODULE_MODULE_CLASS, JSON_INTERMODULE_MODULE_MESSAGES_LIST, JSON_INTERMODULE_MODULE_FEATURES, JSON_INTERMODULE_HARDWARE_ID, JSON_INTERMODULE_HARDWARE_TYPE, JSON_INTERMODULE_VERSION, JSON_INTERMODULE_RESEND, JSON_INTERMODULE_TIMESTAMP_INSTANCE, JSON_INTERMODULE_PARTY_RECORD, JSON_INTERMODULE_STOP, TYPE_AndruavModule_ID, TYPE_AndruavMessage_DUMMY, TYPE_AndruavMessage_Sync_EventFire, TYPE_AndruavMessage_MODULE_CAPABILITIES, TYPE_AndruavMessage_CAPABILITY_INVOKE, TYPE_AndruavMessage_CAPABILITY_RESULT, TYPE_AndruavMessage_MODULE_STATE, ANDRUAV_PROTOCOL_SENDER_COMM_SERVER, ANDRUAV_PROTOCOL_SENDER, ANDRUAV_PROTOCOL_GROUP_ID } = require('./messages.js');
const capSchema = require('./cap_schema.js');
const { MODULE_FEATURE_RECEIVING_TELEMETRY, MODULE_FEATURE_SENDING_TELEMETRY, MODULE_FEATURE_CAPTURE_IMAGE, MODULE_FEATURE_CAPTURE_VIDEO, MODULE_FEATURE_GPIO, MODULE_FEATURE_AI_RECOGNITION, MODULE_FEATURE_TRACKING, MODULE_FEATURE_P2P, MODULE_CLASS_COMM, MODULE_CLASS_FCB, MODULE_CLASS_VIDEO, MODULE_CLASS_P2P, MODULE_CLASS_GENERIC, MODULE_CLASS_GPIO, MODULE_CLASS_A_RECOGNITION, MODULE_CLASS_TRACKING, MODULE_CLASS_VIEWLINK } = require('./messages.js');
const { SUCCESS_CONSOLE_BOLD_TEXT, SUCCESS_CONSOLE_TEXT, INFO_CONSOLE_TEXT, NORMAL_CONSOLE_TEXT } = require('./colors.js');
const CUDPClient = require('./udpClient');

const HARDWARE_TYPE_UNDEFINED = 0;
const HARDWARE_TYPE_CPU = 1;
const UNINIT_TOTAL_TIMEOUT_MS = 1000;
const UNINIT_CLOSE_RESERVE_MS = 100;

function waitForPromise(promise, timeoutMs) {
    return new Promise((resolve) => {
        let finished = false;
        const timer = setTimeout(() => {
            if (finished) return;
            finished = true;
            resolve(false);
        }, timeoutMs);

        Promise.resolve(promise).then(
            (value) => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                resolve(value !== false);
            },
            () => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                resolve(false);
            }
        );
    });
}

class CModule extends EventEmitter {
    constructor() {
        super();
        if (CModule._instance) {
            return CModule._instance;
        }
        CModule._instance = this;

        this.m_module_class = "";
        this.m_module_id = "";
        this.m_module_key = "";
        this.m_module_version = "";
        this.m_message_filter = {};
        this.cUDPClient = null;
        this.m_party_id = "";
        this.m_group_id = "";
        this.m_OnReceive = null;
        this.m_stop_announced = false;
        this.m_initialized = false;
        this.m_uninit_promise = null;
        this.m_stdinValues = {};
        this.m_FirstReceived = false;
        this.m_module_features = [];
        this.m_hardware_serial = "";
        this.m_hardware_serial_type = 0;
        this.m_instance_time_stamp = Date.now();
        this.m_lock = new AsyncLock();
        // Phase-3 capability helper state
        this.m_capability_adverts = [];      // raw strings, as sent
        this.m_capability_parsed = [];       // parsed, same order
        this.m_capability_hash = "";
        this.m_on_invoke = null;
        this.m_capabilities_sent = false;
        this.m_invoke_results = new Map();   // id -> result, last 64 kept
        this.m_invoke_inflight = new Set();
        this.m_event_counter = 0;
        return CModule._instance;
    }

    init(target_ip, broadcasts_port, host, listening_port, chunk_size) {
        this.m_stop_announced = false;
        this.m_initialized = false;
        this.m_uninit_promise = null;
        this.cUDPClient = new CUDPClient();
        this.cUDPClient.init(target_ip, broadcasts_port, host, listening_port, chunk_size, this.onReceive.bind(this));
        this.createJSONID(true);
        this.cUDPClient.start();
        this.m_initialized = true;
        return true;
    }

    uninit() {
        if (!this.m_initialized || !this.cUDPClient) {
            return Promise.resolve(true);
        }
        if (this.m_uninit_promise) {
            return this.m_uninit_promise;
        }

        this.m_stop_announced = true;
        const udpClient = this.cUDPClient;
        this.m_uninit_promise = (async () => {
            const deadline = Date.now() + UNINIT_TOTAL_TIMEOUT_MS;
            const stopID = this.createJSONID(false);
            const sendPromise = udpClient.sendFinalJsonId(stopID);
            const sent = await waitForPromise(sendPromise, UNINIT_TOTAL_TIMEOUT_MS - UNINIT_CLOSE_RESERVE_MS);
            if (!sent) {
                console.log("DEBUG: final module ID send timed out");
            }
            const closeTimeout = Math.max(1, deadline - Date.now());
            await waitForPromise(udpClient.stop(), closeTimeout);
            this.m_initialized = false;
            return true;
        })();
        return this.m_uninit_promise;
    }

    defineModule(module_class, module_id, module_key, module_version, message_filter) {
        this.m_module_class = module_class;
        this.m_module_id = module_id;
        this.m_module_key = module_key;
        this.m_module_version = module_version;
        this.m_message_filter = message_filter;
    }

    addModuleFeatures(feature) {
        this.m_module_features.push(feature);
    }

    setHardware(hardware_serial, hardware_serial_type) {
        this.m_hardware_serial = hardware_serial;
        this.m_hardware_serial_type = hardware_serial_type;
    }

    sendMSG(msg, length) {
        return this.cUDPClient.sendMSG(msg, length);
    }

    sendSysMsg(jmsg, andruav_message_id) {
        const full_message = {
            [ANDRUAV_PROTOCOL_TARGET_ID]: ANDRUAV_PROTOCOL_SENDER_COMM_SERVER,
            [INTERMODULE_ROUTING_TYPE]: CMD_COMM_SYSTEM,
            [ANDRUAV_PROTOCOL_MESSAGE_TYPE]: andruav_message_id,
            [ANDRUAV_PROTOCOL_MESSAGE_CMD]: jmsg
        };
        const msg = JSON.stringify(full_message);
        this.sendMSG(Buffer.from(msg), msg.length);
    }

    sendJMSG(targetPartyID, jmsg, andruav_message_id, internal_message) {
        this.m_lock.acquire('lock', (done) => {
            const fullMessage = {};
            let msg_routing_type = CMD_COMM_GROUP;

            if (internal_message) {
                msg_routing_type = CMD_TYPE_INTERMODULE;
            } else if (targetPartyID) {
                msg_routing_type = CMD_COMM_INDIVIDUAL;
            }

            fullMessage[JSON_INTERMODULE_MODULE_KEY] = this.m_module_key;
            fullMessage[ANDRUAV_PROTOCOL_TARGET_ID] = targetPartyID;
            fullMessage[INTERMODULE_ROUTING_TYPE] = msg_routing_type;
            fullMessage[ANDRUAV_PROTOCOL_MESSAGE_TYPE] = andruav_message_id;
            fullMessage[ANDRUAV_PROTOCOL_MESSAGE_CMD] = jmsg;

            const msg = JSON.stringify(fullMessage);
            console.log(`sendJMSG: ${msg}`);
            this.sendMSG(Buffer.from(msg), msg.length);
            done();
        });
    }

    sendBMSG(targetPartyID, bmsg, bmsg_length, andruav_message_id, internal_message, message_cmd) {
        this.m_lock.acquire('lock', (done) => {
            const fullMessage = {};
            let msg_routing_type = CMD_COMM_GROUP;

            if (internal_message) {
                msg_routing_type = CMD_TYPE_INTERMODULE;
            } else if (targetPartyID) {
                msg_routing_type = CMD_COMM_INDIVIDUAL;
            }

            fullMessage[JSON_INTERMODULE_MODULE_KEY] = this.m_module_key;
            fullMessage[ANDRUAV_PROTOCOL_TARGET_ID] = targetPartyID;
            fullMessage[INTERMODULE_ROUTING_TYPE] = msg_routing_type;
            fullMessage[ANDRUAV_PROTOCOL_MESSAGE_TYPE] = andruav_message_id;
            fullMessage[ANDRUAV_PROTOCOL_MESSAGE_CMD] = message_cmd;

            const json_msg = JSON.stringify(fullMessage);
            let msg = Buffer.from(json_msg + '\0');

            if (bmsg_length) {
                msg = Buffer.concat([msg, bmsg]);
            }

            this.sendMSG(msg, msg.length);
            done();
        });
    }

    sendMREMSG(command_type) {
        this.m_lock.acquire('lock', (done) => {
            const json_msg = {
                [JSON_INTERMODULE_MODULE_KEY]: this.m_module_key,
                [INTERMODULE_ROUTING_TYPE]: CMD_TYPE_INTERMODULE,
                [ANDRUAV_PROTOCOL_MESSAGE_TYPE]: TYPE_AndruavModule_RemoteExecute,
                [ANDRUAV_PROTOCOL_MESSAGE_CMD]: { "C": command_type }
            };

            const msg = JSON.stringify(json_msg);
            this.sendMSG(Buffer.from(msg), msg.length);
            done();
        });
    }

    forwardMSG(message, datalength) {
        this.sendMSG(message, datalength);
    }

    onReceive(message, len) {
        // print(f"RX MSG: :len {len}:{message}");

        try {
            // The JSON header is always null-terminated; any binary payload (not
            // currently used by this module) would follow the null terminator.
            const null_index = message.indexOf(0);
            const json_part = (null_index !== -1) ? message.slice(0, null_index) : message;
            const jMsg = JSON.parse(json_part.toString());

            // print(f"RX MSG: jMsg{json.dumps(jMsg)}");

            if (!(ANDRUAV_PROTOCOL_MESSAGE_TYPE in jMsg) || !(INTERMODULE_ROUTING_TYPE in jMsg)) {
                return;
            }

            if (jMsg[INTERMODULE_ROUTING_TYPE] === CMD_TYPE_INTERMODULE) {
                /*
                    CMD_TYPE_INTERMODULE messages section.
                    These messages are sent by other modules to be consumed only
                    by modules and not to be sent outside DroneEngage unit.
                */
                if (!(ANDRUAV_PROTOCOL_MESSAGE_CMD in jMsg)) {
                    return;
                }

                const cmd = jMsg[ANDRUAV_PROTOCOL_MESSAGE_CMD];
                const message_type = jMsg[ANDRUAV_PROTOCOL_MESSAGE_TYPE];

                if (message_type === TYPE_AndruavModule_ID) {
                    if (!(JSON_INTERMODULE_PARTY_RECORD in cmd)) {
                        return;
                    }
                    const moduleID = cmd[JSON_INTERMODULE_PARTY_RECORD];

                    if (!(ANDRUAV_PROTOCOL_SENDER in moduleID) || !(ANDRUAV_PROTOCOL_GROUP_ID in moduleID)) {
                        return;
                    }

                    this.m_party_id = moduleID[ANDRUAV_PROTOCOL_SENDER];
                    this.m_group_id = moduleID[ANDRUAV_PROTOCOL_GROUP_ID];

                    if (!this.m_FirstReceived) {
                        console.log(SUCCESS_CONSOLE_BOLD_TEXT + " ** Communicator Server Found: " + SUCCESS_CONSOLE_TEXT + "m_party_id(" + INFO_CONSOLE_TEXT + this.m_party_id + SUCCESS_CONSOLE_TEXT + ") m_group_id(" + INFO_CONSOLE_TEXT + this.m_group_id + SUCCESS_CONSOLE_TEXT + ")" + NORMAL_CONSOLE_TEXT);
                        this.createJSONID(false);
                        this.m_FirstReceived = true;
                        // Phase-3: publish the advert once on registration
                        if (!this.m_capabilities_sent && this.m_capability_adverts.length) {
                            this.m_capabilities_sent = true;
                            this._sendCapabilities();
                        }
                    }

                    if (this.m_OnReceive) {
                        this.m_OnReceive(message, len, jMsg);
                    }
                    return;
                } else if (message_type === TYPE_AndruavMessage_MODULE_CAPABILITIES) {
                    // de_comm asking for the advert (P3-01). Helper-owned:
                    // not forwarded to the module's m_OnReceive.
                    if (cmd.r === true) this._sendCapabilities();
                    return;
                } else if (message_type === TYPE_AndruavMessage_CAPABILITY_INVOKE) {
                    this._handleInvoke(cmd);
                    return;
                } else if (message_type === TYPE_AndruavMessage_DUMMY) {
                    console.log(` TYPE_AndruavMessage_DUMMY ${message}`);
                }
            }

            if (this.m_OnReceive) {
                this.m_OnReceive(message, len, jMsg);
            }

        } catch (e) {
            console.error(`ERROR: ${e}`);
        }
    }

    appendExtraField(name, ms) {
        this.m_stdinValues[name] = ms;
    }

    createJSONID(reSend) {
        /*
        Create TYPE_AndruavModule_ID - JSON message
        This message is essential to identify module to de-Communicator.
        */

        const json_msg = {};
        json_msg[INTERMODULE_ROUTING_TYPE] = CMD_TYPE_INTERMODULE;
        json_msg[ANDRUAV_PROTOCOL_MESSAGE_TYPE] = TYPE_AndruavModule_ID;

        const ms = {
            [JSON_INTERMODULE_MODULE_ID]: this.m_module_id,
            [JSON_INTERMODULE_MODULE_CLASS]: this.m_module_class,
            [JSON_INTERMODULE_MODULE_MESSAGES_LIST]: this.m_message_filter,
            [JSON_INTERMODULE_MODULE_FEATURES]: this.m_module_features,
            [JSON_INTERMODULE_MODULE_KEY]: this.m_module_key
        };

        // Only include hardware fields when a hardware serial has been set
        // (via setHardware). The C++ communicator enters its license-check
        // branch when JSON_INTERMODULE_HARDWARE_ID is present, and expects
        // JSON_INTERMODULE_HARDWARE_TYPE to be an int. Sending empty strings
        // here causes json.exception.type_error.302 on the C++ side.
        if (this.m_hardware_serial) {
            ms[JSON_INTERMODULE_HARDWARE_ID] = this.m_hardware_serial;
            ms[JSON_INTERMODULE_HARDWARE_TYPE] = this.m_hardware_serial_type;
        }
        ms[JSON_INTERMODULE_VERSION] = this.m_module_version;
        ms[JSON_INTERMODULE_RESEND] = reSend;
        ms[JSON_INTERMODULE_TIMESTAMP_INSTANCE] = this.m_instance_time_stamp;
        if (this.m_stop_announced) {
            ms[JSON_INTERMODULE_STOP] = true;
        }

        for (const [key, value] of Object.entries(this.m_stdinValues)) {
            ms[key] = value;
        }

        json_msg[ANDRUAV_PROTOCOL_MESSAGE_CMD] = ms;

        // Store the message into cUDPClient
        const jsonID = JSON.stringify(json_msg);
        this.cUDPClient.setJsonId(jsonID);
        return jsonID;
    }

    // ------------------------------------------------------------------
    // Phase-3 capability advert helpers (de.cap/1)
    // ------------------------------------------------------------------

    _capAddToFilter(msg_id) {
        if (!Array.isArray(this.m_message_filter)) this.m_message_filter = [];
        if (!this.m_message_filter.includes(msg_id)) this.m_message_filter.push(msg_id);
    }

    /**
     * Register this module's de.cap/1 advert(s) - one per namespace.
     * Validates each advert, derives the "ch" hash carried in the module
     * ID message, and subscribes MODULE_CAPABILITIES / CAPABILITY_INVOKE.
     * Returns false (+ log) when any advert fails validation.
     */
    setCapabilities(adverts) {
        const { strings, parsed } = capSchema.capNormalizeAdverts(adverts);
        for (let i = 0; i < strings.length; ++i) {
            if (Buffer.byteLength(strings[i], 'utf8') > capSchema.CAP_ADVERT_MAX_BYTES) {
                console.log(`setCapabilities: advert exceeds ${capSchema.CAP_ADVERT_MAX_BYTES} bytes`);
                return false;
            }
            const err = capSchema.capValidateAdvert(parsed[i]);
            if (err) {
                console.log(`setCapabilities: invalid advert: ${err}`);
                return false;
            }
        }

        this.m_capability_adverts = strings;
        this.m_capability_parsed = parsed;
        this.m_capability_hash = capSchema.capAdvertHash(strings);

        // the ID message only carries the hash; the full adverts go on 6542
        this.appendExtraField("ch", this.m_capability_hash);

        this._capAddToFilter(TYPE_AndruavMessage_MODULE_CAPABILITIES);
        this._capAddToFilter(TYPE_AndruavMessage_CAPABILITY_INVOKE);

        if (this.cUDPClient) this.createJSONID(false);

        // registered already (party known)? send the advert now - the normal
        // path sends it once when the first ID reply arrives
        if (this.m_party_id && !this.m_capabilities_sent) {
            this.m_capabilities_sent = true;
            this._sendCapabilities();
        }

        return true;
    }

    /**
     * handler(ns, act, params) -> {data, err} or a Promise of it.
     * Params arrive validated (defaults filled). Results are idempotent:
     * a repeated invoke id replays the cached result without re-running.
     */
    onInvoke(handler) {
        this.m_on_invoke = handler;
    }

    /** MODULE_STATE 6545: changed keys (or a full snapshot), intermodule. */
    publishState(ns, changed, full = false) {
        const msg = { ns, s: changed };
        if (full) msg.full = true;
        this.sendJMSG("", msg, TYPE_AndruavMessage_MODULE_STATE, true);
    }

    /** Sync_EventFire d="<ns>.<ev>", ed=payload, fresh nonce n, no scope. */
    fireEvent(ns, ev, payload) {
        const nonce = `${Date.now()}-${++this.m_event_counter}`;
        const msg = { d: `${ns}.${ev}`, ed: payload, n: nonce };
        this.sendJMSG("", msg, TYPE_AndruavMessage_Sync_EventFire, true);
    }

    _sendCapabilities() {
        this.sendJMSG("", { caps: this.m_capability_adverts.slice(), ch: this.m_capability_hash },
            TYPE_AndruavMessage_MODULE_CAPABILITIES, true);
    }

    _sendInvokeResult(result) {
        this.sendJMSG("", result, TYPE_AndruavMessage_CAPABILITY_RESULT, true);
    }

    _cacheInvokeResult(id, result) {
        this.m_invoke_results.delete(id);
        this.m_invoke_results.set(id, result);
        while (this.m_invoke_results.size > 64) {
            this.m_invoke_results.delete(this.m_invoke_results.keys().next().value);
        }
    }

    /** CAPABILITY_INVOKE {id, ns, act, p, dl}. Idempotent by "id". */
    _handleInvoke(cmd) {
        const id = typeof cmd.id === 'string' ? cmd.id : "";
        const ns = cmd.ns || "";
        let act = cmd.act || "";
        const with_ = (cmd.p && typeof cmd.p === 'object') ? cmd.p : {};
        let dl = (typeof cmd.dl === 'number' && cmd.dl > 0) ? cmd.dl : 10;

        if (!id) return;

        if (this.m_invoke_results.has(id)) {
            // idempotent replay - never run the handler twice
            this._sendInvokeResult(this.m_invoke_results.get(id));
            return;
        }
        if (this.m_invoke_inflight.has(id)) return;
        this.m_invoke_inflight.add(id);

        const fail = (err) => {
            this.m_invoke_inflight.delete(id);
            const result = { id, ok: false, err };
            this._cacheInvokeResult(id, result);
            this._sendInvokeResult(result);
        };

        // resolve "<ns>.<act>" in the adverts
        let action = null;
        for (const advert of this.m_capability_parsed) {
            if (advert.ns === ns) {
                action = capSchema.capFindAction(advert, act);
                if (action) act = capSchema.capCanonicalAction(advert, act);   // alias -> current name
                break;
            }
        }

        if (!action) {
            fail(`unknown action ${ns}.${act}`);
            return;
        }

        const { errors, filled } = capSchema.capCheckParams(action.params || {}, with_);
        if (errors.length) {
            fail(`invalid params: ${errors.join('; ')}`);
            return;
        }

        const handler = this.m_on_invoke;
        if (!handler) {
            fail("no invoke handler");
            return;
        }

        // run the handler off the receive callback; the deadline sends a
        // timeout result while the handler keeps running - its late
        // result is dropped and logged
        const run = Promise.resolve()
            .then(() => handler(ns, act, filled))
            .then(({ data, err }) => (err ? { ok: false, err } : { ok: true, data }))
            .catch((e) => ({ ok: false, err: `handler exception: ${e}` }));

        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            this.m_invoke_inflight.delete(id);
            const result = { id, ok: false, err: "timeout" };
            this._cacheInvokeResult(id, result);
            this._sendInvokeResult(result);
        }, dl * 1000);
        if (timer.unref) timer.unref();

        run.then((res) => {
            clearTimeout(timer);
            this.m_invoke_inflight.delete(id);
            if (timedOut) {
                console.log(`capability invoke ${id} (${ns}.${act}) finished after its deadline - result dropped`);
                return;
            }
            const result = { id, ...res };
            this._cacheInvokeResult(id, result);
            this._sendInvokeResult(result);
        });
    }
}

// Need TYPE_AndruavModule_RemoteExecute for sendMREMSG
const { TYPE_AndruavModule_RemoteExecute } = require('./messages.js');

module.exports = CModule;
