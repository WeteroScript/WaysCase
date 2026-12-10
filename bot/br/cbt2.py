"""Black Russia CBT2 entry: HTTP whitelist, exact join header, device telemetry.

Ported from the Bbot branch `arena/7889ebbc-bbot` (`brversion.py`) and verified
against the official Android client `com.br.cbt2` (build 1630) and the pinned
PyRakBR fork:

1. HTTP Anti-DDoS whitelist. Before the RakNet UDP handshake the client sends
   `GET / HTTP/1.1` with `Host: <server>.blackrussia.online` (for the CBT2
   servers — `red.blackrussia.online`). Without it the UDP packets are dropped.
2. `RPC_CLIENT_JOIN` (RPC 67) has a 10-byte header `<IBIB`:
   `challenge, platform, version, fingerprint` + `[u8 nick_len][nick]`.
   Android sends `challenge = server_challenge ^ 0xFE1` and `platform = 1`.
3. After auth the server asks `screenId=99`; the client answers on
   `screenId=38` with `{"t": 9, ...}` device identifiers.

The engine already ships an `HttpPrePing` that derives the `Host` from
`server_ips.txt`; this module keeps the mapping and the join override local so
nothing in `.bbot` is required.
"""
import base64
import hashlib
import re
import struct
import threading
import uuid

DEFAULT_SERVER_CHALLENGE = 0x6B8B4567
PROD_CLIENT_VERSION = 1547
CBT2_CLIENT_VERSION = 1630
FALLBACK_VERSION = CBT2_CLIENT_VERSION

# Endpoints that verify the client build (CBT2 and test servers).
VERSION_ENDPOINTS = {
    ("80.66.82.19", 7040),
    ("80.66.82.19", 7030),
    ("185.169.134.21", 5125),
    ("185.169.134.20", 5125),
}

CBT_SERVER_HOSTS = {
    "80.66.82.19": "RED",
    "185.169.134.20": "RED",
    "185.169.134.21": "RED",
}

# Fallback mirror of the engine's server_ips.txt (IP -> server code).
FALLBACK_SERVER_IPS = {
    "80.66.82.46": "RED",
    "80.66.82.51": "BRATSK",
    **CBT_SERVER_HOSTS,
}

# Same order as Bbot: Android CBT2 first, platform 2 as the fallback.
JOIN_VARIANTS = ("Android CBT (platform=1)", "Platform 2")


def is_version_endpoint(ip, port):
    """True when this endpoint checks the client build (CBT2 / test servers)."""
    try:
        endpoint = (str(ip).strip(), int(port))
    except (TypeError, ValueError):
        return False
    return endpoint in VERSION_ENDPOINTS or endpoint[1] != 5125


def load_server_ips(engine_dir=None):
    """IP -> server code from the engine's `server_ips.txt`, plus CBT2 overrides."""
    mapping = dict(FALLBACK_SERVER_IPS)
    if engine_dir is not None:
        try:
            from pathlib import Path
            path = Path(engine_dir) / "server_ips.txt"
            for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or ":" not in line:
                    continue
                host, name = line.split(":", 1)
                host, name = host.strip(), name.strip().upper()
                if host and name:
                    mapping[host] = name
        except OSError:
            pass
    mapping.update(CBT_SERVER_HOSTS)
    return mapping


def resolve_whitelist_host(ip, port, server_names=None, host_suffix="blackrussia.online"):
    """`Host:` header for the HTTP whitelist request of this endpoint."""
    target = str(ip).strip()
    names = load_server_ips() if server_names is None else dict(server_names)
    code = names.get(target)
    if code:
        return f"{code.lower()}.{host_suffix}"
    if target.startswith("80.66.") or target.startswith("185.169.134."):
        return f"red.{host_suffix}"
    if target == "127.0.0.1" or int(port) != 5125:
        return f"red.{host_suffix}"
    return target


_ANDROID_USER_AGENTS = (
    "Dalvik/2.1.0 (Linux; U; Android 15; SM-S918B Build/AP3A.240905.015.A2)",
    "Dalvik/2.1.0 (Linux; U; Android 14; Pixel 8 Build/AP2A.240905.003)",
    "Dalvik/2.1.0 (Linux; U; Android 14; SM-A546E Build/UP1A.231005.007)",
    "Dalvik/2.1.0 (Linux; U; Android 13; SM-G991B Build/TP1A.220624.014)",
)


