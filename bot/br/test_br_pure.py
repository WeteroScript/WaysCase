"""Isolated checks for the pure functions in bot/br_worker.py and helpers.

Run from the repository root:  python3 -m unittest bot.br.test_br_pure
No network and no game client involved.
"""
import math
import struct
import http.server
import pathlib
import tempfile
import threading
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "bot"))
sys.path.insert(0, str(ROOT / "bot" / "br"))

import tutorial  # noqa: E402
import cbt2  # noqa: E402
import chatmatch  # noqa: E402
import engine  # noqa: E402
import shuffle  # noqa: E402


class Tutorial(unittest.TestCase):
    def test_npc_answer_only_for_exact_observed_dialog(self):
        task = "Подойти к дяде славе"
        choices = [{"text": "Хорошо", "key": 7}]
        self.assertEqual(tutorial.npc_answer(task, "Дядя Слава | Обучение", choices), 7)
        self.assertIsNone(tutorial.npc_answer(task, "Другой NPC", choices))
        self.assertIsNone(tutorial.npc_answer(task, "Дядя Слава | Обучение", [{"text": "Ок", "key": 1}]))

    def test_walk_target_respects_distance_and_height(self):
        task = "Подойти к дяде славе"
        position = (0.0, 0.0, 0.0)
        self.assertEqual(tutorial.walk_target(task, (30.0, 0.0, 1.0), position, "onfoot", False), (30.0, 0.0, 1.0))
        self.assertIsNone(tutorial.walk_target(task, (100.0, 0.0, 1.0), position, "onfoot", False))
        self.assertIsNone(tutorial.walk_target(task, (30.0, 0.0, 40.0), position, "onfoot", False))
        self.assertIsNone(tutorial.walk_target(task, (30.0, 0.0, 1.0), position, "vehicle", False))
        self.assertIsNone(tutorial.walk_target(task, (30.0, 0.0, 1.0), position, "onfoot", True))

    def test_tutorial_confirmation_matches_observed_dialog(self):
        dialog = {
            "dialog_id": 5,
            "dialog_title": "{FFFFFF}Прекратить обучение?",
            "dialog_info": "Вы хотите прекратить обучение",
            "dialog_button1": "Прекратить",
            "dialog_button2": "Вернуться в обучение",
        }
        self.assertTrue(tutorial.is_tutorial_confirmation(dialog))
        self.assertFalse(tutorial.is_tutorial_confirmation({**dialog, "dialog_button1": "OK"}))
        self.assertFalse(tutorial.is_tutorial_confirmation(None))

    def test_slava_dialog_allows_only_empty_id_zero(self):
        self.assertTrue(tutorial.slava_dialog_allows_interaction(None))
        empty = {"dialog_id": 0, "dialog_style": 0, "dialog_title": "", "dialog_info": "",
                 "dialog_button1": "", "dialog_button2": ""}
        self.assertTrue(tutorial.slava_dialog_allows_interaction(empty))
        self.assertFalse(tutorial.slava_dialog_allows_interaction({**empty, "dialog_title": "Привет"}))


class Chat(unittest.TestCase):
    def test_author_extraction_tolerates_decorations(self):
        self.assertEqual(chatmatch.parse_chat_line("{FFFFFF}[VIP] Nick_Name (12): привет"),
                         ("Nick_Name", "привет"))
        self.assertIsNone(chatmatch.parse_chat_line("no colon here"))
        self.assertFalse(chatmatch.is_repeatable("/help"))
        self.assertTrue(chatmatch.is_repeatable("привет"))


