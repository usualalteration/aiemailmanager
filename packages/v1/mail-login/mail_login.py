"""IMAP mailbox login.

The user enters their mailbox credentials (host, username, password) on the
app's login screen. This action validates them by connecting to the IMAP
server, and on success stores the credentials in Redis under a
cryptographically random opaque token with a bounded TTL. Only the opaque
token is returned to the browser; the password is never persisted client-side.

Each action is independently deployable, so helpers are inlined here rather
than shared across packages.
"""

import json
import secrets
import imaplib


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


def _session_key(ctx, token):
    prefix = getattr(ctx, "REDIS_PREFIX", "") or ""
    if prefix and not prefix.endswith(":"):
        prefix += ":"
    return "%ssession:%s" % (prefix, token)


def _parse_host(host):
    host = (host or "imap.gmail.com").strip()
    port = 993
    if ":" in host:
        h, _, p = host.partition(":")
        host = h
        if p.isdigit():
            port = int(p)
    return host, port


def main(args, ctx=None):
    data = _request_data(args)
    host = (data.get("host") or "imap.gmail.com").strip()
    username = (data.get("username") or data.get("email") or "").strip()
    password = data.get("password") or ""

    if not username or not password:
        return {"ok": False, "error": "Inserisci username e password della casella email."}

    if not hasattr(ctx, "REDIS"):
        return {"ok": False, "error": "Redis non configurato."}

    # Validate credentials by actually logging into the IMAP server.
    h, port = _parse_host(host)
    try:
        mail = imaplib.IMAP4_SSL(h, port)
        mail.login(username, password)
        try:
            mail.logout()
        except Exception:
            pass
    except Exception as e:
        return {"ok": False, "error": "Login IMAP fallito: %s" % e}

    # Issue an opaque token and store the mailbox credentials server-side.
    token = secrets.token_urlsafe(24)
    record = json.dumps({"host": h, "port": port, "username": username, "password": password})
    key = _session_key(ctx, token)
    try:
        ctx.REDIS.setex(key, 3600, record)  # 1 hour TTL
    except Exception as e:
        return {"ok": False, "error": "Impossibile creare la sessione: %s" % e}

    return {"ok": True, "token": token, "username": username}