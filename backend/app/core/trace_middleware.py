"""Propagate W3C trace IDs and measure time to HTTP response headers."""

import re
from secrets import token_hex
from time import perf_counter

from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

_TRACEPARENT_PREFIX = re.compile(
    r"([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?=-|\Z)"
)


def _nonzero_id(size: int) -> str:
    value = token_hex(size)
    while value == "0" * (2 * size):
        value = token_hex(size)
    return value


def _child_traceparent(incoming: str) -> str:
    match = _TRACEPARENT_PREFIX.match(incoming)
    if match:
        version, trace_id, parent_id, flags = match.groups()
        if (
            version != "ff"
            and (version != "00" or match.end() == len(incoming))
            and trace_id != "0" * 32
            and parent_id != "0" * 16
        ):
            span_id = _nonzero_id(8)
            while span_id == parent_id:
                span_id = _nonzero_id(8)
            return f"00-{trace_id}-{span_id}-{int(flags, 16) & 0x01:02x}"
    return f"00-{_nonzero_id(16)}-{_nonzero_id(8)}-00"


class TraceAndTimingMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        start = perf_counter()
        # ASGI allows original-case header names. Starlette expects lowercase raw keys.
        headers = [(name.lower(), value) for name, value in scope["headers"]]
        scope = {**scope, "headers": headers}
        values = Headers(raw=headers).getlist("traceparent")
        incoming = values[0] if len(values) == 1 and "," not in values[0] else ""
        traceparent = _child_traceparent(incoming)
        scope.setdefault("state", {})["traceparent"] = traceparent

        async def send_with_trace(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["traceparent"] = traceparent
                headers.append("Server-Timing", f"app;dur={(perf_counter() - start) * 1000:.2f}")
            await send(message)

        await self.app(scope, receive, send_with_trace)


def apply_logout_clear_site_data(response: Response) -> Response:
    response.headers["Clear-Site-Data"] = '"cache", "cookies", "storage"'
    response.headers["Cache-Control"] = "no-store"
    return response
