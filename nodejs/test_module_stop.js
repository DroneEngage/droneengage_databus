'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const { spawn } = require('child_process');
const path = require('path');

const CModule = require('./de_module.js');
const {
    ANDRUAV_PROTOCOL_MESSAGE_CMD,
    ANDRUAV_PROTOCOL_MESSAGE_TYPE,
    JSON_INTERMODULE_STOP,
    TYPE_AndruavMessage_DUMMY,
    TYPE_AndruavModule_ID
} = require('./messages.js');

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

class LocalBus {
    constructor() {
        this.socket = dgram.createSocket('udp4');
        this.messages = [];
        this.errors = [];
        this.port = 0;
    }

    async open() {
        this.socket.on('message', (data) => {
            if (data.length < 2) return;
            try {
                this.messages.push(JSON.parse(data.slice(2).toString()));
            } catch (error) {
                this.errors.push(error);
            }
        });

        await new Promise((resolve, reject) => {
            this.socket.once('error', reject);
            this.socket.bind(0, '127.0.0.1', resolve);
        });
        this.port = this.socket.address().port;
    }

    close() {
        try {
            this.socket.close();
        } catch (error) {
        }
    }
}

function isModuleID(message) {
    return message[ANDRUAV_PROTOCOL_MESSAGE_TYPE] === TYPE_AndruavModule_ID
        && message[ANDRUAV_PROTOCOL_MESSAGE_CMD]
        && typeof message[ANDRUAV_PROTOCOL_MESSAGE_CMD] === 'object';
}

function hasStopFlag(message) {
    return isModuleID(message)
        && message[ANDRUAV_PROTOCOL_MESSAGE_CMD][JSON_INTERMODULE_STOP] === true;
}

async function waitForMessage(bus, predicate, timeoutMs = 2000, startIndex = 0) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        for (let index = startIndex; index < bus.messages.length; index++) {
            if (predicate(bus.messages[index])) {
                return { index, message: bus.messages[index] };
            }
        }
        await sleep(5);
    }
    throw new Error('timed out waiting for a UDP message');
}

function startModule(bus) {
    const module = new CModule();
    module.defineModule('gen', 'TESTJS', 'testkey', '1', []);
    module.init('127.0.0.1', bus.port, '127.0.0.1', 0, 8192);
    return module;
}

async function cleanupModule(module, bus) {
    if (module) await module.uninit();
    if (bus) bus.close();
}

test('uninit before init and a second uninit send nothing and raise no error', async (t) => {
    const bus = new LocalBus();
    await bus.open();
    let module;
    t.after(() => cleanupModule(module, bus));

    module = new CModule();
    assert.equal(await module.uninit(), true);
    await sleep(50);
    assert.equal(bus.messages.length, 0);

    module = startModule(bus);
    await waitForMessage(bus, isModuleID);
    await module.uninit();
    await waitForMessage(bus, hasStopFlag);
    await sleep(100);
    const countBeforeSecondUninit = bus.messages.length;

    assert.equal(await module.uninit(), true);
    await sleep(100);
    assert.equal(bus.messages.length, countBeforeSecondUninit);
});

test('the final ID has q true and the initial ID does not', async (t) => {
    const bus = new LocalBus();
    await bus.open();
    let module;
    t.after(() => cleanupModule(module, bus));

    module = startModule(bus);
    const initial = await waitForMessage(bus, isModuleID);
    assert.equal(initial.message[ANDRUAV_PROTOCOL_MESSAGE_CMD][JSON_INTERMODULE_STOP], undefined);

    await module.uninit();
    const final = await waitForMessage(bus, hasStopFlag, 2000, initial.index + 1);
    assert.equal(final.message[ANDRUAV_PROTOCOL_MESSAGE_CMD][JSON_INTERMODULE_STOP], true);
    assert.ok(final.index > initial.index);
});

test('no message follows the final ID during or after uninit', async (t) => {
    const bus = new LocalBus();
    await bus.open();
    let module;
    t.after(() => cleanupModule(module, bus));

    module = startModule(bus);
    await waitForMessage(bus, isModuleID);

    const udpClient = module.cUDPClient;
    const originalQueueSend = udpClient.queueSend.bind(udpClient);
    udpClient.queueSend = (msg, length, isFinal) => {
        if (!isFinal) return originalQueueSend(msg, length, isFinal);
        return sleep(150).then(() => originalQueueSend(msg, length, isFinal));
    };

    const uninitPromise = module.uninit();
    const createdDuringStop = module.createJSONID(false);
    assert.equal(JSON.parse(createdDuringStop)[ANDRUAV_PROTOCOL_MESSAGE_CMD][JSON_INTERMODULE_STOP], true);
    module.sendJMSG('', { x: 1 }, TYPE_AndruavMessage_DUMMY, true);
    await uninitPromise;

    module.createJSONID(false);
    module.sendJMSG('', { x: 2 }, TYPE_AndruavMessage_DUMMY, true);

    const final = await waitForMessage(bus, hasStopFlag);
    await sleep(1100);
    assert.deepEqual(bus.messages.slice(final.index + 1), []);
});

function waitForChildExit(child, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('child process did not exit'));
        }, timeoutMs);

        child.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.once('exit', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
        });
    });
}

test('a child that exits after the uninit promise delivers the final ID in 10 of 10 runs', async () => {
    const modulePath = path.join(__dirname, 'de_module.js');

    for (let run = 0; run < 10; run++) {
        const bus = new LocalBus();
        await bus.open();
        const childCode = `
            const CModule = require(${JSON.stringify(modulePath)});
            const cModule = new CModule();
            cModule.defineModule('gen', 'STOPCHILD', 'stopkey', '1', []);
            cModule.init('127.0.0.1', ${bus.port}, '127.0.0.1', 0, 8192);
            setTimeout(() => {
                cModule.uninit().then(() => process.exit(0));
            }, 50);
        `;
        const child = spawn(process.execPath, ['-e', childCode], {
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let childOutput = '';
        child.stdout.on('data', data => { childOutput += data; });
        child.stderr.on('data', data => { childOutput += data; });

        const exit = await waitForChildExit(child, 4000);
        assert.equal(exit.code, 0, `run ${run}: ${childOutput}`);
        assert.equal(exit.signal, null, `run ${run}: ${childOutput}`);
        await waitForMessage(bus, hasStopFlag, 1000);
        bus.close();
    }
});
