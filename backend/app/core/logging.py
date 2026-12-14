"""Structured JSON logging with request correlation.

The formatter emits only timestamp, level, logger name, message and the current
request id. Request bodies, passwords, tokens and uploaded material must never
be added to a log record; call sites keep logging bounded categories instead of
raw exception text.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime

from app.core.request_context import request_id_context

_HANDLER_MARKER = "_careerproof_json_handler"


class RequestIdFilter(logging.Filter):
    """Inject the correlation id of the request currently being served."""

    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = request_id_context.get() or "-"
        return True


class JsonFormatter(logging.Formatter):
    """One JSON object per line with a fixed, non-sensitive field set."""

    def format(self, record: logging.LogRecord) -> str:
        return json.dumps(
            {
                "ts": datetime.fromtimestamp(record.created, tz=UTC).isoformat(
                    timespec="milliseconds"
                ),
                "level": record.levelname,
                "logger": record.name,
                "msg": record.getMessage(),
                "request_id": getattr(record, "request_id", "-"),
            },
            ensure_ascii=False,
        )


def configure_logging(level: int = logging.INFO) -> None:
    """Install the JSON handler once per process; repeated calls are no-ops."""
    root = logging.getLogger()
    if any(getattr(handler, _HANDLER_MARKER, False) for handler in root.handlers):
        return
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    handler.addFilter(RequestIdFilter())
    setattr(handler, _HANDLER_MARKER, True)
    root.addHandler(handler)
    if root.level == logging.NOTSET or root.level > level:
        root.setLevel(level)
