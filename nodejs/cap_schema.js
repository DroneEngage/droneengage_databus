/**
 * Phase-3 capability advert dialect ("de.cap/1") - validator subset +
 * advert hash, mirroring de_common/de_databus/cap_schema.cpp.
 *
 * Normative doc: Tasks/mission_planner/Phase-3-Tasks/CAPABILITY_SCHEMA.md
 */

const crypto = require('crypto');

const CAP_SCHEMA_ID = 'de.cap/1';
const CAP_ADVERT_MAX_BYTES = 16 * 1024;
const CAP_NAME_MAX_LEN = 32;

const CAP_SCALAR_TYPES = new Set([
    'bool', 'int', 'number', 'string', 'enum', 'geo', 'array', 'object'
]);

const CAP_NAME_RE = /^[a-z][a-z0-9_]*$/;

/** ch = first 16 hex chars of SHA-256 over the advert strings exactly as
 * sent, joined with '\n' in the order sent. */
function capAdvertHash(adverts) {
    return crypto.createHash('sha256').update(adverts.join('\n'), 'utf8').digest('hex').slice(0, 16);
}

function capIsValidName(name) {
    return typeof name === 'string' && name.length <= CAP_NAME_MAX_LEN && CAP_NAME_RE.test(name);
}

function typeList(param) {
    const t = param.type;
    if (typeof t === 'string') return [t];
    if (Array.isArray(t) && t.length && t.every((e) => typeof e === 'string')) return t.slice();
    return null;
}

function valueMatches(value, typeName) {
    switch (typeName) {
        case 'bool':   return typeof value === 'boolean';
        case 'int':    return typeof value === 'number' && Number.isInteger(value);
        case 'number': return typeof value === 'number';
        case 'string': return typeof value === 'string';
        case 'geo':
            return Array.isArray(value) && value.length === 3
                && value.every((v) => typeof v === 'number');
        case 'enum':
            return ['string', 'number', 'boolean'].includes(typeof value);
        case 'array':  return Array.isArray(value);
        case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
        default:       return false;
    }
}

function checkValue(param, value, path, errors, depth = 0) {
    const types = typeList(param);
    if (!types || !types.length) {
        errors.push(`${path}: schema has no usable 'type'`);
        return;
    }
    // limits belong to the type the value matched (["string","int"] + int)
    const t = types.find((c) => valueMatches(value, c));
    if (t === undefined) {
        errors.push(`${path}: expected ${types.join('|')}`);
        return;
    }
    if (t === 'int' || t === 'number') {
        if (typeof param.min === 'number' && value < param.min)
            errors.push(`${path}: must be >= ${param.min}`);
        if (typeof param.max === 'number' && value > param.max)
            errors.push(`${path}: must be <= ${param.max}`);
    }
    if (t === 'enum' && !(param.values || []).includes(value))
        errors.push(`${path}: not one of the allowed values`);
    if (t === 'array' && param.items && depth < 4) {
        value.forEach((item, i) => checkValue(param.items, item, `${path}[${i}]`, errors, depth + 1));
    }
    if (t === 'object' && param.fields && depth < 4) {
        for (const [fname, fparam] of Object.entries(param.fields)) {
            if (fname in value) {
                checkValue(fparam, value[fname], `${path}.${fname}`, errors, depth + 1);
            } else if (!fparam.optional && !('default' in fparam)) {
                errors.push(`${path}.${fname}: missing required field`);
            }
        }
    }
}

/** Check invoke params against an action's "params" schema.
 * Returns { errors: string[], filled: object } - filled = with + defaults. */
function capCheckParams(paramsSchema, with_) {
    const errors = [];
    const filled = (with_ && typeof with_ === 'object' && !Array.isArray(with_)) ? { ...with_ } : {};

    if (paramsSchema == null) return { errors, filled };
    if (typeof paramsSchema !== 'object' || Array.isArray(paramsSchema)) {
        errors.push('params schema is not an object');
        return { errors, filled };
    }
    if (with_ != null && (typeof with_ !== 'object' || Array.isArray(with_)))
        errors.push('with: expected an object');

    if (with_ && typeof with_ === 'object') {
        for (const key of Object.keys(with_)) {
            if (!(key in paramsSchema)) errors.push(`${key}: unknown param`);
        }
    }

    for (const [name, param] of Object.entries(paramsSchema)) {
        if (with_ && typeof with_ === 'object' && name in with_) {
            checkValue(param, with_[name], name, errors);
        } else if ('default' in param) {
            filled[name] = param.default;
        } else if (!param.optional) {
            errors.push(`${name}: missing required param`);
        }
    }

    return { errors, filled };
}

