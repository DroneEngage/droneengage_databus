#!/usr/bin/env python3
"""
Phase-3 Capability Advert Example (Python)
------------------------------------------
A minimal module that advertises the "camera" namespace (de.cap/1):
  - sets the "ch" hash in its module ID message,
  - answers MODULE_CAPABILITIES {r:true} requests,
  - runs CAPABILITY_INVOKE for camera.capture / camera.record,
  - publishes `recording` state and fires camera.captured events.

Used by the Phase-3 bench scenarios (TASK-P3-02 registry, TASK-P3-03
invoke/result). No real camera is needed - capture just logs.

Usage:
  python cap_camera.py [de_comm_port] [listen_port]

Defaults: de_comm_port=60000, listen_port=61210
"""

import sys
import time
import signal
import random
import json

try:
    from de_databus.python.colors import *
    from de_databus.python.messages import *
    from de_databus.python.de_module import CModule
    from de_databus.python.de_facade_base import CFacade_Base
except ImportError:
    import os
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "python"))
    from colors import *
    from messages import *
    from de_module import CModule
    from de_facade_base import CFacade_Base


MODULE_CLASS_GENERIC  = "gen"
MODULE_KEY            = "capcamera001"
MODULE_VERSION        = "0.0.1"

DEFAULT_UDP_DATABUS_PACKET_SIZE = 8192
DEFAULT_DE_COMM_PORT            = 60000
DEFAULT_LISTEN_PORT             = 61210

# Subscribe to the registration handshake; the capability helper adds
# MODULE_CAPABILITIES / CAPABILITY_INVOKE itself in set_capabilities().
MESSAGE_FILTER = [
    TYPE_AndruavMessage_ID,
]

ADVERT = {
    "schema": "de.cap/1",
    "ns": "camera",
    "module": "cap_camera_example",
    "ver": MODULE_VERSION,
    "actions": {
        "capture": {
            "desc": "Take photos",
            "params": {
                "count":       {"type": "int", "min": 1, "max": 100, "default": 1},
                "interval_ms": {"type": "int", "min": 0, "max": 60000, "default": 0, "unit": "ms"},
            },
            "timeout_s": 10,
        },
        "record": {"params": {"on": {"type": "bool"}}},
    },
    "events": {
        "captured": {"payload": {"file": {"type": "string"},
                                 "pos": {"type": "geo", "optional": True}}},
    },
    "state": {"recording": {"type": "bool"}},
}

cModule = CModule()
facade  = CFacade_Base(cModule)
exit_me = False
recording = False


def generate_random_module_id():
    return ''.join(random.choice('0123456789') for _ in range(12))


def on_invoke(ns, act, params):
    """(data, err) - err non-empty fails the invoke."""
    global recording
    print(INFO_CONSOLE_TEXT + f"INVOKE {ns}.{act} params={json.dumps(params)}" + NORMAL_CONSOLE_TEXT)

    if act == "capture":
        count = params.get("count", 1)
        for i in range(count):
            facade.fire_event("camera", "captured",
                              {"file": f"cap_{i}.jpg", "pos": None, "n": i})
        return {"file": f"cap_{count - 1}.jpg", "count": count}, ""
    if act == "record":
        recording = bool(params.get("on"))
        facade.publish_state("camera", {"recording": recording})
        return {"recording": recording}, ""
    return None, f"unhandled action {ns}.{act}"


def on_message(message, length, jMsg):
    # CAPABILITY_* messages are handled inside CModule already.
    pass


def quit_handler(sig, frame):
    global exit_me
    print(INFO_CONSOLE_TEXT + "\nTERMINATING AT USER REQUEST" + NORMAL_CONSOLE_TEXT)
    exit_me = True


def main():
    global exit_me

    signal.signal(signal.SIGINT, quit_handler)
    signal.signal(signal.SIGTERM, quit_handler)

    de_comm_port = DEFAULT_DE_COMM_PORT
    listen_port  = DEFAULT_LISTEN_PORT
    if len(sys.argv) >= 2:
        de_comm_port = int(sys.argv[1])
    if len(sys.argv) >= 3:
        listen_port = int(sys.argv[2])

    module_id = generate_random_module_id()

    print()
    print(SUCCESS_CONSOLE_BOLD_TEXT
          + "=================== Capability Camera Example ==================="
          + NORMAL_CONSOLE_TEXT)
    print(INFO_CONSOLE_TEXT + f"module_id={module_id}  key={MODULE_KEY}  ns=camera" + NORMAL_CONSOLE_TEXT)

    cModule.m_OnReceive = on_message

    cModule.defineModule(
        MODULE_CLASS_GENERIC,
        module_id,
        MODULE_KEY,
        MODULE_VERSION,
        MESSAGE_FILTER,
    )

    # Phase-3: the advert. Must come before init() so the ID message
    # already carries "ch".
    if not facade.set_capabilities([ADVERT]):
        print("bad advert - exit")
        return
    facade.on_invoke(on_invoke)

    cModule.init(
        "127.0.0.1", de_comm_port,
        "0.0.0.0", listen_port,
        DEFAULT_UDP_DATABUS_PACKET_SIZE,
    )

    print(SUCCESS_CONSOLE_TEXT + "Advertising ns=camera. (Ctrl+C to quit)" + NORMAL_CONSOLE_TEXT)

    while not exit_me:
        # exercise publish_state at a low rate so the registry delta path
        # can be watched on the GCS
        facade.publish_state("camera", {"recording": recording})
        time.sleep(1)

    cModule.uninit()
    print(SUCCESS_CONSOLE_BOLD_TEXT + "Capability Camera EXIT" + NORMAL_CONSOLE_TEXT)


if __name__ == "__main__":
    main()
