"""Export the backend OpenAPI document without a database or a listening socket.

The schema is produced straight from ``create_app().openapi()``: no lifespan
runs, no engine connects, no port is bound. Keys are sorted and the document is
indented deterministically, so an exported file can be committed and diffed in
CI to catch front/back-end contract drift.

Usage:
    python scripts/export_openapi.py                     # write JSON to stdout
    python scripts/export_openapi.py --output openapi.json
    python scripts/export_openapi.py -o docs/openapi.json --indent 2
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parent.parent


def _ensure_import_root() -> None:
    """Allow ``python scripts/export_openapi.py`` from any working directory."""
    root = str(BACKEND_ROOT)
    if root not in sys.path:
        sys.path.insert(0, root)


def build_schema() -> dict:
    """Build the OpenAPI 3.x document offline from the app factory."""
    _ensure_import_root()
    from app.main import create_app

    return create_app().openapi()


def render_schema(schema: dict, *, indent: int = 2) -> str:
    """Deterministic JSON text: sorted keys, no ASCII escaping, trailing newline."""
    return json.dumps(schema, ensure_ascii=False, sort_keys=True, indent=indent) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Export the CareerProof backend OpenAPI schema offline."
    )
    parser.add_argument(
        "-o",
        "--output",
        help="Write the schema to this path instead of stdout ('-' also means stdout).",
    )
    parser.add_argument(
        "--indent",
        type=int,
        default=2,
        help="JSON indentation width; 0 emits a single sorted line (default: 2).",
    )
    args = parser.parse_args(argv)

    text = render_schema(build_schema(), indent=max(args.indent, 0))
    if not args.output or args.output == "-":
        sys.stdout.write(text)
        return 0

    destination = Path(args.output)
    if destination.parent and not destination.parent.exists():
        destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(text, encoding="utf-8", newline="\n")
    print(f"OpenAPI schema written to {destination}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BrokenPipeError:
        # A consumer that stops reading (``| head``) is not an export failure;
        # point stdout at devnull so interpreter shutdown stays quiet.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        raise SystemExit(0) from None
