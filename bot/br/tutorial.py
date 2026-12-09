"""Conservative tutorial decisions based on observed quest and NPC text.

Only exactly observed task strings, NPC labels and dialog shapes are acted
on. Everything else stops and is reported as manual, never guessed.
"""
import math
import re


def normalize(text):
    return " ".join(re.sub(r"\{[0-9a-fA-F]{6,8}\}", "", str(text or "")).casefold()
                    .replace('"', "'").replace("«", "'").replace("»", "'").split())


SLAVA_TASKS = {"подойти к дяде славе", "вернуться к дяде славе"}
WALK_TASKS = SLAVA_TASKS | {
    "перекусить в уличном киоске",
    "подойти к парковке автомобилей",
    "войти в магазин '24/7'",
    "выйти из магазина '24/7'",
    "войти в шахту",
    "переодеться в рабочую форму",
    "уволиться с работы и сдать форму",
    "выйти из шахты",
}


def npc_answer(task, name, choices):
    if normalize(task) not in SLAVA_TASKS or normalize(name) != "дядя слава | обучение":
        return None
    if not isinstance(choices, (list, tuple)) or len(choices) != 1:
        return None
    button = choices[0]
    if (isinstance(button, dict) and normalize(button.get("text")) == "хорошо"
            and type(button.get("key")) is int and button["key"] >= 0):
        return button["key"]
    return None


def walk_target(task, checkpoint, position, sync_state, frozen):
    if normalize(task) not in WALK_TASKS or sync_state != "onfoot" or frozen is True:
        return None
    if (not isinstance(checkpoint, (tuple, list)) or len(checkpoint) < 3
            or not isinstance(position, (tuple, list)) or len(position) != 3):
        return None
    point = tuple(checkpoint[:3])
    if not all(type(v) in (float, int) and math.isfinite(v) for v in (*position, *point)):
        return None
    distance = math.dist(position, point)
    if not 1.0 < distance <= 40 or abs(position[2] - point[2]) > 4:
        return None
    return point


def slava_marker(icons, labels):
    matches = [label["position"] for label in labels
               if normalize(label["text"]) == "дядя слава подойдите для взаимодействия"]
    if len(matches) != 1:
        return None
    candidates = []
    for marker in icons.values():
        if marker.get("type") != 85 or marker.get("style") != 0:
            continue
        point = marker.get("position")
        if not isinstance(point, (tuple, list)) or len(point) != 3:
            continue
        if not all(type(v) in (float, int) and math.isfinite(v) for v in point):
            continue
        if math.dist(point, matches[0]) <= 4:
            candidates.append(point)
    if len(candidates) != 1:
        return None
    return candidates[0], matches[0]


def slava_map_target(task, icons, labels, position, sync_state, frozen):
    if normalize(task) not in SLAVA_TASKS:
        return None
    match = slava_marker(icons, labels)
    if match is None:
        return None
    marker, label = match
    target = marker if normalize(task) == "подойти к дяде славе" else (label[0], label[1], marker[2])
    return walk_target(task, target, position, sync_state, frozen)


def slava_interaction_ready(task, icons, labels, position):
    if normalize(task) != "подойти к дяде славе":
        return False
    match = slava_marker(icons, labels)
    if match is None:
        return False
    point = match[0]
    if not isinstance(position, (tuple, list)) or len(position) != 3:
        return False
    if not all(type(v) in (float, int) and math.isfinite(v) for v in position):
        return False
    return math.dist(position, point) <= 1.0


def is_tutorial_confirmation(dialog):
    """The exact «Прекратить обучение?» confirmation observed on the server."""
    if not isinstance(dialog, dict) or dialog.get("dialog_id") in (None, -1, 65535):
        return False

    def flat(value):
        return " ".join(re.sub(r"\{[0-9A-Fa-f]{6,8}\}", "", str(value or "")).casefold().split())

    return (flat(dialog.get("dialog_title")) == "прекратить обучение?"
            and flat(dialog.get("dialog_button1")) == "прекратить"
            and flat(dialog.get("dialog_button2")) == "вернуться в обучение"
            and "прекратить обучение" in flat(dialog.get("dialog_info")))


def slava_dialog_allows_interaction(dialog):
    """Accept only the observed empty ID-0/style-0 snapshot for this task."""
    if dialog is None:
        return True
    if not isinstance(dialog, dict):
        return False
    if dialog.get("dialog_id") in (None, -1, 65535):
        return True
    return (dialog.get("dialog_id") == 0 and dialog.get("dialog_style") == 0
            and all(isinstance(dialog.get(field), str) and not dialog[field].strip()
                    for field in ("dialog_title", "dialog_info", "dialog_button1", "dialog_button2")))
