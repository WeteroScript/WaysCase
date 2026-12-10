"""One Black Russia account as an isolated child process.

Usage: python br_worker.py <mode> <target-json> <run-dir>

The Node server owns Telegram, process lifetime and the queue; this process
owns exactly one PyRakBR engine instance. It publishes `state.json` (small,
rewritten on change) and `status.json` (larger snapshot at most every 3 s) into
the run directory and consumes `control_request.json`.

modes:
  existing  log in with nick+password, skip Slava-style tutorial steps
  auto      register a new character with a generated password, skip tutorial
  massreg   register a new character and EXIT as soon as the server accepts the
            registration (that is the account handed to MassReg.json)
  keepalive log in and take one random 5-step walk every INTERVAL seconds
"""
import json
import math
import os
import re
import secrets
import signal
import sys
import threading
import time
from collections import deque
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "br"))

import engine  # noqa: E402
import tutorial  # noqa: E402
import shuffle  # noqa: E402
import chatmatch  # noqa: E402
import cbt2  # noqa: E402
from tutorial import normalize  # noqa: E402

INTERVAL = float(os.environ.get("BR_KEEPALIVE_SECONDS") or 600)
SHUFFLE_MIN_METERS = 2.0
SHUFFLE_MAX_METERS = 4.0


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def atomic_write(path, payload):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(payload)
    tmp.replace(path)


def clean_secret(text, secret):
    text = str(text or "")
    if secret:
        text = text.replace(str(secret), "[скрыто]")
    return text[:1800]


