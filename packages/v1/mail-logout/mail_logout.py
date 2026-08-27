"""IMAP mailbox logout.

Deletes the Redis session record for the supplied opaque token. The browser
drops its copy of the token afterwards.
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
    if not token:
        return {"ok": False, "error": "Token mancante."}
    if hasattr(ctx, "REDIS"):
        try:
            ctx.REDIS.delete(_session_key(ctx, token))
        except Exception:
            pass
    return {"ok": True}