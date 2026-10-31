# AGENTS.md — de_databus

Standalone SDK + samples for writing custom DroneEngage modules that
join the UDP databus — the same chunked protocol the C++ modules use via
`de_common`. Three bindings:

- `client/` — C++ sample client (CMake, `./build.sh` → `bin/`) that
  vendors `de_common`; `test/` holds `client.cpp`, `image_sender.cpp`,
  `mavlink_listener.cpp` etc.
- `nodejs/` — Node.js module bus: `de_module.js`, `de_facade_base.js`,
  `de_message_parser_base.js`, `udpClient.js`, `client.js`,
  `cap_schema.js`, `de_config_action_handler.js`.
- `python/` — Python module bus (`de_module.py`, facade/parser base
  classes) + `MESSAGE_FLOW_JOURNEY.md` walkthrough.

`examples/` — sample plugins. `llms.txt` — agent-readable summary.
Reach for this when a module doesn't need to be a C++ `de_common`
module — e.g. `de_sound_module` and `de_viewlink` embed Python copies
of this bus. Keep message definitions in step with
`de_common/de_databus/messages.hpp` (the canonical protocol source).
See `../AGENTS.md` for the workspace architecture.