def derive_user_agent(seed):
    """Deterministic Android Dalvik User-Agent per account (whitelist request)."""
    digest = hashlib.sha256(str(seed or "wayscase").encode("utf-8") + b":ua").digest()
    return _ANDROID_USER_AGENTS[int.from_bytes(digest[:4], "big") % len(_ANDROID_USER_AGENTS)]


def build_whitelist_request(http_host, user_agent):
    """Exact HTTP Anti-DDoS request the official client sends before RakNet."""
    return (
        "GET / HTTP/1.1\r\n"
        f"User-Agent: {user_agent}\r\n"
        f"Host: {http_host}\r\n"
        "Connection: Keep-Alive\r\n"
        "Accept-Encoding: gzip\r\n"
        "\r\n"
    ).encode("ascii", errors="ignore")


def whitelist_ping(ip, port, http_port=80, timeout=3.0, http_host=None, user_agent=None):
    """Send the whitelist request directly; returns (ok, response_prefix)."""
    import socket
    host = http_host or resolve_whitelist_host(ip, port)
    agent = user_agent or derive_user_agent(f"{ip}:{port}")
    request = build_whitelist_request(host, agent)
    try:
        with socket.create_connection((str(ip).strip(), int(http_port)), timeout=timeout) as sock:
            sock.settimeout(timeout)
            sock.sendall(request)
            response = sock.recv(256)
        return bool(response), bytes(response)[:80]
    except OSError:
        return False, b""


def build_join_header(version, platform=1, server_challenge=None, fingerprint=0):
    """Pack the exact 10-byte `RPC_CLIENT_JOIN` header (`<IBIB`)."""
    base = DEFAULT_SERVER_CHALLENGE if server_challenge is None else (int(server_challenge) & 0xFFFFFFFF)
    platform = int(platform) & 0xFF
    mask = 0xFE1 if platform == 1 else 0xFE0
    return struct.pack(
        "<IBIB",
        (base ^ mask) & 0xFFFFFFFF,
        platform,
        int(version) & 0xFFFFFFFF,
        int(fingerprint) & 0xFF,
    )


def encode_join_payload(nickname, version, variant=0, server_challenge=None):
    """Full join payload: 10-byte header, nick length and nick bytes."""
    nick = str(nickname or "").encode("ascii", errors="ignore")[:32]
    platform = 1 if int(variant) % len(JOIN_VARIANTS) == 0 else 2
    header = build_join_header(
        version, platform=platform, server_challenge=server_challenge,
        fingerprint=0,
    )
    return header + bytes([len(nick)]) + nick


def patch_join_bytes(raw, version, variant=0, server_challenge=None):
    """Keep the engine's nick tail, enforce the exact header."""
    data = bytes(raw)
    if len(data) < 10:
        return data
    nick_tail = data[10:]
    platform = 1 if int(variant) % len(JOIN_VARIANTS) == 0 else 2
    header = build_join_header(version, platform=platform,
                               server_challenge=server_challenge, fingerprint=data[9])
    return header + nick_tail


def derive_device_identity(seed):
    """Deterministic per-account Android telemetry (`screenId=38`, `t: 9`)."""
    material = str(seed or "wayscase").encode("utf-8")

    def digest(tag):
        return hashlib.sha256(material + b":" + tag).digest()

    fid_raw = bytes([0x70 | (digest(b"fid")[0] & 0x0F)]) + digest(b"fid")[1:16]
    fid = base64.urlsafe_b64encode(fid_raw).decode("ascii").rstrip("=")
    appmetrica = 10**18 + (int.from_bytes(digest(b"appmetrica")[:8], "big") % (8 * 10**18))
    return {
        "t": 9,
        "id": fid,
        "firebase_app_instance_id": digest(b"firebase").hex()[:32],
        "appmetrica_device_id": str(appmetrica),
        "adjust_id": digest(b"adjust").hex()[:32],
        "android_id": digest(b"android_id").hex()[:16],
        "ad_id": str(uuid.UUID(bytes=digest(b"ad_id")[:16], version=4)),
    }