class EngineHelpers(unittest.TestCase):
    def test_profile_roundtrip_keeps_password_when_none(self):
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            engine.BR_DIR = Path(directory)
            engine.PROFILES_DIR = Path(directory) / "profiles"
            engine.CACHE_DIR = Path(directory) / "cache"
            path = engine.get_profile("1.2.3.4", 1, "Nick_One", "123456")
            engine.get_profile("1.2.3.4", 1, "Nick_One", None)
            import json
            self.assertEqual(json.loads(path.read_text())["password"], "123456")

    def test_join_patch_keeps_length_and_sets_version(self):
        raw = bytes([0x01, 0x02, 0x03, 0x04, 0x05, 0, 0, 0, 0, 9]) + b"Nick_One"
        patched = engine.patch_join_bytes(raw, 1627)
        self.assertEqual(len(patched), len(raw))
        self.assertEqual(int.from_bytes(patched[5:9], "little"), 1627)
        tail = engine._v_num_tail(raw, 1627)
        self.assertEqual(tail[:len(raw)], patched)
        self.assertEqual(tail[len(raw):], b"\x041627")

    def test_override_validation(self):
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            engine.CACHE_DIR = Path(directory)
            self.assertIsNone(engine.set_override("auto"))
            self.assertEqual(engine.set_override("1627"), 1627)
            self.assertEqual(engine.override_value(), 1627)
            with self.assertRaises(ValueError):
                engine.set_override("10")
            engine.set_override("auto")
            self.assertIsNone(engine.override_value())


class TutorialDialog(unittest.TestCase):
    """The «Управление заданием» list must be answered in any client language."""

    def test_portuguese_dialog_from_screenshot(self):
        dialog = {
            "dialog_id": 12, "dialog_style": 2, "dialog_title": "Gerenciamento da tarefa",
            "dialog_info": "1. Reiniciar missão do checkpoint\n2. Interromper conclusão",
            "dialog_button1": "Selecionar", "dialog_button2": "Fechar",
        }
        self.assertEqual(tutorial.dialog_rows(dialog),
                         ["1. Reiniciar missão do checkpoint", "2. Interromper conclusão"])
        self.assertEqual(tutorial.tutorial_dialog_choice(dialog), 1)

    def test_russian_dialog(self):
        dialog = {
            "dialog_id": 12, "dialog_style": 2, "dialog_title": "Управление заданием",
            "dialog_info": "1. Перезапустить задание с checkpoint\n2. Прервать задание",
            "dialog_button1": "Выбрать", "dialog_button2": "Закрыть",
        }
        self.assertEqual(tutorial.tutorial_dialog_choice(dialog), 1)

    def test_never_presses_teaching_rows_or_other_dialogs(self):
        restart_only = {"dialog_id": 4, "dialog_style": 2, "dialog_title": "Управление заданием",
                        "dialog_info": "1. Перезапустить задание с checkpoint", "dialog_button1": "Выбрать"}
        self.assertEqual(tutorial.tutorial_dialog_choice(restart_only), 0)
        shop = {"dialog_id": 9, "dialog_style": 2, "dialog_title": "Магазин",
                "dialog_info": "1. Купить воды\n2. Выйти", "dialog_button1": "Выбрать"}
        self.assertIsNone(tutorial.tutorial_dialog_choice(shop))
        back = {"dialog_id": 5, "dialog_style": 2, "dialog_title": "Обучение",
                "dialog_info": "1. Вернуться в обучение", "dialog_button1": "Выбрать"}
        self.assertIsNone(tutorial.tutorial_dialog_choice(back))
        self.assertIsNone(tutorial.tutorial_dialog_choice({"dialog_id": -1}))

    def test_colour_codes_and_empty_tail(self):
        dialog = {"dialog_id": 1, "dialog_style": 2,
                  "dialog_info": "{FF0000}1. Перезапустить\n{00FF00}2. Прервать задание\n"}
        self.assertEqual(tutorial.tutorial_dialog_choice(dialog), 1)


class InSession(unittest.TestCase):
    def test_presence_does_not_depend_on_quest_text(self):
        # Mirrors Worker.in_session(): any world data means the bot is in game.
        def in_session(position=None, task=None, seen=False, spawn=None, character=None):
            return any(value is not None for value in (position, task, spawn, character)) or seen
        self.assertTrue(in_session(position=[2742.06, -2445.18, 21.81]))
        self.assertTrue(in_session(task="Подойти к дяде Славе"))
        self.assertTrue(in_session(spawn=[1, 2, 3]))
        self.assertFalse(in_session())


