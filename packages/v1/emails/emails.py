"""Read-only IMAP email access for the AI Email Manager.

Mailbox credentials are NOT stored in the app environment. The user logs in
on the app's login screen; the `v1/mail-login` action validates them against
the IMAP server and stores them in Redis under an opaque session token. This
action reads that token (Authorization: Bearer ...) or a `token` body/query
field, loads the credentials from Redis, and connects to IMAP read-only.

Uses only the Python standard library (imaplib + email) plus the generated
Redis client (ctx.REDIS). No external IMAP dependency is required, so this
action stays independently deployable.

All mailbox access is read-only: every fetch uses BODY.PEEK so messages are
never marked as seen and the mailbox is never modified.
"""

import os
import json
import imaplib
import email.utils
from email import policy
from email.header import decode_header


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


def _request_method(args):
    return (args.get("__ow_method") or args.get("method") or "GET").upper()


def _extract_token(args):
    headers = args.get("__ow_headers") or {}
    auth = ""
    if isinstance(headers, dict):
        auth = headers.get("authorization") or headers.get("Authorization") or ""
    if isinstance(auth, str) and auth.lower().startswith("bearer "):
        return auth[7:].strip()
    body = args.get("body")
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except Exception:
            body = {}
    if isinstance(body, dict) and body.get("token"):
        return str(body["token"])
    if args.get("token"):
        return str(args["token"])
    return ""


def _route_id(args, data, resource_name):
    for key in ("id", "uid", "%s_id" % resource_name):
        value = data.get(key)
        if value not in (None, ""):
            return str(value)
    raw_path = str(args.get("__ow_path") or args.get("path") or "").strip("/")
    if not raw_path:
        return ""
    parts = [p for p in raw_path.split("/") if p]
    if not parts:
        return ""
    if resource_name in parts:
        index = parts.index(resource_name)
        if index + 1 < len(parts):
            return parts[index + 1]
    return parts[-1]


# ---------- session ----------

def _session_key(ctx, token):
    prefix = getattr(ctx, "REDIS_PREFIX", "") or ""
    if prefix and not prefix.endswith(":"):
        prefix += ":"
    return "%ssession:%s" % (prefix, token)


def _load_session(ctx, token):
    if not token or not hasattr(ctx, "REDIS"):
        return None
    key = _session_key(ctx, token)
    try:
        raw = ctx.REDIS.get(key)
    except Exception:
        return None
    if not raw:
        return None
    try:
        rec = json.loads(raw)
    except Exception:
        return None
    # Refresh the TTL on each use so an active session stays alive.
    try:
        ctx.REDIS.expire(key, 3600)
    except Exception:
        pass
    return rec


_NOT_LOGGED_IN = {
    "ok": False,
    "logged_in": False,
    "error": "Sessione non valida o scaduta. Effettua di nuovo il login.",
}


# ---------- email parsing ----------

def _decode_hdr(value):
    if not value:
        return ""
    out = []
    for text, enc in decode_header(value):
        if isinstance(text, bytes):
            try:
                out.append(text.decode(enc or "utf-8", errors="replace"))
            except Exception:
                out.append(text.decode("utf-8", errors="replace"))
        else:
            out.append(text)
    return "".join(out)


def _text_and_html(msg):
    text = ""
    html = ""
    if msg.is_multipart():
        for part in msg.walk():
            ctype = part.get_content_type()
            disp = part.get_content_disposition()
            if disp == "attachment":
                continue
            try:
                payload = part.get_content()
            except Exception:
                payload = None
            if ctype == "text/plain" and not text and isinstance(payload, str):
                text = payload
            elif ctype == "text/html" and not html and isinstance(payload, str):
                html = payload
    else:
        ctype = msg.get_content_type()
        try:
            payload = msg.get_content()
        except Exception:
            payload = None
        if isinstance(payload, str):
            if ctype == "text/plain":
                text = payload
            elif ctype == "text/html":
                html = payload
    if not text and html:
        import re

        txt = re.sub(r"(?is)<(script|style).*?>.*?</\1>", "", html)
        txt = re.sub(r"(?s)<[^>]+>", " ", txt)
        txt = re.sub(r"\s+", " ", txt).strip()
        text = txt
    return text, html


def _summary(uid, msg, snippet_len=200):
    text, _html = _text_and_html(msg)
    snippet = " ".join(text.split())
    if len(snippet) > snippet_len:
        snippet = snippet[:snippet_len].rstrip() + "…"
    flags = msg.get("FLAGS", []) or []
    return {
        "uid": str(uid),
        "from": _decode_hdr(msg.get("From")),
        "subject": _decode_hdr(msg.get("Subject")),
        "date": msg.get("Date") or "",
        "seen": "\\Seen" in flags,
        "snippet": snippet,
    }