class JoinVersion:
    """Join-variant state for one worker: platform 1 first, then platform 2."""

    def __init__(self):
        self.index = 0
        self.pinned = False

    def advance(self):
        self.index = (self.index + 1) % len(JOIN_VARIANTS)
        return self.index

    def name(self):
        return JOIN_VARIANTS[self.index % len(JOIN_VARIANTS)]


def version_for_endpoint(engine_module, ip, port, default=FALLBACK_VERSION):
    """Manual override, else the cached brvercheck value, else the fallback."""
    manual = None
    try:
        manual = engine_module.override_value()
    except Exception:
        manual = None
    if manual is not None:
        return int(manual), "вручную"
    try:
        cached = engine_module._read_cache()
        if cached:
            return int(cached), "кэш brvercheck"
    except Exception:
        pass
    return int(default), "по умолчанию"


def install_version_patch(engine_module, ip, port, version, state, note=None):
    """Patch `RPC_BUILDERS['client_join']` with the exact CBT2 header."""
    try:
        from samp.packets import RPC_BUILDERS, RPCConstants
    except Exception:
        return False
    variant = state.index if state is not None else 0

    def payload_client_join(nickname, server_challenge=None):
        shaped = encode_join_payload(nickname, version, variant, server_challenge=server_challenge)
        if note is not None:
            try:
                note(f"join CBT2 ({nickname}): {shaped.hex()}")
            except Exception:
                pass
        return shaped, len(shaped) * 8

    try:
        RPC_BUILDERS["client_join"] = (RPCConstants.CLIENT_JOIN, payload_client_join)
    except Exception:
        return False
    return True


def install_session_join(engine_module, session, ip, port, version, state, note=None):
    """Bind the join sender on one session so several bots stay isolated."""
    variant = state.index if state is not None else 0

    def send_join():
        shaped = encode_join_payload(
            session.nickname, version, variant, server_challenge=session._server_challenge,
        )
        if note is not None:
            try:
                note(f"join CBT2 ({session.nickname}): {shaped.hex()}")
            except Exception:
                pass
        try:
            from samp.packets import PacketBuilder, RPCBuilder, RPCConstants
            packet = PacketBuilder.rpc(
                RPCBuilder.create(RPCConstants.CLIENT_JOIN, shaped, len(shaped) * 8),
            )
            session._sender.send(packet, rpc_name="client_join")
        except Exception:
            try:
                packet = PacketBuilder.rpc_build("client_join", session.nickname, session._server_challenge)
                session._sender.send(packet, rpc_name="client_join")
            except Exception:
                pass

    try:
        session.send_rpc_client_join = send_join
    except Exception:
        return False
    return True


def configure_session(session, ip, port, seed, engine_dir=None, emitter=None, note=None):
    """Whitelist `Host`/User-Agent and the `screenId=99` -> `t: 9` answer."""
    try:
        session.http_pre_ping.server_names = load_server_ips(engine_dir)
        session.http_pre_ping.host_suffix = "blackrussia.online"
    except Exception:
        pass
    if emitter is None:
        return
    identity = derive_device_identity(seed)
    state = {"sent": False}

    @emitter.on("onconnect", sync=True)
    def _reset_device_telemetry(_api):
        state["sent"] = False

    @emitter.on("onReceiveJSON", key=99, sync=True)
    def _on_device_telemetry_request(api, _interface_id, _data):
        if state["sent"]:
            return
        state["sent"] = True
        try:
            sent = api.session.send_json(38, identity, packet_name="interface_device_info")
        except Exception:
            sent = False
        if note is not None:
            try:
                note("Телеметрия устройства (t:9) отправлена" if sent
                     else "Телеметрия устройства не отправлена")
            except Exception:
                pass


def looks_like_version_reject(kick_reason, error_text=""):
    """Kick 1/3/10 or an explicit version complaint means «try the next profile»."""
    if kick_reason in (1, 3, 10):
        return True
    text = str(error_text or "").casefold()
    return any(word in text for word in ("верси", "version", "build", "сборк"))