class Cbt2Entry(unittest.TestCase):
    """CBT2 entry ported from Bbot `arena/7889ebbc-bbot`."""

    def test_join_header_matches_official_client(self):
        # Documented bytes from the CBT2 client: 864A8B6B015E06000000
        header = cbt2.build_join_header(1630, platform=1, server_challenge=0x6B8B4567)
        self.assertEqual(header.hex(), "864a8b6b015e06000000")
        self.assertEqual(len(header), 10)
        self.assertEqual(struct.unpack("<I", header[0:4])[0], 0x6B8B4567 ^ 0xFE1)
        self.assertEqual(header[4], 1)
        self.assertEqual(struct.unpack("<I", header[5:9])[0], 1630)
        # Platform 2 uses the other mask and version.
        p2 = cbt2.build_join_header(1547, platform=2, server_challenge=0x6B8B4567)
        self.assertEqual(p2.hex(), "874a8b6b020b06000000")

    def test_join_payload_layout(self):
        payload = cbt2.encode_join_payload("Nick_Name", 1630, variant=0)
        self.assertEqual(payload[:10].hex(), "864a8b6b015e06000000")
        self.assertEqual(payload[10], len("Nick_Name"))
        self.assertEqual(payload[11:], b"Nick_Name")
        # Nick is truncated to the 32-byte protocol limit.
        long_nick = cbt2.encode_join_payload("A" * 40, 1630)
        self.assertEqual(long_nick[10], 32)

    def test_version_endpoints(self):
        self.assertTrue(cbt2.is_version_endpoint("80.66.82.19", 7040))
        self.assertTrue(cbt2.is_version_endpoint("185.169.134.21", 5125))
        self.assertTrue(cbt2.is_version_endpoint("80.66.82.51", 7041))
        self.assertFalse(cbt2.is_version_endpoint("80.66.82.51", 5125))
        self.assertFalse(cbt2.is_version_endpoint("bad", "x"))

    def test_whitelist_hosts(self):
        self.assertEqual(cbt2.resolve_whitelist_host("80.66.82.19", 7040), "red.blackrussia.online")
        self.assertEqual(cbt2.resolve_whitelist_host("80.66.82.51", 5125), "bratsk.blackrussia.online")
        # A known server keeps its own Host on any port, like Bbot.
        self.assertEqual(cbt2.resolve_whitelist_host("80.66.82.51", 5126), "bratsk.blackrussia.online")
        self.assertEqual(cbt2.resolve_whitelist_host("10.0.0.5", 7777), "red.blackrussia.online")
        self.assertEqual(cbt2.resolve_whitelist_host("127.0.0.1", 7777), "red.blackrussia.online")

    def test_server_ips_file_is_read(self):
        with tempfile.TemporaryDirectory() as directory:
            pathlib.Path(directory, "server_ips.txt").write_text(
                "1.2.3.4:TULA\n# comment\n5.6.7.8:OMSK\n", encoding="utf-8")
            names = cbt2.load_server_ips(directory)
        self.assertEqual(names["1.2.3.4"], "TULA")
        self.assertEqual(names["5.6.7.8"], "OMSK")
        self.assertEqual(names["80.66.82.19"], "RED")

    def test_device_identity_is_deterministic(self):
        first = cbt2.derive_device_identity("1.2.3.4:5125:Nick_One")
        second = cbt2.derive_device_identity("1.2.3.4:5125:Nick_One")
        other = cbt2.derive_device_identity("1.2.3.4:5125:Nick_Two")
        self.assertEqual(first, second)
        self.assertNotEqual(first["id"], other["id"])
        self.assertEqual(first["t"], 9)
        self.assertEqual(len(first["id"]), 22)
        self.assertTrue(first["id"][0] in "cdefghijklmnopqrstuvwxyz234567")

    def test_variant_cycle(self):
        state = cbt2.JoinVersion()
        self.assertEqual(state.name(), "Android CBT (platform=1)")
        state.advance()
        self.assertEqual(state.name(), "Platform 2")
        state.advance()
        self.assertEqual(state.name(), "Android CBT (platform=1)")

    def test_version_reject_detection(self):
        for reason in (1, 3, 10):
            self.assertTrue(cbt2.looks_like_version_reject(reason))
        self.assertFalse(cbt2.looks_like_version_reject(2))
        self.assertFalse(cbt2.looks_like_version_reject(4))
        self.assertTrue(cbt2.looks_like_version_reject(None, "Несовместимая версия клиента"))

    def test_whitelist_request_reaches_a_real_http_server(self):
        server = http.server.HTTPServer(("127.0.0.1", 0), _WhitelistHandler)
        _WhitelistHandler.received.clear()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            ok, _prefix = cbt2.whitelist_ping(
                "127.0.0.1", 7777, http_port=server.server_address[1], timeout=2.0)
            self.assertTrue(ok)
        finally:
            server.shutdown()
        request = _WhitelistHandler.received[0]
        self.assertTrue(request.startswith("GET / HTTP/1.1"))
        self.assertIn("Host: red.blackrussia.online", request)
        self.assertIn("Dalvik/2.1.0", request)

    def test_whitelist_reports_failure_when_nothing_listens(self):
        ok, _prefix = cbt2.whitelist_ping("127.0.0.1", 7777, http_port=1, timeout=0.3)
        self.assertFalse(ok)

    def test_user_agent_is_stable_per_account(self):
        first = cbt2.derive_user_agent("1.2.3.4:5125:Nick")
        self.assertEqual(first, cbt2.derive_user_agent("1.2.3.4:5125:Nick"))
        self.assertTrue(first.startswith("Dalvik/2.1.0 (Linux; U; Android"))


