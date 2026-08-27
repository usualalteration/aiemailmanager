"""Read a single email from an IMAP mailbox (read-only) with a clean body.

Adapted from the reference implementation. The IMAP connection strategy is
preserved (imaplib.IMAP4_SSL, login, select INBOX with readonly=True, reversed
SEARCH ALL so newest is number 1). The full message is fetched with
BODY.PEEK[] (read-only; never marks messages as seen) and parsed into a clean,
readable plain-text body, preferring text/plain and converting HTML-only
emails to text using only the Python standard library.

Handles encoded subjects/senders, UTF-8/ISO-8859-1/other charsets, multipart,
multipart/alternative, text/plain, text/html, quoted-printable, base64,
forwarded and quoted-reply messages, and HTML-only emails.

The only adaptation to the OpenServerless action model is the credential
source: host/username/password are read from the action args (request
body/params) with an os.getenv fallback. The message is selected by `number`
(1-based, newest-first) or by `id`. No requirements.txt, no virtualenv.
"""

import os
import re
import json
import imaplib
from email import message_from_bytes
from email.header import decode_header, make_header
from email.utils import parseaddr
from html.parser import HTMLParser
from html import unescape

IMAP_HOST_DEFAULT = "imap.gmail.com"


# ---------- request helpers ----------

def _request_data(args):
    data = dict(args) if isinstance(args, dict) else {}
    body = data.get("body")
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except Exception:
            body = {}
    merged = dict(body) if isinstance(body, dict) else {}
    ignored = {"body", "__ow_method", "__ow_headers", "__ow_path", "__ow_body"}
    merged.update({k: v for k, v in data.items() if k not in ignored})
    return merged


def _creds(data):
    host = (data.get("host") or os.getenv("IMAP_HOST") or IMAP_HOST_DEFAULT).strip()
    username = (data.get("username") or data.get("email") or os.getenv("IMAP_USERNAME", "")).strip()
    password = data.get("password")
    if password is None:
        password = os.getenv("IMAP_PASSWORD", "")
    return host, username, password


def _to_str(value):
    if value is None:
        return ""
    if isinstance(value, bytes):
        try:
            return value.decode("utf-8", errors="replace")
        except Exception:
            return ""
    return str(value)


# ---------- header decoding ----------

def _decode_hdr(raw):
    if not raw:
        return ""
    try:
        return str(make_header(decode_header(raw)))
    except Exception:
        try:
            return str(raw)
        except Exception:
            return ""


def _sender(from_raw):
    name, email = parseaddr(from_raw or "")
    return name or "", email or ""


# ---------- HTML -> plain text (stdlib only) ----------

class _TextExtractor(HTMLParser):
    BLOCK_TAGS = {
        "p", "div", "section", "article", "br", "tr", "li", "ul", "ol",
        "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr", "table",
        "thead", "tbody", "tfoot", "td", "th", "header", "footer", "main",
        "aside", "dl", "dd", "dt", "figure", "figcaption",
    }
    SKIP_TAGS = {"script", "style", "head", "title", "meta", "link", "noscript", "template"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self._out = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP_TAGS:
            self._skip += 1
            return
        if tag == "br" or tag in self.BLOCK_TAGS:
            self._out.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP_TAGS:
            if self._skip:
                self._skip -= 1
            return
        if tag in self.BLOCK_TAGS:
            self._out.append("\n")

    def handle_data(self, data):
        if self._skip == 0:
            self._out.append(data)

    def get_text(self):
        return unescape("".join(self._out))


def _html_to_text(html_str):
    if not html_str:
        return ""
    try:
        p = _TextExtractor()
        p.feed(html_str)
        p.close()
        return p.get_text()
    except Exception:
        return unescape(re.sub(r"<[^>]+>", " ", html_str))


# ---------- body extraction ----------

def _part_text(part):
    try:
        payload = part.get_payload(decode=True)
    except Exception:
        payload = None
    if not payload:
        return ""
    charset = part.get_content_charset() or "utf-8"
    try:
        return payload.decode(charset, errors="replace")
    except (LookupError, UnicodeDecodeError):
        try:
            return payload.decode("utf-8", errors="replace")
        except Exception:
            return payload.decode("latin-1", errors="replace")


def _extract_bodies(message):
    text_plain = ""
    text_html = ""
    for part in message.walk():
        if part.is_multipart():
            continue
        if part.get_content_disposition() == "attachment":
            continue
        ctype = part.get_content_type()
        if ctype == "text/plain" and not text_plain:
            text_plain = _part_text(part)
        elif ctype == "text/html" and not text_html:
            text_html = _part_text(part)
    return text_plain, text_html


def _best_text(text_plain, text_html):
    if text_plain and text_plain.strip():
        return text_plain
    if text_html:
        return _html_to_text(text_html)
    return ""


def _normalize_full(text):
    """Collapse excessive blank lines and trailing spaces; keep content."""
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.splitlines()]
    out = []
    blank = 0
    for ln in lines:
        if not ln:
            blank += 1
            if blank <= 1:
                out.append("")
        else:
            blank = 0
            out.append(ln)
    return "\n".join(out).strip()


def _message_from_fetch(fetched):
    for item in fetched:
        if isinstance(item, tuple) and item[1]:
            try:
                return message_from_bytes(item[1])
            except Exception:
                return None
    return None


# ---------- IMAP ----------

def get_ids(mail):
    _, ids = mail.search(None, "ALL")
    return list(reversed(ids[0].split()))


def _resolve_number(data, ids):
    raw_number = data.get("number")
    if raw_number not in (None, ""):
        try:
            return int(raw_number)
        except (TypeError, ValueError):
            pass
    raw_id = data.get("id")
    if raw_id not in (None, ""):
        target = _to_str(raw_id)
        for index, message_id in enumerate(ids, 1):
            if _to_str(message_id) == target:
                return index
    return 0


def main(args, ctx=None):
    data = _request_data(args)
    host, username, password = _creds(data)
    if not username or not password:
        return {
            "ok": False,
            "error": "Credenziali IMAP mancanti: fornire username e password.",
        }

    try:
        with imaplib.IMAP4_SSL(host) as mail:
            mail.login(username, password)
            mail.select("INBOX", readonly=True)
            ids = get_ids(mail)

            number = _resolve_number(data, ids)
            if number < 1 or number > len(ids):
                return {"ok": False, "error": "Numero email inesistente."}

            message_id = ids[number - 1]
            _, fetched = mail.fetch(message_id, "(BODY.PEEK[])")
            message = _message_from_fetch(fetched)
            if message is None:
                return {"ok": False, "error": "Email non trovata."}

            text_plain, text_html = _extract_bodies(message)
            body = _normalize_full(_best_text(text_plain, text_html))

            subject = _decode_hdr(message.get("Subject", "")) or "(no subject)"
            from_raw = _decode_hdr(message.get("From", ""))
            name, emailaddr = _sender(from_raw)

            return {
                "ok": True,
                "id": _to_str(message_id),
                "number": number,
                "subject": subject,
                "from": from_raw,
                "senderName": name,
                "senderEmail": emailaddr,
                "to": _decode_hdr(message.get("To", "")),
                "date": _to_str(message.get("Date", "")),
                "body": body,
                "hasHtml": bool(text_html),
            }
    except Exception as e:
        return {"ok": False, "error": "Errore IMAP: %s" % e}