function validateParam(param, path, depth = 0) {
    if (depth > 4) return `${path}: param nesting too deep`;
    if (typeof param !== 'object' || param === null || Array.isArray(param))
        return `${path}: param must be an object`;
    const types = typeList(param);
    if (!types) return `${path}: missing or invalid 'type'`;
    for (const t of types) {
        if (!CAP_SCALAR_TYPES.has(t)) return `${path}: unknown type '${t}'`;
    }
    if (types.length > 1) {
        for (const t of types) {
            if (['enum', 'geo', 'array', 'object'].includes(t))
                return `${path}: type list allows scalar types only`;
        }
    }
    const t = types[0];
    if (t === 'enum' && (!Array.isArray(param.values) || !param.values.length))
        return `${path}: enum requires a non-empty 'values' array`;
    if (t === 'array' && param.items) {
        const r = validateParam(param.items, `${path}[]`, depth + 1);
        if (r) return r;
    }
    if (t === 'object' && param.fields) {
        if (typeof param.fields !== 'object' || Array.isArray(param.fields))
            return `${path}: 'fields' must be an object`;
        for (const [fname, fparam] of Object.entries(param.fields)) {
            if (!capIsValidName(fname)) return `${path}: bad field name '${fname}'`;
            const r = validateParam(fparam, `${path}.${fname}`, depth + 1);
            if (r) return r;
        }
    }
    if ('min' in param && typeof param.min !== 'number') return `${path}: 'min' must be a number`;
    if ('max' in param && typeof param.max !== 'number') return `${path}: 'max' must be a number`;
    if (typeof param.min === 'number' && typeof param.max === 'number' && param.min > param.max)
        return `${path}: 'min' > 'max'`;
    if ('default' in param) {
        const { errors } = capCheckParams({ [path]: param }, { [path]: param.default });
        if (errors.length) return `${path}: bad default (${errors[0]})`;
    }
    return null;
}

function validateParamMap(map, path) {
    if (typeof map !== 'object' || map === null || Array.isArray(map))
        return `${path} must be an object`;
    for (const [name, param] of Object.entries(map)) {
        if (!capIsValidName(name)) return `${path}: bad name '${name}'`;
        const r = validateParam(param, `${path}.${name}`);
        if (r) return r;
    }
    return null;
}

/** Returns "" on success or an error string. */
function capValidateAdvert(advert) {
    if (typeof advert !== 'object' || advert === null || Array.isArray(advert))
        return 'advert must be an object';
    if (advert.schema !== CAP_SCHEMA_ID)
        return `missing or wrong 'schema' (expected ${CAP_SCHEMA_ID})`;
    if (!capIsValidName(advert.ns)) return "missing or bad 'ns'";
    if (typeof advert.module !== 'string') return "missing 'module'";
    if (typeof advert.ver !== 'string') return "missing 'ver'";

    if (advert.actions !== undefined) {
        if (typeof advert.actions !== 'object' || advert.actions === null)
            return "'actions' must be an object";
        for (const [name, act] of Object.entries(advert.actions)) {
            const path = `actions.${name}`;
            if (!capIsValidName(name)) return `${path}: bad action name`;
            if (typeof act !== 'object' || act === null) return `${path} must be an object`;
            if ('desc' in act && typeof act.desc !== 'string') return `${path}: 'desc' must be a string`;
            if ('timeout_s' in act && !(typeof act.timeout_s === 'number' && act.timeout_s > 0))
                return `${path}: 'timeout_s' must be a positive number`;
            if ('deprecated_alias' in act && typeof act.deprecated_alias !== 'string')
                return `${path}: 'deprecated_alias' must be a string`;
            // TASK-PF-01: "claim" narrows a sensor-lane claim from the
            // whole namespace to this action only ("action"); absent or
            // "ns" keeps the namespace-wide behaviour
            if ('claim' in act && act.claim !== 'ns' && act.claim !== 'action')
                return `${path}: 'claim' must be "ns" or "action"`;
            if ('params' in act) {
                const r = validateParamMap(act.params, `${path}.params`);
                if (r) return r;
            }
        }
    }

    if (advert.events !== undefined) {
        if (typeof advert.events !== 'object' || advert.events === null)
            return "'events' must be an object";
        for (const [name, ev] of Object.entries(advert.events)) {
            const path = `events.${name}`;
            if (!capIsValidName(name)) return `${path}: bad event name`;
            if (typeof ev !== 'object' || ev === null) return `${path} must be an object`;
            if ('payload' in ev) {
                const r = validateParamMap(ev.payload, `${path}.payload`);
                if (r) return r;
            }
        }
    }

    if (advert.state !== undefined) {
        const r = validateParamMap(advert.state, 'state');
        if (r) return r;
    }

    // TASK-PF-02: the event surfaces of dynamic per-resource names
    // "<ns>.<key>.<verb>". Both keys are additive: pre-PF-02 validators
    // ignore unknown top-level keys, so a PF-02 advert still validates
    // (and is forwarded verbatim) by an old de_comm.

    if (advert.resources !== undefined) {
        const resources = advert.resources;
        if (typeof resources !== 'object' || resources === null || Array.isArray(resources))
            return "'resources' must be an object";
        for (const [rname, cls] of Object.entries(resources)) {
            if (!capIsValidName(rname))
                return `resources: bad resource name '${rname}'`;
            if (typeof cls !== 'string' || !capIsValidName(cls))
                return `resources.${rname}: bad class name`;
        }
    }

    if (advert.event_patterns !== undefined) {
        const patterns = advert.event_patterns;
        if (typeof patterns !== 'object' || patterns === null || Array.isArray(patterns))
            return "'event_patterns' must be an object";
        for (const [key, pat] of Object.entries(patterns)) {
            const path = `event_patterns.${key}`;
            // keys are exactly "*.<verb>" with <verb> a cap name
            if (key.length < 3 || key[0] !== '*' || key[1] !== '.'
                || !capIsValidName(key.substring(2)))
                return `${path}: pattern keys must be '*.<verb>'`;
            if (typeof pat !== 'object' || pat === null || Array.isArray(pat))
                return `${path} must be an object`;
            if ('kind' in pat && pat.kind !== 'fact' && pat.kind !== 'command')
                return `${path}: 'kind' must be 'fact' or 'command'`;
            if ('res' in pat) {
                if (!Array.isArray(pat.res))
                    return `${path}: 'res' must be an array`;
                for (const cls of pat.res) {
                    if (typeof cls !== 'string' || !capIsValidName(cls))
                        return `${path}: 'res' entries must be class names`;
                }
            }
            if ('desc' in pat && typeof pat.desc !== 'string')
                return `${path}: 'desc' must be a string`;
            if ('payload' in pat) {
                const r = validateParamMap(pat.payload, `${path}.payload`);
                if (r) return r;
            }
        }
    }

    return '';
}

