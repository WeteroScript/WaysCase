"""Parse an in-game chat line into (author, body) for «Повтор текста».

The server renders chat as «Nick: text» with optional color codes, rank tags
before the nick and a numeric player id after it. Everything is tolerated as
long as the AUTHOR is unambiguous; the body is returned verbatim.
"""
import re

COLOR_RE = re.compile(r"\{[0-9A-Fa-f]{6,8}\}")
TAG_RE = re.compile(r"^\s*(?:\[[^\[\]]{1,24}\]\s*)+")
ID_SUFFIX_RE = re.compile(r"\s*[\(\[]\d{1,6}[\)\]]\s*$")
SPOKEN_RE = re.compile(r"\s+(?:говорит|пишет|shouts|кричит)\s*$", re.IGNORECASE)
LINE_RE = re.compile(r"^([^:]{1,48}?)\s*:\s*(.+)$")


def parse_chat_line(message):
    """(author, body) with decorations stripped, or None when unparsable."""
    text = COLOR_RE.sub(" ", str(message or "")).replace("\n", " ")
    text = " ".join(text.split())
    match = LINE_RE.match(text)
    if not match:
        return None
    author = TAG_RE.sub("", match.group(1)).strip()
    author = ID_SUFFIX_RE.sub("", author)
    author = SPOKEN_RE.sub("", author).strip()
    body = match.group(2).strip()
    if not author or not body:
        return None
    return author, body


def is_repeatable(body, limit=240):
    """Chat commands and oversized lines are not repeated."""
    text = str(body or "").strip()
    if not text or text.startswith("/"):
        return False
    return len(text.encode("utf-8")) <= limit
