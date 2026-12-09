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
# Any task that means the FTUE is running: used to mark "in world" and to
# show the tutorial stage in the panel even when the exact string differs.
FTUE_WORDS = ("дяде славе", "дядя слава", "обучени", "пролог", "киоск", "шахт", "парковк")
# «Управление заданием» (gerenciamento da tarefa) is the dialog shown after
# /stopq: it lists rows such as «Перезапустить задание с checkpoint» and
# «Прервать задание». The player's client may be in Portuguese, so every
# row is matched by meaning, not by language.
INTERRUPT_WORDS = ("прервать", "прекратить", "отменить", "interromper", "cancel", "abort", "stop")
RESTART_WORDS = ("перезапустить", "начать заново", "reiniciar", "restart")
TEACHING_WORDS = ("вернуться в обучение", "продолжить обучение", "возобновить обучение")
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


SLAVA_LABEL = "дядя слава подойдите для взаимодействия"


def slava_label(labels):
    """Position of the «дядя слава» interaction label, whatever else is around."""
    for label in labels or []:
        if normalize(label.get("text")) == SLAVA_LABEL:
            point = label.get("position")
            if isinstance(point, (tuple, list)) and len(point) == 3:
                return tuple(point)
    for label in labels or []:
        text = normalize(label.get("text"))
        if "дядя слава" in text:
            point = label.get("position")
            if isinstance(point, (tuple, list)) and len(point) == 3:
                return tuple(point)
    return None


def slava_marker(icons, labels):
    """Blip 85 (or the label itself) marks where Дядя Слава stands."""
    label_point = slava_label(labels)
    if label_point is None:
        return None
    candidates = []
    for marker in (icons or {}).values():
        if marker.get("type") != 85:
            continue
        point = marker.get("position")
        if not isinstance(point, (tuple, list)) or len(point) != 3:
            continue
        if not all(type(v) in (float, int) and math.isfinite(v) for v in point):
            continue
        if math.dist(point, label_point) <= 12:
            candidates.append(tuple(point))
    if candidates:
        return min(candidates, key=lambda point: math.dist(point, label_point)), label_point
    # No usable blip: the label itself is the person, so walk to it.
    return label_point, label_point


def is_ftue_task(task):
    text = normalize(task)
    return bool(text) and any(word in text for word in FTUE_WORDS)


def slava_map_target(task, icons, labels, position, sync_state, frozen):
    if not is_ftue_task(task):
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


def dialog_rows(dialog):
    """Rows of a list dialog (styles 2/4/5), cleaned of colours and tabs."""
    if not isinstance(dialog, dict):
        return []
    info = str(dialog.get("dialog_info") or "").replace("\r\n", "\n")
    raw = info.split("\n")
    while raw and not raw[-1].strip():
        raw.pop()
    if int(dialog.get("dialog_style") or 0) == 5 and raw:
        raw = raw[1:]
    rows = []
    for line in raw:
        text = re.sub(r"\{[0-9A-Fa-f]{6,8}\}", "", line.split("\t", 1)[0])
        rows.append(" ".join(text.split()))
    return rows


def tutorial_dialog_choice(dialog):
    """Which row of a tutorial-management dialog to press, as a 0-based index.

    Returns None when the dialog is not a task-management list or nothing in
    it looks safe. «Прервать задание»/«Interromper conclusão» wins; a restart
    is only used when there is no interrupt row. Anything offering to go back
    into teaching is never pressed.
    """
    if not isinstance(dialog, dict) or dialog.get("dialog_id") in (None, -1, 65535):
        return None
    style = dialog.get("dialog_style")
    if style not in (2, 4, 5):
        return None
    rows = dialog_rows(dialog)
    if not rows:
        return None

    def indexes(words):
        found = []
        for index, row in enumerate(rows):
            low = row.casefold()
            if any(word in low for word in words):
                found.append(index)
        return found

    teaching = set(indexes(TEACHING_WORDS))
    for index in indexes(INTERRUPT_WORDS):
        if index not in teaching:
            return index
    for index in indexes(RESTART_WORDS):
        if index not in teaching:
            return index
    return None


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
