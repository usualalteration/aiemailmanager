"""IMAP mailbox session check.

Validates the opaque session token supplied as a Bearer header (or `token`
body/query field) against the Redis record created by `v1/mail-login`. Used
by the frontend during auth bootstrap to confirm a persisted token is still
valid before rendering the protected area. Returns the mailbox username on
success and fails closed (logged_in: false) when the session is absent or
expired.
"""

import json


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


def _session_key(ctx, token):
    prefix = getattr(ctx, "REDIS_PREFIX", "") or ""
    if prefix and not prefix.endswith(":"):
        prefix += ":"
    return "%ssession:%s" % (prefix, token)


def main(args, ctx=None):
    token = _extract_token(args)
    if not token or not hasattr(ctx, "REDIS"):
        return {"ok": False, "logged_in": False, "error": "Sessione non valida."}

    key = _session_key(ctx, token)
    try:
        raw = ctx.REDIS.get(key)
    except Exception:
        return {"ok": False, "logged_in": False, "error": "Sessione non valida."}

    if not raw:
        return {
            "ok": False,
            "logged_in": False,
            "error": "Sessione scaduta. Effettua di nuovo il login.",
        }

    try:
        rec = json.loads(raw)
    except Exception:
        return {"ok": False, "logged_in": False, "error": "Sessione non valida."}

    # Refresh the TTL on validation.
    try:
        ctx.REDIS.expire(key, 3600)
    except Exception:
        pass

    return {"ok": True, "logged_in": True, "username": rec.get("username", "")}