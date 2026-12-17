"""
de_databus python helper tests. The clean-stop tests use a local UDP socket.
Run: python3 -m unittest test_de_module -v   (from de_databus/python/)
"""
import contextlib
import io
import json
import os
import socket
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from de_module import CModule
from messages import (
    ANDRUAV_PROTOCOL_MESSAGE_CMD,
    ANDRUAV_PROTOCOL_MESSAGE_TYPE,
    JSON_INTERMODULE_STOP,
    TYPE_AndruavMessage_DUMMY,
    TYPE_AndruavMessage_Sync_EventFire,
    TYPE_AndruavModule_ID,
)


class TestCleanStop(unittest.TestCase):

    def setUp(self):
        self.bus = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.bus.bind(("127.0.0.1", 0))
        self.bus.settimeout(0.05)
        self.received = []
        self.reader_errors = []
        self.reader_stop = threading.Event()
        self.reader = threading.Thread(target=self._read_bus, daemon=True)
        self.reader.start()
        self.module = None

    def tearDown(self):
        if self.module is not None:
            self.module.uninit()
        self.reader_stop.set()
        self.reader.join(timeout=1)
        self.bus.close()

    def _read_bus(self):
        while not self.reader_stop.is_set():
            try:
                data, _ = self.bus.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                self.received.append(json.loads(data[2:].decode("utf-8")))
            except (ValueError, UnicodeDecodeError) as error:
                self.reader_errors.append(error)

    def start_module(self):
        module = CModule()
        module.defineModule("gen", "TESTPY", "key", "1", [])
        with contextlib.redirect_stdout(io.StringIO()):
            module.init("127.0.0.1", self.bus.getsockname()[1], "127.0.0.1", 0, 8192)
        self.module = module
        return module

    @staticmethod
    def is_module_id(message):
        return (message.get(ANDRUAV_PROTOCOL_MESSAGE_TYPE) == TYPE_AndruavModule_ID
                and isinstance(message.get(ANDRUAV_PROTOCOL_MESSAGE_CMD), dict))

    def wait_for_message(self, predicate, timeout=2.0, start=0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for index in range(start, len(self.received)):
                message = self.received[index]
                if predicate(message):
                    return index, message
            time.sleep(0.01)
        self.fail("timed out waiting for a UDP message")

    @staticmethod
    def has_stop_flag(message):
        return (TestCleanStop.is_module_id(message)
                and message[ANDRUAV_PROTOCOL_MESSAGE_CMD].get(JSON_INTERMODULE_STOP) is True)

    def assert_no_id_without_stop_after_first_stop(self):
        id_entries = [(index, message) for index, message in enumerate(self.received)
                      if self.is_module_id(message)]
        stop_positions = [index for index, message in id_entries
                          if message[ANDRUAV_PROTOCOL_MESSAGE_CMD].get(JSON_INTERMODULE_STOP) is True]
        self.assertTrue(stop_positions)
        first_stop = stop_positions[0]
        bad_positions = [index for index, message in id_entries
                         if index > first_stop
                         and message[ANDRUAV_PROTOCOL_MESSAGE_CMD].get(JSON_INTERMODULE_STOP) is not True]
        self.assertEqual([], bad_positions)
        return first_stop

    def test_final_id_has_q_and_initial_id_does_not(self):
        module = self.start_module()
        initial_index, initial = self.wait_for_message(self.is_module_id)
        self.assertNotIn(JSON_INTERMODULE_STOP, initial[ANDRUAV_PROTOCOL_MESSAGE_CMD])

        module.uninit()

        final_index, final = self.wait_for_message(self.has_stop_flag)
        self.assertGreater(final_index, initial_index)
        self.assertIs(final[ANDRUAV_PROTOCOL_MESSAGE_CMD][JSON_INTERMODULE_STOP], True)
        self.assert_no_id_without_stop_after_first_stop()

    def test_final_id_latch_holds_while_threads_create_and_send_during_uninit(self):
        module = self.start_module()
        self.wait_for_message(self.is_module_id)
        normal_json_id = module.createJSONID(False)
        self.assertNotIn(JSON_INTERMODULE_STOP, json.loads(normal_json_id)[ANDRUAV_PROTOCOL_MESSAGE_CMD])
        udp_client = module.cUDPClient
        original_send_final = udp_client.sendFinalJsonId
        final_started = threading.Event()
        release_final = threading.Event()
        uninit_errors = []
        worker_errors = []
        counts = {"create": 0, "send": 0}

        def slow_send_final(json_id):
            final_started.set()
            if not release_final.wait(2):
                raise TimeoutError("test did not release the final ID")
            return original_send_final(json_id)

        def run_uninit():
            try:
                module.uninit()
            except Exception as error:
                uninit_errors.append(error)

        def create_worker():
            try:
                for _ in range(4):
                    module.createJSONID(False)
                    counts["create"] += 1
            except Exception as error:
                worker_errors.append(error)

        def send_worker():
            try:
                for _ in range(4):
                    module.sendJMSG("", {"x": 1}, TYPE_AndruavMessage_DUMMY, True)
                    counts["send"] += 1
            except Exception as error:
                worker_errors.append(error)

        udp_client.sendFinalJsonId = slow_send_final
        uninit_thread = threading.Thread(target=run_uninit)
        with contextlib.redirect_stdout(io.StringIO()):
            uninit_thread.start()
            final_started_ok = final_started.wait(2)
            workers = [threading.Thread(target=create_worker),
                       threading.Thread(target=send_worker)]
            for worker in workers:
                worker.start()
            for worker in workers:
                worker.join(timeout=2)
            workers_finished = all(not worker.is_alive() for worker in workers)
            release_final.set()
            uninit_thread.join(timeout=6)

        self.assertTrue(final_started_ok)
        self.assertTrue(workers_finished)
        self.assertFalse(uninit_thread.is_alive())
        self.assertEqual([], uninit_errors)
        self.assertEqual([], worker_errors)
        self.assertEqual(4, counts["create"])
        self.assertEqual(4, counts["send"])
        self.wait_for_message(self.has_stop_flag)
        self.assert_no_id_without_stop_after_first_stop()
        final_json_id = udp_client.m_JsonID
        udp_client.setJsonId(normal_json_id)
        self.assertEqual(final_json_id, udp_client.m_JsonID)

    def test_uninit_before_init_and_second_uninit_send_nothing(self):
        module = CModule()
        self.assertTrue(module.uninit())
        self.assertEqual([], self.received)

        module = self.start_module()
        self.wait_for_message(self.is_module_id)
        module.uninit()
        self.wait_for_message(self.has_stop_flag)
        time.sleep(0.1)
        count_before_second_uninit = len(self.received)

        self.assertTrue(module.uninit())
        time.sleep(0.1)

        self.assertEqual(count_before_second_uninit, len(self.received))


class TestFireEvent(unittest.TestCase):

    def _capture(self):
        """Swap CModule.sendJMSG for a recorder; returns (module, sent)."""
        module = CModule()
        sent = []
        original = module.sendJMSG
        module.sendJMSG = lambda target, jmsg, mid, internal: \
            sent.append((target, jmsg, mid, internal))
        self.addCleanup(setattr, module, "sendJMSG", original)
        return module, sent

    def test_fire_event_returns_the_nonce_it_sent(self):
        module, sent = self._capture()
        nonce = module.fire_event("sound", "beep.started",
                                  {"src": "event", "loop": False})
        self.assertEqual(len(sent), 1)
        _, jmsg, mid, internal = sent[0]
        self.assertEqual(mid, TYPE_AndruavMessage_Sync_EventFire)
        self.assertTrue(internal)
        self.assertEqual(jmsg["d"], "sound.beep.started")
        self.assertEqual(jmsg["ed"], {"src": "event", "loop": False})
        self.assertIsInstance(nonce, str)
        self.assertEqual(nonce, jmsg["n"])

    def test_fire_event_nonces_are_unique(self):
        module, sent = self._capture()
        first = module.fire_event("sound", "a.finished", {})
        second = module.fire_event("sound", "b.finished", {})
        self.assertNotEqual(first, second)
        self.assertEqual([s[1]["n"] for s in sent], [first, second])


if __name__ == "__main__":
    unittest.main()