class Worker:
    def __init__(self, mode, target, run_dir):
        self.mode = mode
        self.target = target
        self.run_dir = Path(run_dir)
        self.run_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.nick = str(target["nick"])
        self.ip = str(target["ip"])
        self.port = int(target["port"])
        self.password = str(target["password"])
        self.proxy = None
        self.state = "starting"
        self.in_world = False
        self.failure = None
        self.network_failure = None
        self.events = deque(maxlen=12)
        self.engine_log = deque(maxlen=48)
        self.last_snapshot = 0.0
        self.lock = threading.RLock()
        self.stopping = False
        self.bot = None
        # engine-side mirrors
        self.world_seen = False
        self.server_position = None
        self.character = None
        self.frozen = None
        self.checkpoint = None
        self.map_icons = {}
        self.nearby_labels = []
        self.tutorial_task = None
        self.tutorial_quest_active = False
        self.tutorial_seen = False
        self.tutorial_walk_attempted = False
        self.tutorial_interaction_attempted = False
        self.tutorial_state = "idle"
        self.tutorial_trace = deque(maxlen=80)
        self.skip_attempted = False
        self.skip_sent = False
        self.dialog_answered = None
        self.dialog_trace = deque(maxlen=20)
        self.skip_confirmation_attempted = False
        self.skip_error = False
        self.dialog_confirmation_sent = False
        self.spawn_options = None
        self.cbt2 = {
            "enabled": False, "version": None, "source": None,
            "variant": None, "whitelist": None, "telemetry": False,
            "rejections": 0,
        }
        self.cbt2_state = cbt2.JoinVersion()
        self.control_result = None
        self.players_view = None
        self.inventory = None
        self.follow_target = None
        self.follow_active = False
        self.follow_last_point = None
        self.follow_last_walk = 0.0
        self.repeat_target = None
        self.repeat_seen = {}
        self.repeat_debug = {"seen": 0, "matched": 0, "sent": 0, "skipped": 0, "last": ""}
        self.massreg_done = False
        self.next_walk = time.monotonic() + INTERVAL
        self.last_random_walk = None
        self.npc_keys = set()
        self.tutorial_npc = None
        self.tutorial_npc_answered = None
        self.tutorial_last_point = None
        self.textdraws = {}
        self.screen = {}
        self.buttons = {}
        self.next_label_scan = 0.0

    # -- reporting ---------------------------------------------------------
    def in_session(self):
        """True once the server feeds us world data (position, spawn menu, NPC).

        Presence must not depend on the tutorial: a bot standing in front of
        Дядя Слава with the quest open is in the game just as much as a bot
        that already left the prologue.
        """
        return (self.server_position is not None
                or self.tutorial_task is not None
                or self.tutorial_seen
                or self.spawn_options is not None
                or self.character is not None)

    def note(self, message):
        with self.lock:
            self.events.append(clean_secret(message, self.password))
            self.engine_log.append(time.strftime("[%H:%M:%S] ") + clean_secret(message, self.password)[:320])

    def report(self, state=None, force=False):
        if state is not None:
            self.state = state
        with self.lock:
            in_world = self.state in ("authenticated", "submitted") and self.in_session()
            self.in_world = in_world
            summary = (self.state, in_world)
            if summary != getattr(self, "_last_state", None) or force:
                atomic_write(self.run_dir / "state.json",
                             json.dumps({"state": self.state, "in_world": in_world}, separators=(",", ":")))
                self._last_state = summary
            now = time.monotonic()
            if not force and now - self.last_snapshot < 3.0:
                return
            self.last_snapshot = now
            details = {
                "state": self.state,
                "in_world": in_world,
                "mode": self.mode,
                "nick": self.nick,
                "endpoint": f"{self.ip}:{self.port}",
                "failure": self.failure,
                "position": self.server_position,
                "character": self.character,
                "frozen": self.frozen,
                "checkpoint": self.checkpoint,
                "map_icons": dict(list(self.map_icons.items())[:30]),
                "nearby_labels": self.nearby_labels,
                "tutorial": self.tutorial_state,
                "tutorial_task": self.tutorial_task,
                "tutorial_skip": {"attempted": self.skip_attempted, "sent": self.skip_sent,
                                  "error": self.skip_error, "answered": self.dialog_answered is not None},
                "tutorial_trace": list(self.tutorial_trace)[-30:],
                "spawn_options": self.spawn_options,
                "control_result": self.control_result,
                "players_view": self.players_view,
                "inventory": self.inventory,
                "follow_target": self.follow_target,
                "follow_active": self.follow_active,
                "repeat_target": self.repeat_target,
                "repeat_debug": dict(self.repeat_debug),
                "events": list(self.events),
                "engine_log": list(self.engine_log)[-24:],
                "screen_text": [f"{k}: {v}" for k, v in self.screen.items() if v],
                "screen_buttons": [f"{k}: {label}" for k, labels in self.buttons.items() for label in labels][:50],
                "cbt2": dict(self.cbt2),
                "shuffle": {"every": INTERVAL, "last": self.last_random_walk,
                            "next_in": max(0, int(self.next_walk - time.monotonic())),
                            "chat": shuffle.PING_TEXT},
                "updated_at": now_iso(),
            }
            atomic_write(self.run_dir / "status.json", json.dumps(details, ensure_ascii=False))

    def result(self, code=0):
        atomic_write(self.run_dir / "result.json", json.dumps({"code": code, "at": now_iso()}))
        return code

    # -- engine hooks ------------------------------------------------------
    def install_engine(self):
        from logic.registration import RegistrationConfig
        from logic.json_ui import JsonUIConfig
        from logic.events import emitter
        from samp.interfaces import InterfaceID

        worker = self
        account_password = self.password

        @emitter.on("onShowChat", sync=True)
        def on_chat(api, message):
            with worker.lock:
                worker.screen["Чат"] = clean_secret(message, account_password)[:400]
            target = worker.repeat_target
            if not target:
                return
            with worker.lock:
                worker.repeat_debug["seen"] += 1
            parsed = chatmatch.parse_chat_line(message)
            if parsed is None:
                return
            author, body = parsed
            if author.casefold() != target:
                return
            with worker.lock:
                worker.repeat_debug["matched"] += 1
            if not chatmatch.is_repeatable(body):
                with worker.lock:
                    worker.repeat_debug["skipped"] += 1
                return
            key = author.casefold() + "|" + body
            now = time.monotonic()
            if now - worker.repeat_seen.get(key, 0.0) < 2.0:
                return
            worker.repeat_seen[key] = now
            if len(worker.repeat_seen) > 100:
                worker.repeat_seen.clear()
            try:
                api.sendchat(body)
                with worker.lock:
                    worker.repeat_debug["sent"] += 1
                    worker.repeat_debug["last"] = "повторяю: " + clean_secret(body, account_password)[:90]
            except Exception:
                pass

        @emitter.on("onShowDialog", sync=True)
        def on_dialog(api, dialog_id, style, title, info, button1, button2):
            worker.screen["Диалог"] = f"{title or ''}\n{info or ''}"[:600]
            worker.buttons["Диалог"] = [button1, button2]

        @emitter.on("onNpcDialog", sync=True)
        def on_npc(api, name, text, model, choices):
            labels = [f"{item.get('text') or '(без названия)'} (ID {item.get('key')})"
                      for item in choices if isinstance(item, dict)]
            worker.screen["NPC"] = f"{name}\n{text}"[:800]
            worker.buttons["NPC"] = labels[:10]
            with worker.lock:
                worker.npc_keys.clear()
                worker.npc_keys.update(item["key"] for item in choices
                                       if isinstance(item, dict) and type(item.get("key")) is int)
                worker.tutorial_npc = (name, text, choices)
                worker.tutorial_trace.append(clean_secret("NPC: " + str(name) + " | " + " | ".join(labels), account_password)[:400])

        @emitter.on("onQuestTask", sync=True)
        def on_quest(api, text):
            worker.screen["Задание"] = clean_secret(text, account_password)
            with worker.lock:
                task = clean_secret(text, account_password)
                if normalize(task) != normalize(worker.tutorial_task):
                    worker.tutorial_trace.append("Задание: " + task)
                    worker.tutorial_walk_attempted = False
                worker.tutorial_task = task
                worker.tutorial_quest_active = normalize(task) == "подойти к дяде славе"
                if worker.tutorial_quest_active:
                    worker.tutorial_seen = True

        @emitter.on("OnShowTextDraw", sync=True)
        def on_textdraw(api, textdraw_id, info):
            with worker.lock:
                worker.textdraws[textdraw_id] = (clean_secret(info.get("text"), account_password)[:300],
                                                 bool(info.get("selectable")))
                if len(worker.textdraws) > 200:
                    worker.textdraws.pop(next(iter(worker.textdraws)))

        @emitter.on("OnHideTextDraw", sync=True)
        def on_textdraw_hide(api, textdraw_id):
            worker.textdraws.pop(textdraw_id, None)

        @emitter.on("OnSetCheckpoint", sync=True)
        def on_checkpoint(api, x, y, z, radius):
            worker.checkpoint = [x, y, z, radius]

        @emitter.on("OnDisableCheckpoint", sync=True)
        def on_checkpoint_off(api):
            worker.checkpoint = None

        @emitter.on("OnFreeze", sync=True)
        def on_freeze(api, value):
            worker.frozen = bool(value)

        @emitter.on("onSetMapIcon", sync=True)
        def on_map_icon(api, icon_id, xyz, marker_type, style):
            worker.map_icons[icon_id] = {"position": list(xyz), "type": marker_type, "style": style}

        @emitter.on("onRemoveMapIcon", sync=True)
        def on_map_icon_off(api, icon_id):
            worker.map_icons.pop(icon_id, None)

        @emitter.on("OnSetPosition", sync=True)
        def on_position(api, x, y, z):
            worker.server_position = [x, y, z]

        @emitter.on("onRegistrationState", sync=True)
        def on_registration(api, state):
            worker.note("Авторизация: " + str(state))
            with worker.lock:
                worker._engine_auth_state = str(state)

        @emitter.on("onconnect", sync=True)
        def on_connected(api):
            with worker.lock:
                worker.world_seen = False
                worker.network_failure = None
                worker.failure = None
            worker.note("INIT_GAME получен: сетевое соединение установлено")

        @emitter.on("disconnect", sync=True)
        def on_disconnect(api):
            with worker.lock:
                worker.world_seen = False
                if worker.network_failure is None:
                    worker.network_failure = "disconnected"
                    worker.failure = {"code": "disconnected", "stage": "receive",
                                      "reason": "Сервер прислал уведомление об отключении"}
                worker.note("Соединение закрыто")

        def record_failure(code, stage, reason):
            with worker.lock:
                worker.network_failure = code
                worker.failure = {"code": code, "stage": stage, "reason": reason[:300]}
                worker.note(code + ": " + stage + " — " + reason[:200])

        @emitter.on("onHandshakeFailed", sync=True)
        def on_handshake_failed(api, stage, reason, ip, port):
            if stage == "transport":
                code = "transport_error"
            elif stage == "invalid_password":
                code = "connection_rejected"
            elif str(reason).lower().startswith("no "):
                code = "handshake_timeout"
            else:
                code = "connection_failed"
            record_failure(code, str(stage), str(reason))

        @emitter.on("onKick", sync=True)
        def on_kick(api, reason_code):
            reasons = {1: "Несовместимая версия", 2: "Ник уже подключён",
                       3: "Несовместимая версия мода", 4: "Нет свободных слотов",
                       10: "Отказ сервера (проверка версии/полей join)"}
            record_failure("connection_rejected", "CONNECTION_REJECTED",
                           f"{reason_code}: {reasons.get(reason_code, 'Неизвестный код отказа')}")
            with worker.lock:
                if cbt2.looks_like_version_reject(reason_code) and worker.cbt2.get("enabled"):
                    worker.cbt2["rejections"] = worker.cbt2.get("rejections", 0) + 1
                    if worker.cbt2["rejections"] <= len(cbt2.JOIN_VARIANTS):
                        worker.cbt2_state.advance()
                        worker.cbt2["variant"] = worker.cbt2_state.name()
                        worker.cbt2["next_variant"] = worker.cbt2_state.index
                    worker.note("CBT2: сервер отклонил версию — следующий профиль "
                                + worker.cbt2_state.name())

        @emitter.on("onServerTimeout", sync=True)
        def on_server_timeout(api, elapsed, timeout):
            record_failure("server_timeout", "receive", f"Нет пакетов {elapsed:.1f} с (лимит {timeout:.1f} с)")

        @emitter.on("onReceiveJSON", key=InterfaceID.SPAWN_SELECT, sync=True)
        def on_spawn_menu(api, interface_id, data):
            if not isinstance(data, dict):
                return
            if data.get("c") == 1:
                worker.spawn_options = None
            elif isinstance(data.get("m"), list):
                worker.spawn_options = data["m"]

        self.interface_id = InterfaceID

    # -- tutorial / skip ---------------------------------------------------
    def skip_tutorial(self, api, auth_state):
        """Bbot order, exactly: /stopq → «Управление заданием» → «Прервать задание».

        The management dialog is a list (style 2). Its rows are matched by
        meaning, so a Portuguese client («Interromper conclusão») works too.
        """
        if self.mode not in ("auto", "existing", "keepalive"):
            return
        if auth_state not in ("submitted", "authenticated"):
            return
        dialog = api.GetDialog()
        opened = isinstance(dialog, dict) and dialog.get("dialog_id") not in (None, -1, 65535)
        # -- step 1: ask the server to stop the quest -------------------------
        if not self.skip_attempted and opened:
            self.skip_attempted = True
            try:
                api.sendchat("/stopq")
                self.note("Пропуск: /stopq отправлено")
            except Exception as exc:
                self.skip_error = True
                self.note("Пропуск: ошибка /stopq (" + type(exc).__name__ + ")")
            return
        # -- step 2/3: answer the dialog the server opens --------------------
        if not opened:
            return
        identity = (dialog.get("dialog_id"), dialog.get("dialog_style"),
                    hash(str(dialog.get("dialog_info"))), hash(str(dialog.get("dialog_title"))))
        if self.dialog_answered == identity:
            return
        row = tutorial.tutorial_dialog_choice(dialog)
        if row is None:
            if not self.skip_attempted:
                # No management list yet: this is the first dialog, send /stopq.
                self.skip_attempted = True
                try:
                    api.sendchat("/stopq")
                    self.note("Пропуск: /stopq отправлено (диалог " + str(dialog.get("dialog_id")) + ")")
                except Exception as exc:
                    self.skip_error = True
                    self.note("Пропуск: ошибка /stopq (" + type(exc).__name__ + ")")
            else:
                self.dialog_trace.append("Диалог не похож на управление заданием: "
                                         + str(dialog.get("dialog_title"))[:60])
            return
        self.dialog_answered = identity
        rows = tutorial.dialog_rows(dialog)
        try:
            if row >= 0 and dialog.get("dialog_style") in (2, 4, 5):
                sent = bool(api.SendDialogResponse(r=1, l=row))
            else:
                sent = bool(api.SendDialogResponse(r=1, i=""))
            self.skip_sent = sent
            self.note("Пропуск: выбран пункт «" + (rows[row] if row < len(rows) else str(row))
                      + "» — " + ("отправлено" if sent else "не отправлено"))
            self.dialog_trace.append("Ответ на диалог: " + str(row) + " отдан движку")
        except Exception as exc:
            self.skip_error = True
            self.dialog_trace.append("Ошибка ответа на диалог: " + type(exc).__name__)
        # A second confirmation (RU client) is a normal style-0 dialog with
        # «Прекратить»: handled on the next tick because the dialog changes.
        return

    def tutorial_tick(self, api, auth_state):
        if auth_state not in ("submitted", "authenticated"):
            return
        if self.mode == "massreg":
            return
        self.skip_tutorial(api, auth_state)
        if not self.tutorial_quest_active and self.tutorial_state == "idle":
            self.tutorial_state = "waiting_quest"
        if not self.tutorial_quest_active:
            return
        if time.monotonic() < self.next_label_scan:
            pass
        else:
            self.next_label_scan = time.monotonic() + 5.0
            try:
                labels = []
                position = api.getbotposition()
                for label_id, label in api.getall3dtextlabels().items():
                    if label.get("attached_player_id") != 65535 or label.get("attached_vehicle_id") != 65535:
                        continue
                    point = (label["x"], label["y"], label["z"])
                    distance = math.dist(position, point)
                    if distance <= 100:
                        labels.append({"id": label_id, "text": clean_secret(label.get("text"), self.password)[:120],
                                       "position": [round(v, 2) for v in point], "distance": round(distance, 1)})
                self.nearby_labels = sorted(labels, key=lambda item: item["distance"])[:10]
            except (ValueError, TypeError, KeyError, RuntimeError):
                pass
        npc = self.tutorial_npc
        task = self.tutorial_task
        signature = (npc[0], npc[1]) if npc else None
        key = tutorial.npc_answer(task, npc[0], npc[2]) if npc else None
        if (key is not None and key in self.npc_keys and signature != self.tutorial_npc_answered
                and self.tutorial_state != "manual_stage"):
            self.tutorial_npc_answered = signature
            self.tutorial_walk_attempted = True
            self.tutorial_state = "npc_answered"
            try:
                api.send_npc_dialog_response(key)
                self.tutorial_trace.append("Дядя Слава: «Хорошо» передано движку; ждём новое задание")
            except Exception as exc:
                self.tutorial_state = "manual_stage"
                self.tutorial_trace.append("Ошибка ответа NPC: " + type(exc).__name__)
            return
        if self.tutorial_walk_attempted or self.npc_keys or npc:
            return
        point = None
        source = "Checkpoint"
        position = api.getbotposition()
        sync = api.getbotsyncstate()
        point = tutorial.walk_target(task, self.checkpoint, position, sync, self.frozen)
        if point is None and self.checkpoint is None:
            point = tutorial.slava_map_target(task, self.map_icons, self.nearby_labels, position, sync, self.frozen)
            source = "MapIcon + 3D label"
        if point == self.tutorial_last_point:
            point = None
        interact = (self.tutorial_state in ("waiting_checkpoint", "walk_started")
                    and self.frozen is False and sync == "onfoot"
                    and api.getbottargetposition() is None
                    and not self.tutorial_interaction_attempted
                    and tutorial.slava_dialog_allows_interaction(api.GetDialog())
                    and tutorial.slava_interaction_ready(task, self.map_icons, self.nearby_labels, position))
        if interact:
            self.tutorial_interaction_attempted = True
            self.tutorial_walk_attempted = True
            self.tutorial_state = "interaction_requested"
            try:
                api.pickup_interact(18)
                self.tutorial_trace.append("Дядя Слава: взаимодействие передано движку; ждём NPC")
            except Exception as exc:
                self.tutorial_state = "interaction_failed"
                self.tutorial_trace.append("Ошибка взаимодействия: " + type(exc).__name__)
            return
        if point is not None and api.getbottargetposition() is None:
            self.tutorial_walk_attempted = True
            self.tutorial_last_point = point
            try:
                movement = api.MoveToCoord(*point, mode="walk", stop_on_dialog=True)
                self.tutorial_state = "walk_started"
                self.tutorial_trace.append(f"Движение к точке {point} ({source}) запрошено, ID {movement}")
            except Exception as exc:
                self.tutorial_state = "walk_failed"
                self.tutorial_trace.append("Ошибка движения: " + type(exc).__name__)

    # -- shuffle steps + "!" (Сущест / keepalive) ---------------------------
    def random_walk_tick(self, api, auth_state):
        """One small forward/back/left/right step, then "!" in chat, every INTERVAL."""
        if self.mode != "keepalive" or auth_state not in ("submitted", "authenticated"):
            return
        if self.stopping or time.monotonic() < self.next_walk:
            return
        self.next_walk = time.monotonic() + INTERVAL
        self.last_random_walk = {"at": now_iso(), "result": "шаг не выполнен"}
        if self.frozen is True or api.getbotsyncstate() != "onfoot":
            self.last_random_walk = {"at": now_iso(), "result": "пропущено: управление заблокировано или не пешком"}
        else:
            try:
                position = api.getbotposition()
                rotation = api.getbotrotation()
                distance = SHUFFLE_MIN_METERS + (int.from_bytes(os.urandom(2), "big") % 201) / 100.0
                direction = shuffle.DIRECTIONS[int.from_bytes(os.urandom(1), "big") % len(shuffle.DIRECTIONS)]
                target = shuffle.step_target(position, shuffle.normalize_rotation(rotation), direction, distance)
                if target is None:
                    raise ValueError("нет позиции или поворота")
                movement = api.MoveToCoord(*target, mode="walk", stop_on_dialog=True)
                self.last_random_walk = {
                    "at": now_iso(), "result": "шаг запрошен", "direction": direction,
                    "distance": round(distance, 2), "movement_id": movement,
                    "from": [round(float(v), 2) for v in position],
                    "to": [round(v, 2) for v in target],
                }
                self.note(f"Шаг {direction} на {distance:.1f} м, ID {movement}")
            except Exception as exc:
                self.last_random_walk = {"at": now_iso(), "result": "ошибка: " + type(exc).__name__}
                self.note("Шаг не выполнен: " + type(exc).__name__)
        if self.world_seen:
            try:
                api.sendchat(shuffle.PING_TEXT)
                self.last_random_walk["chat"] = shuffle.PING_TEXT
                self.note("В чат отправлено: " + shuffle.PING_TEXT)
            except Exception as exc:
                self.last_random_walk["chat_error"] = type(exc).__name__
                self.note("Сообщение «!» не отправлено: " + type(exc).__name__)

    def spawn_request_tick(self, api):
        request = self.run_dir / "spawn_request.json"
        if not request.exists():
            return
        try:
            payload = json.loads(request.read_text())
        finally:
            request.unlink(missing_ok=True)
        spawn_id = payload.get("id") if isinstance(payload, dict) else None
        offered = (self.spawn_options is not None
                   and any(type(item) is int and item == spawn_id for item in self.spawn_options))
        if not offered:
            self.note(f"Выбор спавна отклонён: ID {spawn_id!r} не подтверждён меню")
            return
        sent = api.select_spawn(spawn_id)
        self.note(f"Выбор спавна {spawn_id}: " + ("поставлен в очередь" if sent else "не отправлен"))

    # -- manual control ----------------------------------------------------
    def control_tick(self, api, auth_state):
        request = self.run_dir / "control_request.json"
        if not request.exists():
            return
        try:
            job = json.loads(request.read_text())
        except (OSError, ValueError):
            request.unlink(missing_ok=True)
            return
        finally:
            request.unlink(missing_ok=True)
        try:
            if time.time() - job.get("time", 0) > 15:
                raise ValueError("Запрос устарел")
            if auth_state not in ("authenticated", "submitted"):
                raise ValueError("Авторизация ещё не завершена")
            action = job.get("action")
            value = job.get("value")
            if action in ("chat", "scheduled_chat"):
                if not isinstance(value, str) or not value.strip() or len(value.encode("utf-8")) > 240:
                    raise ValueError("Некорректный текст")
                if action == "scheduled_chat":
                    if auth_state != "authenticated" and not self.world_seen:
                        raise ValueError("Автотекст: нужен подтверждённый вход")
                    if value.lstrip().startswith("/"):
                        raise ValueError("Автотекст: команды не отправляются")
                api.sendchat(value)
                result = "Автотекст передан движку" if action == "scheduled_chat" else "Сообщение передано движку"
            elif action in ("follow", "repeat"):
                if value is None or (isinstance(value, str) and value.strip().casefold() in ("", "стоп", "stop")):
                    if action == "follow":
                        self.follow_target = None
                        self.follow_active = False
                        result = "Слежение выключено"
                    else:
                        self.repeat_target = None
                        result = "Повтор текста выключен"
                elif isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_\[\]]{1,32}", value.strip()):
                    if action == "follow":
                        self.follow_target = value.strip().casefold()
                        self.follow_active = False
                        result = f"Слежение включено за {value.strip()} — бот пойдёт с 10 м"
                    else:
                        self.repeat_target = value.strip().casefold()
                        result = f"Повтор текста включён — боты повторяют сообщения {value.strip()}"
                else:
                    raise ValueError("Некорректный ник")
            elif action == "walk":
                if not isinstance(value, list) or len(value) != 3 or not all(
                        type(v) in (float, int) and math.isfinite(v) for v in value):
                    raise ValueError("Некорректные координаты")
                if self.frozen is True:
                    raise ValueError("Сервер заблокировал управление")
                if api.getbotsyncstate() != "onfoot":
                    raise ValueError("Персонаж не пешком")
                movement_id = api.MoveToCoord(*value, mode="walk", stop_on_dialog=True)
                result = f"Движение запущено: ID {movement_id}"
            elif action == "halt":
                result = "Движение остановлено" if api.StopMoveToCoord() else "Нет активного движения"
            elif action == "players":
                names = api.getallplayers()
                nearby = api.getplayers()
                self.players_view = clean_secret(
                    f"Известно игроков: {len(names)}. В зоне стрима: {len(nearby)}.\n"
                    + "\n".join(f"{pid}: {player.name}" for pid, player in list(nearby.items())[:30]), self.password)
                result = "Список игроков обновлён"
            elif action == "inventory":
                if not api.open_inventory():
                    raise ValueError("Инвентарь не запрошен")
                result = "Инвентарь запрошен; обновите просмотр"
            elif action == "npc":
                if type(value) is not int or value not in self.npc_keys:
                    raise ValueError("NPC не предлагает эту кнопку")
                api.send_npc_dialog_response(value)
                result = "Ответ NPC передан движку"
            elif action == "textdraw":
                if type(value) is not int or value not in self.textdraws or not self.textdraws[value][1]:
                    raise ValueError("TextDraw недоступен для выбора")
                api.sendClickTextdraw(value)
                result = "Нажатие передано движку"
            elif action == "dialog":
                dialog = api.GetDialog()
                if not dialog or dialog.get("dialog_id") in (None, -1, 65535):
                    raise ValueError("Диалог закрыт")
                style = dialog.get("dialog_style")
                if value == -1:
                    sent = api.SendDialogResponse(r=0, i="")
                elif style in (2, 4, 5) and type(value) is int and value >= 0:
                    sent = api.SendDialogResponse(r=1, l=value)
                elif style == 0 and value == 0:
                    sent = api.SendDialogResponse(r=1, i="")
                else:
                    raise ValueError("Этот тип ответа не поддержан")
                result = "Ответ диалогу передан движку" if sent else "Ответ не отправлен"
            else:
                raise ValueError("Неизвестное действие")
        except Exception as exc:
            result = "Действие не выполнено: " + (str(exc) if isinstance(exc, ValueError) else type(exc).__name__)
        self.control_result = clean_secret(result, self.password)
        self.note(self.control_result)

    def follow_tick(self, api):
        if not self.follow_target:
            return
        try:
            me = api.getbotposition()
            target = None
            for player in api.getplayers().values():
                if normalize(player.name) == self.follow_target:
                    target = player
                    break
            now = time.monotonic()
            if target is None or me is None:
                if self.follow_active and now - self.follow_last_walk > 6:
                    api.StopMoveToCoord()
                    self.follow_active = False
                return
            point = (float(target.x), float(target.y), float(target.z))
            distance = math.dist((float(me[0]), float(me[1]), float(me[2])), point)
            if distance <= 10 or (self.follow_active and distance <= 60):
                self.follow_active = True
                moved = self.follow_last_point is None or math.dist(self.follow_last_point, point) > 2.5
                if (moved or now - self.follow_last_walk > 8) and api.getbotsyncstate() == "onfoot":
                    api.MoveToCoord(*point, mode="walk", stop_on_dialog=True)
                    self.follow_last_point = point
                    self.follow_last_walk = now
            elif self.follow_active and distance > 60:
                api.StopMoveToCoord()
                self.follow_active = False
        except Exception:
            pass

    # -- main --------------------------------------------------------------
    def run(self):
        engine.ensure_dirs()
        profile = engine.profile_path(self.ip, self.port, self.nick)
        engine.get_profile(self.ip, self.port, self.nick, self.password)
        engine.prepare_engine()
        sys.path.insert(0, str(engine.ENGINE_DIR))

        from bot import Bot
        import bot as engine_bot
        from core import logger
        from logic.registration import RegistrationConfig
        from logic.json_ui import JsonUIConfig
        from samp.sync import PlayerSyncScheduler
        from samp.packets import PacketBuilder
        from samp.interfaces import build_json_packet

        # The engine hardcodes 20; the game accepts longer (e.g. 21) names.
        engine_bot.MAX_NICKNAME_LEN = max(int(engine_bot.MAX_NICKNAME_LEN), 32)
        logger.configure(info=True, debug=False, packet=False, event=False, chat=False, dialog=False, gametext=False)

        class HeadlessBot(Bot):
            def _start_window_title_updater(self):
                pass

        self.install_engine()
        engine.install_version_patch(self.ip, self.port, note=self.engine_log.append)
        # -- CBT2 entry: whitelist Host, exact join header, device telemetry --
        self.cbt2["enabled"] = cbt2.is_version_endpoint(self.ip, self.port)
        version = None
        if self.cbt2["enabled"]:
            version, source = cbt2.version_for_endpoint(engine, self.ip, self.port)
            self.cbt2.update({
                "version": version, "source": source,
                "variant": self.cbt2_state.name(),
                "whitelist": cbt2.resolve_whitelist_host(self.ip, self.port),
            })
            installed = cbt2.install_version_patch(
                engine, self.ip, self.port, version, self.cbt2_state, note=self.engine_log.append,
            )
            self.note(f"CBT2: версия клиента {version} ({source}), профиль "
                      f"{self.cbt2_state.index + 1}/{len(cbt2.JOIN_VARIANTS)} "
                      f"«{self.cbt2_state.name()}», whitelist Host: {self.cbt2['whitelist']}"
                      + ("" if installed else " — патч join не применился"))
        else:
            engine.install_version_patch(self.ip, self.port, note=self.engine_log.append)

        bot = HeadlessBot(
            self.ip, self.port, self.nick,
            sync_scheduler=PlayerSyncScheduler(), fps=50,
            proxy_address=self.proxy,
            json_ui=JsonUIConfig(console_output=False),
            registration=RegistrationConfig(enabled=True, password=self.password),
        )
        self.bot = bot
        if self.cbt2["enabled"]:
            from logic.events import emitter
            cbt2.install_session_join(engine, bot.session, self.ip, self.port, version,
                                      self.cbt2_state, note=self.engine_log.append)
            cbt2.configure_session(bot.session, self.ip, self.port,
                                   seed=f"{self.ip}:{self.port}:{self.nick}",
                                   engine_dir=engine.ENGINE_DIR, emitter=emitter,
                                   note=self.note)
            self.cbt2["telemetry"] = True

        def on_stop(_signum, _frame):
            self.stopping = True
            def goodbye():
                try:
                    bot.session.send_disconnection_notification()
                except Exception:
                    pass
            threading.Thread(target=goodbye, daemon=False).start()

        signal.signal(signal.SIGTERM, on_stop)
        signal.signal(signal.SIGINT, on_stop)

        self.report("connecting", force=True)
        if not bot.api.connect():
            code = self.network_failure or "connection_failed"
            self.report(code, force=True)
            return self.result(1)
        while not self.stopping:
            auth_state = bot.session.registration.status()["state"]
            if auth_state == "nickname_taken":
                self.failure = {"code": "nickname_taken", "reason": "Ник занят"}
                self.report("nickname_taken", force=True)
                self.note("Сервер: ник уже занят")
                return self.result(1)
            if self.network_failure is not None and not bot.session.is_reconnecting():
                self.report(self.network_failure, force=True)
                return self.result(1)
            if bot.session.is_reconnecting():
                self.report("connecting")
            elif bot.api.is_connected():
                self.spawn_request_tick(bot.api)
                if self.mode == "massreg":
                    # Registration accepted (state submitted / authenticated) is
                    # the deliverable. Exit; the server records credentials.
                    if auth_state in ("submitted", "authenticated"):
                        self.note("Регистрация принята сервером (" + auth_state + ")")
                        self.report(auth_state, force=True)
                        return self.result(0)
                self.tutorial_tick(bot.api, auth_state)
                self.control_tick(bot.api, auth_state)
                self.follow_tick(bot.api)
                self.random_walk_tick(bot.api, auth_state)
                dialog = bot.api.GetDialog()
                try:
                    self.character = {
                        "id": bot.api.getbotid(), "position": bot.api.getbotposition(),
                        "target": bot.api.getbottargetposition(), "interior": bot.api.getbotinterior(),
                        "health": bot.api.getbothealth(), "armour": bot.api.getbotarmour(),
                        "money": bot.api.getbotmoney(), "skin": bot.api.getbotskin(),
                        "sync": bot.api.getbotsyncstate(),
                    }
                except (ValueError, TypeError, KeyError, RuntimeError):
                    self.character = None
                self.report(auth_state)
            elif bot.session.is_handshake_recovery_pending():
                self.report("connecting")
            else:
                self.report("disconnected")
                return self.result(1)
            time.sleep(1)
        self.report("stopped", force=True)
        return self.result(0)


def main(argv):
    if len(argv) != 4:
        print("usage: br_worker.py <mode> <target-json> <run-dir>", file=sys.stderr)
        return 2
    mode, target_raw, run_dir = argv[1], argv[2], argv[3]
    try:
        target = json.loads(target_raw)
    except ValueError:
        print("target must be JSON", file=sys.stderr)
        return 2
    for field in ("ip", "port", "nick", "password"):
        if field not in target:
            print(f"target is missing {field}", file=sys.stderr)
            return 2
    worker = Worker(mode, target, run_dir)
    try:
        return worker.run()
    except SystemExit:
        raise
    except Exception as exc:  # report without crashing the parent
        worker.note("Ошибка воркера: " + type(exc).__name__ + ": " + str(exc)[:300])
        worker.report("error", force=True)
        return 3


if __name__ == "__main__":
    sys.exit(main(sys.argv))
