"""Isolated checks for the pure functions in bot/br_worker.py and helpers.

Run from the repository root:  python3 -m unittest bot.br.test_br_pure
No network and no game client involved.
"""
import math
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "bot"))
sys.path.insert(0, str(ROOT / "bot" / "br"))

import tutorial  # noqa: E402
import chatmatch  # noqa: E402
import engine  # noqa: E402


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


class RandomWalkMath(unittest.TestCase):
    def test_candidate_stays_finite(self):
        import os
        import random
        for _ in range(100):
            angle = (random.randint(0, 35999) / 100.0) * math.pi / 180.0
            start = (1000.0, -2000.0, 20.0)
            candidate = (start[0] + math.cos(angle) * 100.0, start[1] + math.sin(angle) * 100.0, start[2])
            self.assertTrue(all(math.isfinite(value) for value in candidate))
            self.assertAlmostEqual(math.dist(start[:2], candidate[:2]), 100.0, places=6)


if __name__ == "__main__":
    unittest.main()
