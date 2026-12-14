import hmac
import ipaddress
import os

from fastapi import HTTPException, Request
from starlette.responses import JSONResponse

MAX_AUDIO_BYTES = 5 * 1024 * 1024  # 5 MB upload ceiling
MAX_JSON_BODY = 256 * 1024
MAX_UPLOAD_BODY = MAX_AUDIO_BYTES + 64 * 1024  # audio plus multipart overhead
UPLOAD_PATH = "/api/voice/transcribe"
TOO_LARGE = "The request is too large."


class BodySizeLimitMiddleware:
    """Stops reading oversized bodies before they are buffered, with or without Content-Length."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        limit = MAX_UPLOAD_BODY if scope["path"] == UPLOAD_PATH else MAX_JSON_BODY
        declared = dict(scope["headers"]).get(b"content-length", b"")
        if declared.isdigit() and int(declared[:20]) > limit:
            return await JSONResponse({"detail": TOO_LARGE}, status_code=413)(scope, receive, send)

        received = 0

        async def limited_receive():
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    raise HTTPException(413, TOO_LARGE)
            return message

        await self.app(scope, limited_receive, send)


def client_key(request: Request) -> str:
    """Rate-limit identity.

    X-Forwarded-For is caller-controlled, so it is never used. The frontend proxy may name the
    visitor, but only when it proves itself with PROXY_SHARED_SECRET.
    """
    address = request.client.host if request.client else "unknown"
    secret = os.getenv("PROXY_SHARED_SECRET", "").strip()
    offered = request.headers.get("x-proxy-secret", "")
    if secret and hmac.compare_digest(offered.encode(), secret.encode()):
        address = request.headers.get("x-client-ip", "").strip() or address
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return address[:64]
    if parsed.version == 6:
        # One subscriber usually controls a whole /64.
        return str(ipaddress.ip_network((parsed, 64), strict=False))
    return str(parsed)
