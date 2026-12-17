#!/usr/bin/env node
/**
 * Phase-3 Capability Advert Example (Node.js)
 * -------------------------------------------
 * A minimal module that advertises the "camera" namespace (de.cap/1):
 *   - sets the "ch" hash in its module ID message,
 *   - answers MODULE_CAPABILITIES {r:true} requests,
 *   - runs CAPABILITY_INVOKE for camera.capture / camera.record,
 *   - publishes `recording` state and fires camera.captured events.
 *
 * Used by the Phase-3 bench scenarios (TASK-P3-02 registry, TASK-P3-03
 * invoke/result). No real camera is needed - capture just logs.
 *
 * Usage:
 *   node cap_camera.js [de_comm_port] [listen_port]
 *
 * Defaults: de_comm_port=60000, listen_port=61211
 */

const path = require('path');
const {
    TYPE_AndruavMessage_ID,
} = require(path.join(__dirname, '..', 'nodejs', 'messages.js'));
const CModule = require(path.join(__dirname, '..', 'nodejs', 'de_module.js'));
const { CFacade_Base } = require(path.join(__dirname, '..', 'nodejs', 'de_facade_base.js'));
const { SUCCESS_CONSOLE_BOLD_TEXT, SUCCESS_CONSOLE_TEXT, INFO_CONSOLE_TEXT, NORMAL_CONSOLE_TEXT } = require(path.join(__dirname, '..', 'nodejs', 'colors.js'));

const MODULE_CLASS_GENERIC = "gen";
const MODULE_KEY           = "capcamera002";
const MODULE_VERSION       = "0.0.1";

const DEFAULT_UDP_DATABUS_PACKET_SIZE = 8192;
const DEFAULT_DE_COMM_PORT            = 60000;
const DEFAULT_LISTEN_PORT             = 61211;

// Subscribe to the registration handshake; the capability helper adds
// MODULE_CAPABILITIES / CAPABILITY_INVOKE itself in setCapabilities().
const MESSAGE_FILTER = [
    TYPE_AndruavMessage_ID,
];

const ADVERT = {
    schema: "de.cap/1",
    ns: "camera",
    module: "cap_camera_example",
    ver: MODULE_VERSION,
    actions: {
        capture: {
            desc: "Take photos",
            params: {
                count:       { type: "int", min: 1, max: 100, default: 1 },
                interval_ms: { type: "int", min: 0, max: 60000, default: 0, unit: "ms" },
            },
            timeout_s: 10,
        },
        record: { params: { on: { type: "bool" } } },
    },
    events: {
        captured: { payload: { file: { type: "string" },
                               pos: { type: "geo", optional: true } } },
    },
    state: { recording: { type: "bool" } },
};

const cModule = new CModule();
const facade  = new CFacade_Base(cModule);
let exit_me = false;
let recording = false;
let stateTimer = null;
let shutdownPromise = null;

function generateRandomModuleId() {
    return Array.from({ length: 12 }, () => Math.floor(Math.random() * 10)).join('');
}

function onInvoke(ns, act, params) {
    // returns { data, err } - err non-empty fails the invoke
    console.log(`${INFO_CONSOLE_TEXT}INVOKE ${ns}.${act} params=${JSON.stringify(params)}${NORMAL_CONSOLE_TEXT}`);

    if (act === "capture") {
        const count = params.count || 1;
        for (let i = 0; i < count; ++i) {
            facade.fireEvent("camera", "captured",
                { file: `cap_${i}.jpg`, pos: null, n: i });
        }
        return { data: { file: `cap_${count - 1}.jpg`, count }, err: "" };
    }
    if (act === "record") {
        recording = !!params.on;
        facade.publishState("camera", { recording });
        return { data: { recording }, err: "" };
    }
    return { data: null, err: `unhandled action ${ns}.${act}` };
}

function onMessage(message, len, jMsg) {
    // CAPABILITY_* messages are handled inside CModule already.
}

function main() {
    const shutdown = () => {
        if (shutdownPromise) return;

        shutdownPromise = (async () => {
            if (stateTimer) clearInterval(stateTimer);
            await cModule.uninit();
            console.log(SUCCESS_CONSOLE_BOLD_TEXT + "Capability Camera EXIT" + NORMAL_CONSOLE_TEXT);
            process.exit(0);
        })();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    const de_comm_port = process.argv[2] ? parseInt(process.argv[2]) : DEFAULT_DE_COMM_PORT;
    const listen_port  = process.argv[3] ? parseInt(process.argv[3]) : DEFAULT_LISTEN_PORT;

    const module_id = generateRandomModuleId();

    console.log();
    console.log(SUCCESS_CONSOLE_BOLD_TEXT
        + "=================== Capability Camera Example (node) ==================="
        + NORMAL_CONSOLE_TEXT);
    console.log(`${INFO_CONSOLE_TEXT}module_id=${module_id}  key=${MODULE_KEY}  ns=camera${NORMAL_CONSOLE_TEXT}`);

    cModule.m_OnReceive = onMessage;

    cModule.defineModule(
        MODULE_CLASS_GENERIC,
        module_id,
        MODULE_KEY,
        MODULE_VERSION,
        MESSAGE_FILTER,
    );

    // Phase-3: the advert. Must come before init() so the ID message
    // already carries "ch".
    if (!facade.setCapabilities([ADVERT])) {
        console.log("bad advert - exit");
        return;
    }
    facade.onInvoke(onInvoke);

    cModule.init(
        "127.0.0.1", de_comm_port,
        "0.0.0.0", listen_port,
        DEFAULT_UDP_DATABUS_PACKET_SIZE,
    );

    console.log(SUCCESS_CONSOLE_TEXT + "Advertising ns=camera. (Ctrl+C to quit)" + NORMAL_CONSOLE_TEXT);

    // exercise publish_state at a low rate so the registry delta path can
    // be watched on the GCS
    stateTimer = setInterval(() => {
        facade.publishState("camera", { recording });
    }, 1000);
}

main();