/** Accept advert strings or objects; returns { strings, parsed }.
 * Objects are serialized once and that serialization is what is hashed
 * and sent (the hash contract is "exactly as sent"). */
/** action `act` of an advert, by name or by its "deprecated_alias". */
function capFindAction(advert, act) {
    const actions = (advert && advert.actions) || {};
    if (Object.prototype.hasOwnProperty.call(actions, act)) return actions[act];
    for (const a of Object.values(actions)) {
        if (a && a.deprecated_alias === act) return a;
    }
    return null;
}

/** Match a dynamic per-resource name against the advert's
 * "event_patterns" + "resources" (TASK-PF-02). A name
 * "<ns>.<key>.<verb>" matches when the advert has a "*.<verb>" pattern
 * of the given kind ("fact" or "command") and - when "resources" is
 * present - it lists `key` with a class allowed by the pattern's "res"
 * (absent "res" = every class; absent "resources" = key unchecked).
 * Pure: no validation; the caller validates the advert first.
 * Returns the pattern object, or null. */
function capMatchEventPattern(advert, key, verb, kind) {
    if (typeof advert !== 'object' || advert === null) return null;
    const patterns = advert.event_patterns;
    if (typeof patterns !== 'object' || patterns === null || Array.isArray(patterns))
        return null;
    const pat = patterns['*.' + verb];
    if (typeof pat !== 'object' || pat === null || Array.isArray(pat)) return null;
    if ((pat.kind ?? 'fact') !== kind) return null;

    // the resource check applies only when the advert lists resources:
    // without it the key cannot be class-checked and the pattern wins
    const resources = advert.resources;
    if (resources !== undefined && resources !== null) {
        if (typeof resources !== 'object' || Array.isArray(resources)) return null;
        const cls = resources[key];
        if (typeof cls !== 'string') return null;
        if (Array.isArray(pat.res) && !pat.res.includes(cls)) return null;
    }

    return pat;
}

/** current name of action `act` (itself or the action it is an alias of), or null. */
function capCanonicalAction(advert, act) {
    const actions = (advert && advert.actions) || {};
    if (Object.prototype.hasOwnProperty.call(actions, act)) return act;
    for (const [name, a] of Object.entries(actions)) {
        if (a && a.deprecated_alias === act) return name;
    }
    return null;
}

function capNormalizeAdverts(adverts) {
    const strings = [];
    const parsed = [];
    for (const a of adverts) {
        const s = typeof a === 'string' ? a : JSON.stringify(a);
        strings.push(s);
        parsed.push(JSON.parse(s));
    }
    return { strings, parsed };
}

module.exports = {
    capFindAction,
    capCanonicalAction,
    capMatchEventPattern,
    CAP_SCHEMA_ID,
    CAP_ADVERT_MAX_BYTES,
    CAP_NAME_MAX_LEN,
    capAdvertHash,
    capIsValidName,
    capCheckParams,
    capValidateAdvert,
    capNormalizeAdverts
};
