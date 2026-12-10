"""Black Russia engine: pinned PyRakBR fork, version patch, local profiles.

The engine is the MIT-licensed PyRakBR fork pinned by revision (same revision
Bbot used). It is downloaded once into DATA_DIR/br/engine and reused after
that. Nothing here talks to Telegram; the Node server owns Telegram and starts
`br_worker.py` as a child process per account.
"""
import json
import os
import re
import struct
import time
import urllib.request
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from zipfile import ZipFile

REVISION = "2aa048da0219124e1c0c5b4cbb81805c45e28338"
ENGINE_URL = "https://codeload.github.com/Sahiro01/PyRakBR-fork/zip/" + REVISION

DATA_DIR = Path(os.environ.get("DATA_DIR") or Path(__file__).resolve().parents[2] / "data")
BR_DIR = DATA_DIR / "br"
ENGINE_DIR = BR_DIR / "engine" / ("PyRakBR-" + REVISION)
PROFILES_DIR = BR_DIR / "profiles"
CACHE_DIR = BR_DIR / "cache"


def ensure_dirs():
    for directory in (BR_DIR, PROFILES_DIR, CACHE_DIR):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)


def prepare_engine():
    """Download and unpack the pinned engine once; return its directory."""
    if (ENGINE_DIR / "bot.py").is_file():
        # Older installs predate server_ips.txt and the CBT2 whitelist needs it.
        if not (ENGINE_DIR / "server_ips.txt").is_file():
            try:
                with TemporaryDirectory(dir=BR_DIR) as directory:
                    archive = Path(directory) / "ips.zip"
                    with urllib.request.urlopen(ENGINE_URL, timeout=60) as response:
                        archive.write_bytes(response.read(8 * 1024 * 1024 + 1))
                    with ZipFile(archive) as zip_file:
                        for entry in zip_file.infolist():
                            parts = PurePosixPath(entry.filename).parts[1:]
                            if not entry.is_dir() and parts == ("server_ips.txt",):
                                (ENGINE_DIR / "server_ips.txt").write_bytes(zip_file.read(entry))
                                break
            except Exception:
                pass
        return ENGINE_DIR
    ensure_dirs()
    with TemporaryDirectory(dir=BR_DIR) as directory:
        temp = Path(directory)
        archive = temp / "source.zip"
        with urllib.request.urlopen(ENGINE_URL, timeout=60) as response:
            archive.write_bytes(response.read(8 * 1024 * 1024 + 1))
        if archive.stat().st_size > 8 * 1024 * 1024:
            raise ValueError("Unexpected PyRakBR archive size")
        source = temp / "source"
        with ZipFile(archive) as zip_file:
            for entry in zip_file.infolist():
                parts = PurePosixPath(entry.filename).parts[1:]
                if entry.is_dir() or not parts or ".." in parts:
                    continue
                if parts[0] not in {"core", "logic", "samp", "bot.py", "LICENSE", "server_ips.txt"}:
                    continue
                target = source.joinpath(*parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(zip_file.read(entry))
        if not (source / "bot.py").is_file():
            raise ValueError("PyRakBR source is missing bot.py")
        ENGINE_DIR.parent.mkdir(parents=True, exist_ok=True)
        source.rename(ENGINE_DIR)
    return ENGINE_DIR


def profile_path(ip, port, nick):
    return PROFILES_DIR / f"{ip}_{port}_{nick}" / "account.json"


def get_profile(ip, port, nick, password=None):
    """Create or refresh the local profile; password None keeps the stored one."""
    path = profile_path(ip, port, nick)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if password is None:
        try:
            password = json.loads(path.read_text())["password"]
        except (OSError, ValueError, KeyError):
            password = str(100000 + int.from_bytes(os.urandom(4), "big") % 900000)
    tmp = path.with_suffix(".tmp")
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as handle:
        json.dump({"ip": ip, "port": port, "nick": nick, "password": password}, handle)
    tmp.replace(path)
    return path


def random_nick(ip, port, used):
    import secrets
    names = ("Alex", "Mark", "Daniel", "Roman", "Max", "Ivan", "Anton", "Artem", "Leon", "David")
    while True:
        surname = "".join(secrets.choice("abcdefghijklmnopqrstuvwxyz") for _ in range(8)).capitalize()
        nick = f"{secrets.choice(names)}_{surname}"
        if nick.casefold() not in used and not profile_path(ip, port, nick).exists():
            return nick


# ---------------------------------------------------------------------------
# Client build version for servers that verify it (brvercheck).
# Ported from Bbot's brversion.py; the server list and payload shapes are
# observations of those servers, not a universal protocol.
# ---------------------------------------------------------------------------
VERSION_URL = ("https://github.com/unfortprojects/brvercheck/raw/"
               "refs/heads/main/versions/cbt2.txt")
CACHE_TTL = 12 * 3600
FALLBACK = 1630
JOIN_BUILD_OFFSET = 5
RELEASE_VALUE = 1619
VERSION_ENDPOINTS = {
    ("80.66.82.19", 7040),
    ("80.66.82.19", 7030),
    ("185.169.134.21", 5125),
    ("185.169.134.20", 5125),
}


def _version_cache():
    return CACHE_DIR / "br_version.txt"


def _override_path():
    return CACHE_DIR / "br_version_override.txt"


def override_value():
    try:
        text = _override_path().read_text().strip().casefold()
    except OSError:
        return None
    if not text or text in ("auto", "авто"):
        return None
    try:
        value = int(text)
    except ValueError:
        return None
    return value if 1000 <= value <= 999999 else None


def set_override(text):
    ensure_dirs()
    cleaned = str(text or "").strip()
    if cleaned.casefold() in ("", "auto", "авто"):
        try:
            _override_path().unlink()
        except OSError:
            pass
        return None
    value = int(cleaned)
    if not 1000 <= value <= 999999:
        raise ValueError(value)
    _override_path().write_text(str(value))
    return value


def _read_cache():
    try:
        return int(_version_cache().read_text().strip())
    except (OSError, ValueError):
        return None


def fetch_version(timeout=10):
    cached = _read_cache()
    try:
        fresh = time.time() - _version_cache().stat().st_mtime < CACHE_TTL
    except OSError:
        fresh = False
    if cached is not None and fresh:
        return cached
    try:
        request = urllib.request.Request(VERSION_URL, headers={"User-Agent": "WaysCase-br"})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            text = response.read(64).decode("ascii", "replace")
        match = re.search(r"\d+", text)
        if not match:
            raise ValueError("no number in version file")
        value = int(match.group())
        ensure_dirs()
        _version_cache().write_text(str(value))
        return value
    except Exception:
        return cached if cached is not None else FALLBACK


def patch_join_bytes(raw, version):
    data = bytearray(raw)
    if len(data) >= JOIN_BUILD_OFFSET + 4:
        struct.pack_into("<I", data, JOIN_BUILD_OFFSET, int(version))
    return bytes(data)


def _v_num(raw, version):
    return patch_join_bytes(raw, version)


def _v_num_slot(raw, version):
    data = bytes(raw)
    value = str(int(version)).encode("ascii")
    return (data[:JOIN_BUILD_OFFSET] + struct.pack("<I", int(version))
            + bytes([len(value)]) + value + data[10:])


def _v_num_tail(raw, version):
    data = patch_join_bytes(raw, version)
    value = str(int(version)).encode("ascii")
    return data + bytes([len(value)]) + value


def _make_tail(value):
    def build(raw, _version):
        data = patch_join_bytes(raw, value)
        text = str(value).encode("ascii")
        return data + bytes([len(text)]) + text
    return build


def _v_plain(raw, version):
    return bytes(raw)


# Same candidate order as Bbot: tail shapes first, slot shapes last.
JOIN_VARIANTS = (
    ("число+хвост V", _v_num_tail),
    ("число+хвост 1627", _make_tail(1627)),
    ("число+хвост 1628", _make_tail(1628)),
    ("число+хвост 1629", _make_tail(1629)),
    ("число+хвост 1630", _make_tail(1630)),
    ("число+хвост 1631", _make_tail(1631)),
    ("число+хвост 1632", _make_tail(1632)),
    ("число V", _v_num),
    ("число+слот V", _v_num_slot),
    ("без изменений", _v_plain),
)


class JoinVersion:
    """Mutable join-variant state for one worker process."""

    def __init__(self):
        self.index = 0
        self.pinned = False

    def advance(self):
        self.index = (self.index + 1) % len(JOIN_VARIANTS)


def install_version_patch(ip, port, state=None, note=None):
    """Patch RPC_BUILDERS['client_join'] when the endpoint checks the build.

    Returns the version reported to the server, or None when the endpoint is
    not in VERSION_ENDPOINTS or the engine import failed.
    """
    if (str(ip).strip(), int(port)) not in VERSION_ENDPOINTS:
        return None
    manual = override_value()
    version = manual if manual is not None else fetch_version()
    source = "вручную" if manual is not None else "brvercheck cbt2"
    state = state or JoinVersion()
    name, builder = JOIN_VARIANTS[state.index]
    try:
        from samp.packets import RPC_BUILDERS, RPCConstants

        original = RPC_BUILDERS["client_join"][1]

        def payload_client_join(nickname, server_challenge=None, _builder=builder, _original=original):
            raw, _bitlen = _original(nickname, server_challenge)
            shaped = _builder(raw, version)
            if note is not None:
                try:
                    note(f"join отправлен ({nickname}): {shaped.hex()}")
                except Exception:
                    pass
            return shaped, len(shaped) * 8

        RPC_BUILDERS["client_join"] = (RPCConstants.CLIENT_JOIN, payload_client_join)
    except Exception:
        return None
    if note is not None:
        note(f"Версия клиента для сервера: {version} ({source}) — join-вариант "
             f"{state.index + 1}/{len(JOIN_VARIANTS)} «{name}»")
    return version
