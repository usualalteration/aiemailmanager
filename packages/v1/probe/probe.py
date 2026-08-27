def main(args, ctx=None):
    try:
        import redis
        return {"ok": True, "redis": getattr(redis, "__version__", "unknown")}
    except Exception as e:
        return {"ok": False, "error": str(e)}