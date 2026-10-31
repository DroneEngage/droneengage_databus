# AGENTS.md — de_databus

Standalone SDK + samples for writing custom DroneEngage modules that join
the UDP databus — the same chunked protocol the C++ modules use via
`de_common`. Three bindings: C++ (`client/`), Node.js (`nodejs/`),
Python (`python/`).

## Quickstart

    cd client && ./build.sh        # C++ sample client -> bin/

## Index — `.agents/wiki/`

| File | What it covers |
|---|---|
| [`agents_overview.md`](.agents/wiki/agents_overview.md) | the three bindings, samples, protocol sync rule vs `de_common` |

See `../AGENTS.md` for the workspace architecture.
