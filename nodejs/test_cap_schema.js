/**
 * de.cap/1 advert validator tests (TASK-PF-02 resources/event_patterns,
 * TASK-PF-01 action "claim") — mirror of de_databus/python/test_cap_schema.py.
 * Run: node --test test_cap_schema.js   (from de_databus/nodejs/)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    capMatchEventPattern,
    capValidateAdvert
} = require('./cap_schema.js');

const PF02_ADVERT = {
    schema: 'de.cap/1',
    ns: 'gpio',
    module: 'droneengage_rpi_gpio', ver: '1.4.1',
    actions: {
        write: { params: { pin: { type: ['string', 'int'] },
                           value: { type: 'int', min: 0 } } },
        read:  { params: { pin: { type: ['string', 'int'] } } },
    },
    resources: { led: 'out', servo: 'pwm', btn: 'in' },
    event_patterns: {
        '*.went_on':  { kind: 'fact', payload: { v: { type: 'int' },
                                                 src: { type: 'string' } } },
        '*.went_off': { kind: 'fact', payload: { v: { type: 'int' },
                                                 src: { type: 'string' } } },
        '*.changed':  { kind: 'fact', res: ['pwm'],
                        payload: { v: { type: 'int' },
                                   src: { type: 'string' } } },
        '*.on':       { kind: 'command', res: ['out', 'pwm'] },
        '*.off':      { kind: 'command', res: ['out', 'pwm'] },
        '*.pulse':    { kind: 'command', res: ['out'],
                        payload: { ms: { type: 'int', optional: true,
                                         min: 1, max: 4000 } } },
        '*.set':      { kind: 'command', res: ['pwm'],
                        payload: { v: { type: 'int', min: 0, max: 1024 } } },
    },
    state: { led: { type: 'int' }, servo: { type: 'int' },
             btn: { type: 'int' } },
};

const PRE_PF02_ADVERT = {
    schema: 'de.cap/1',
    ns: 'camera',
    module: 'droneengage_camera', ver: '3.2.1',
    actions: { capture: { params: { count: { type: 'int' } } } },
    events: { captured: { payload: { file: { type: 'string' } } } },
    state: { recording: { type: 'bool' } },
};

const clone = (v) => JSON.parse(JSON.stringify(v));

test('PF-02 advert validates', () => {
    assert.equal(capValidateAdvert(clone(PF02_ADVERT)), '');
});

test('advert with only new keys validates', () => {
    const advert = { schema: 'de.cap/1', ns: 'gpio', module: 'm',
                     ver: '1', resources: { led: 'out' },
                     event_patterns: { '*.went_on': { kind: 'fact' } } };
    assert.equal(capValidateAdvert(advert), '');
});

test('pre-PF-02 advert unchanged', () => {
    assert.equal(capValidateAdvert(clone(PRE_PF02_ADVERT)), '');
});

test('resources shape', () => {
    let a = clone(PF02_ADVERT);
    a.resources = ['led'];
    assert.notEqual(capValidateAdvert(a), '');
    for (const bad of [{ 'Bad Key': 'out' }, { led: 7 }, { led: 'Out' }]) {
        a = clone(PF02_ADVERT);
        Object.assign(a.resources, bad);
        assert.notEqual(capValidateAdvert(a), '', JSON.stringify(bad));
    }
});

test('event pattern keys', () => {
    for (const badKey of ['went_on', '*.*.*', '*.Went_on', '*.' + 'a'.repeat(33)]) {
        const a = clone(PF02_ADVERT);
        a.event_patterns[badKey] = {};
        assert.notEqual(capValidateAdvert(a), '', badKey);
    }
    let a = clone(PF02_ADVERT);
    a.event_patterns = ['*.went_on'];
    assert.notEqual(capValidateAdvert(a), '');
    a = clone(PF02_ADVERT);
    a.event_patterns['*.x'] = 'fact';
    assert.notEqual(capValidateAdvert(a), '');
});

test('pattern fields', () => {
    let a = clone(PF02_ADVERT);
    a.event_patterns['*.on'].kind = 'query';
    assert.notEqual(capValidateAdvert(a), '');
    a = clone(PF02_ADVERT);
    a.event_patterns['*.on'].kind = 3;
    assert.notEqual(capValidateAdvert(a), '');
    a = clone(PF02_ADVERT);
    a.event_patterns['*.on'].res = 'out';
    assert.notEqual(capValidateAdvert(a), '');
    a = clone(PF02_ADVERT);
    a.event_patterns['*.on'].res = ['Out'];
    assert.notEqual(capValidateAdvert(a), '');
    a = clone(PF02_ADVERT);
    a.event_patterns['*.on'].res = [3];
    assert.notEqual(capValidateAdvert(a), '');
    a = clone(PF02_ADVERT);
    a.event_patterns['*.went_on'].desc = 1;
    assert.notEqual(capValidateAdvert(a), '');
    a = clone(PF02_ADVERT);
    a.event_patterns['*.pulse'].payload.ms.type = 'frobnicate';
    assert.notEqual(capValidateAdvert(a), '');
});

test('dotted events key still rejected', () => {
    // the pre-PF-02 fake stays rejected - this is why the keys had to
    // be top-level
    let a = clone(PF02_ADVERT);
    a.events = { '*.went_on': {} };
    assert.notEqual(capValidateAdvert(a), '');
    a = clone(PF02_ADVERT);
    a.events = { 'led.went_on': {} };
    assert.notEqual(capValidateAdvert(a), '');
});

test('match: facts', () => {
    const advert = clone(PF02_ADVERT);
    const match = (key, verb, kind) => capMatchEventPattern(advert, key, verb, kind);
    assert.ok(match('led', 'went_on', 'fact'));
    assert.ok(match('btn', 'went_on', 'fact'));
    // "res" class whitelist: changed is pwm-only
    assert.ok(match('servo', 'changed', 'fact'));
    assert.equal(match('led', 'changed', 'fact'), null);
});

test('match: commands', () => {
    const advert = clone(PF02_ADVERT);
    const match = (key, verb, kind) => capMatchEventPattern(advert, key, verb, kind);
    assert.ok(match('led', 'on', 'command'));
    assert.ok(match('servo', 'set', 'command'));
    // an input resource takes no commands
    assert.equal(match('btn', 'on', 'command'), null);
    assert.equal(match('btn', 'pulse', 'command'), null);
});

test('match: kind never crosses', () => {
    const advert = clone(PF02_ADVERT);
    assert.equal(capMatchEventPattern(advert, 'led', 'on', 'fact'), null);
    assert.equal(capMatchEventPattern(advert, 'led', 'went_on', 'command'), null);
});

test('match: unknown verb and key', () => {
    const advert = clone(PF02_ADVERT);
    assert.equal(capMatchEventPattern(advert, 'led', 'went_onn', 'fact'), null);
    assert.equal(capMatchEventPattern(advert, 'nosuch', 'went_on', 'fact'), null);
});

test('match: kind defaults to fact', () => {
    const advert = clone(PF02_ADVERT);
    advert.event_patterns['*.flipped'] = {};
    assert.ok(capMatchEventPattern(advert, 'led', 'flipped', 'fact'));
    assert.equal(capMatchEventPattern(advert, 'led', 'flipped', 'command'), null);
});

test('match: no patterns no match', () => {
    assert.equal(
        capMatchEventPattern(clone(PRE_PF02_ADVERT), 'led', 'went_on', 'fact'),
        null);
});

test('match: no resources, key unchecked', () => {
    const advert = clone(PF02_ADVERT);
    delete advert.resources;
    assert.ok(capMatchEventPattern(advert, 'anykey', 'went_on', 'fact'));
    assert.ok(capMatchEventPattern(advert, 'anykey', 'on', 'command'));
    assert.ok(capMatchEventPattern(advert, 'anykey', 'set', 'command'));
});

test('match: malformed never crashes', () => {
    let a = clone(PF02_ADVERT);
    a.event_patterns = 5;
    assert.equal(capMatchEventPattern(a, 'led', 'went_on', 'fact'), null);
    a = clone(PF02_ADVERT);
    a.resources = 5;
    assert.equal(capMatchEventPattern(a, 'led', 'went_on', 'fact'), null);
});

// TASK-PF-01: an action may carry "claim": "ns"|"action".
test('claim spellings accepted', () => {
    const a = clone(PF02_ADVERT);
    a.actions.write.claim = 'ns';
    a.actions.read.claim = 'action';
    assert.equal(capValidateAdvert(a), '');
});

test('bad claim rejected', () => {
    for (const bad of ['pin', 1, true, null, ['action'], { c: 'action' }]) {
        const a = clone(PF02_ADVERT);
        a.actions.read.claim = bad;
        assert.notEqual(capValidateAdvert(a), '', JSON.stringify(bad));
    }
});

test('old advert unchanged (claim)', () => {
    assert.equal(capValidateAdvert(clone(PRE_PF02_ADVERT)), '');
});