class _WhitelistHandler(http.server.BaseHTTPRequestHandler):
    received = []

    def do_GET(self):  # noqa: N802 - stdlib handler name
        _WhitelistHandler.received.append(
            f"GET {self.path} HTTP/1.1\nHost: {self.headers.get('Host')}\nUA: {self.headers.get('User-Agent')}")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *_args):
        pass


class ShuffleSteps(unittest.TestCase):
    """Small steps relative to the character heading (0 = north, 90 = west)."""

    def test_north_heading(self):
        x, y, z = shuffle.step_target((10.0, 20.0, 5.0), 0.0, "вперёд", 3.0)
        self.assertAlmostEqual(x, 10.0, places=6)
        self.assertAlmostEqual(y, 23.0, places=6)
        self.assertEqual(z, 5.0)
        x, y, _ = shuffle.step_target((10.0, 20.0, 5.0), 0.0, "назад", 3.0)
        self.assertAlmostEqual(y, 17.0, places=6)

    def test_side_steps_follow_heading(self):
        # heading 0: left is west (-X), right is east (+X)
        x, y, _ = shuffle.step_target((0.0, 0.0, 0.0), 0.0, "влево", 2.0)
        self.assertAlmostEqual(x, -2.0, places=6)
        x, y, _ = shuffle.step_target((0.0, 0.0, 0.0), 0.0, "вправо", 2.0)
        self.assertAlmostEqual(x, 2.0, places=6)
        # heading 90 (west): forward is -X
        x, y, _ = shuffle.step_target((0.0, 0.0, 0.0), 90.0, "вперёд", 2.0)
        self.assertAlmostEqual(x, -2.0, places=6)
        self.assertAlmostEqual(y, 0.0, places=6)

    def test_distance_and_rejects(self):
        for direction in shuffle.DIRECTIONS:
            target = shuffle.step_target((1.0, 2.0, 3.0), 47.0, direction, 3.5)
            self.assertAlmostEqual(math.dist((1.0, 2.0), target[:2]), 3.5, places=6)
            self.assertEqual(target[2], 3.0)
        self.assertIsNone(shuffle.step_target((0.0, 0.0, 0.0), 0.0, "вбок", 2.0))
        self.assertIsNone(shuffle.step_target((0.0, 0.0, 0.0), 0.0, "вперёд", 0))
        self.assertIsNone(shuffle.step_target((0.0, 0.0, 0.0), 0.0, "вперёд", float("nan")))
        self.assertIsNone(shuffle.step_target((0.0, 0.0), 0.0, "вперёд", 2.0))
        self.assertIsNone(shuffle.step_target(("a", 0, 0), 0.0, "вперёд", 2.0))

    def test_rotation_normalisation(self):
        self.assertEqual(shuffle.normalize_rotation(370), 10.0)
        self.assertEqual(shuffle.normalize_rotation(-10), 350.0)
        self.assertEqual(shuffle.normalize_rotation(float("nan"), fallback=90), 90.0)
        self.assertEqual(shuffle.normalize_rotation("bad", fallback=12), 12.0)
        self.assertEqual(shuffle.PING_TEXT, "!")


if __name__ == "__main__":
    unittest.main()
