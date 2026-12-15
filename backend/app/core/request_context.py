import re
from contextvars import ContextVar
from uuid import uuid4

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request

request_id_context: ContextVar[str] = ContextVar("request_id", default="")

# Client-supplied correlation ids reach log lines and response headers, so only
# a short opaque token is accepted. Anything else (or a missing header) gets a
# fresh server-side id instead of being echoed back verbatim.
_REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def clean_request_id(raw: str | None) -> str:
    """Return a safe correlation id: the caller's token only if it is opaque."""
    if raw is not None and _REQUEST_ID_PATTERN.match(raw):
        return raw
    return str(uuid4())


def get_request_id() -> str:
    return request_id_context.get() or str(uuid4())


class RequestIdMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        request_id = clean_request_id(request.headers.get("X-Request-ID"))
        token = request_id_context.set(request_id)
        request.state.request_id = request_id
        try:
            response = await call_next(request)
            response.headers["X-Request-ID"] = request_id
            return response
        finally:
            request_id_context.reset(token)