def _extract_uid(meta):
    if isinstance(meta, bytes):
        meta = meta.decode("utf-8", errors="replace")
    import re

    m = re.search(r"UID\s+(\d+)", meta)
    return m.group(1) if m else ""


# ---------- IMAP operations ----------

def _connect(rec):
    host = (rec.get("host") or "").strip()
    port = int(rec.get("port") or 993)
    user = rec.get("username", "")
    pwd = rec.get("password", "")
    try:
        mail = imaplib.IMAP4_SSL(host, port)
        mail.login(user, pwd)
        return mail, None
    except Exception as e:
        return None, {"ok": False, "error": "Connessione IMAP fallita: %s" % e}


def _select_folder(mail, folder):
    folder = folder or "INBOX"
    try:
        status, _ = mail.select(folder)
        if status != "OK":
            return False, "Cartella non trovata: %s" % folder
        return True, None
    except Exception as e:
        return False, "Selezione cartella fallita: %s" % e


def list_inbox(ctx, data):
    rec = _load_session(ctx, data.get("token") or "")
    if not rec:
        return _NOT_LOGGED_IN

    mail, err = _connect(rec)
    if err:
        return err
    try:
        ok, ferr = _select_folder(mail, data.get("folder") or "INBOX")
        if not ok:
            return {"ok": False, "error": ferr}

        status, uids = mail.uid("search", None, "ALL")
        if status != "OK":
            return {"ok": False, "error": "Ricerca IMAP fallita"}
        uid_list = (uids[0] or b"").split() if uids and uids[0] else []
        uid_list = list(uid_list)
        limit = int(data.get("limit") or 20)
        recent = uid_list[-limit:]

        emails = []
        if recent:
            uid_csv = ",".join(
                u.decode() if isinstance(u, bytes) else str(u) for u in recent
            )
            status, data_pairs = mail.uid("fetch", uid_csv, "(BODY.PEEK[] FLAGS)")
            if status == "OK" and data_pairs:
                i = 0
                while i < len(data_pairs):
                    item = data_pairs[i]
                    if isinstance(item, tuple):
                        meta = item[0] or b""
                        body_bytes = item[1] or b""
                        uid = _extract_uid(meta)
                        msg = email.message_from_bytes(body_bytes, policy=policy.default)
                        emails.append(_summary(uid, msg))
                        i += 1
                    else:
                        i += 1
        emails.reverse()
        return {"ok": True, "emails": emails, "count": len(emails)}
    except Exception as e:
        return {"ok": False, "error": "Lettura inbox fallita: %s" % e}
    finally:
        try:
            mail.logout()
        except Exception:
            pass


def read_email(ctx, data, uid):
    if not uid:
        return {"ok": False, "error": "Uid email mancante"}

    rec = _load_session(ctx, data.get("token") or "")
    if not rec:
        return _NOT_LOGGED_IN

    mail, err = _connect(rec)
    if err:
        return err
    try:
        ok, ferr = _select_folder(mail, data.get("folder") or "INBOX")
        if not ok:
            return {"ok": False, "error": ferr}

        status, data_pairs = mail.uid("fetch", uid, "(BODY.PEEK[])")
        if status != "OK" or not data_pairs:
            return {"ok": False, "error": "Email non trovata"}

        body_bytes = None
        for item in data_pairs:
            if isinstance(item, tuple) and item[1]:
                body_bytes = item[1]
                break
        if not body_bytes:
            return {"ok": False, "error": "Email non trovata"}

        msg = email.message_from_bytes(body_bytes, policy=policy.default)
        text, html = _text_and_html(msg)
        return {
            "ok": True,
            "email": {
                "uid": str(uid),
                "from": _decode_hdr(msg.get("From")),
                "to": _decode_hdr(msg.get("To")),
                "subject": _decode_hdr(msg.get("Subject")),
                "date": msg.get("Date") or "",
                "text": text,
                "html": html,
            },
        }
    except Exception as e:
        return {"ok": False, "error": "Lettura email fallita: %s" % e}
    finally:
        try:
            mail.logout()
        except Exception:
            pass


def main(args, ctx=None):
    data = _request_data(args)
    method = _request_method(args)
    # Token can also come from the Authorization header; inject it into data.
    token = _extract_token(args)
    if token and not data.get("token"):
        data["token"] = token

    uid = _route_id(args, data, "emails") or str(data.get("uid") or "")

    if method in ("GET", "HEAD", "POST"):
        if uid:
            return read_email(ctx, data, uid)
        return list_inbox(ctx, data)

    return {"ok": False, "error": "Metodo non supportato: %s" % method}