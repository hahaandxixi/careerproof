"""Write or check a deterministic OpenAPI 3.1 snapshot without starting the app."""

import argparse
import hashlib
import sys
from itertools import zip_longest
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUTPUT = BACKEND_ROOT.parent / "contracts" / "openapi-3.1.json"


def _build_contract() -> bytes:
    root = str(BACKEND_ROOT)
    if root not in sys.path:
        sys.path.insert(0, root)

    from scripts.export_openapi import build_schema, render_schema

    schema = build_schema()
    if not schema["openapi"].startswith("3.1."):
        raise ValueError(f"Expected OpenAPI 3.1, got {schema['openapi']}")
    return render_schema(schema, indent=2).encode("utf-8")


def _report_drift(snapshot: bytes, generated: bytes) -> None:
    pairs = zip_longest(snapshot.splitlines(keepends=True), generated.splitlines(keepends=True))
    for number, (before, after) in enumerate(pairs, start=1):
        if before != after:
            print(f"OpenAPI contract drift at line {number}", file=sys.stderr)
            print(f"  snapshot:  {before!r}", file=sys.stderr)
            print(f"  generated: {after!r}", file=sys.stderr)
            return


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-o", "--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--check", action="store_true", help="Check the snapshot without writing.")
    args = parser.parse_args(argv)

    generated = _build_contract()
    destination = args.output
    if args.check:
        try:
            snapshot = destination.read_bytes()
        except FileNotFoundError:
            print(f"OpenAPI contract drift: missing snapshot {destination}", file=sys.stderr)
            return 1
    else:
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(generated)
        snapshot = generated

    print(f"SHA-256 {hashlib.sha256(snapshot).hexdigest()}  {destination}")
    if snapshot != generated:
        _report_drift(snapshot, generated)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
