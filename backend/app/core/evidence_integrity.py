"""Content digests, source-text checks and verification for audit hash chains."""

import hashlib
import json
import math
import re
from collections.abc import Sequence
from copy import deepcopy
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Literal

try:
    import blake3
except ModuleNotFoundError as exc:
    if exc.name != "blake3":
        raise
    blake3 = None


GENESIS_HASH = "0" * 64
_SOURCE_LINE_BREAKS = re.compile(r"\r\n|[\r\n\u2028\u2029]")
_MAX_SAFE_INTEGER = 2**53 - 1
_BIDI_AND_INVISIBLE = frozenset(
    "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200e\u200f\u061c\u200b"
)


@dataclass(frozen=True, slots=True)
class EvidenceDigests:
    sha256_fips: str
    blake3_hex: str
    hash_algorithm: Literal["blake3", "blake2b-256-fallback"]
    digest_hex: str = field(init=False)

    def __post_init__(self) -> None:
        # Preserve the legacy constructor and serialized field alongside the algorithm-neutral name.
        object.__setattr__(self, "digest_hex", self.blake3_hex)


@dataclass(frozen=True, slots=True)
class BidiViolation:
    line: int
    column: int
    codepoint: str


@dataclass(frozen=True, slots=True)
class BidiCheckResult:
    clean: bool
    violations: tuple[BidiViolation, ...]


class _PayloadSnapshot:
    def __get__(self, event, owner=None) -> dict:
        if event is None:
            # A descriptor-backed dataclass field with no constructor default.
            raise AttributeError("payload")
        return deepcopy(event._payload)

    def __set__(self, event, payload: dict) -> None:
        object.__setattr__(event, "_payload", deepcopy(payload))


@dataclass(frozen=True)
class AuditChainEvent:
    """Take a private copy of the caller's payload at construction and return copies on read."""

    prev_hash: str
    payload: dict = _PayloadSnapshot()
    event_hash: str


@dataclass(frozen=True, slots=True)
class ChainVerificationResult:
    valid: bool
    failing_index: int | None = None


def compute_evidence_digests(data: bytes) -> EvidenceDigests:
    sha256 = hashlib.sha256(data).hexdigest()
    if blake3 is None:
        return EvidenceDigests(
            sha256, hashlib.blake2b(data, digest_size=32).hexdigest(), "blake2b-256-fallback"
        )
    return EvidenceDigests(sha256, blake3.blake3(data).hexdigest(), "blake3")


def verify_bidi_clean(text: str) -> BidiCheckResult:
    """Locate each control using one-based lines and Unicode code point columns."""
    violations = tuple(
        BidiViolation(line_number, column, f"U+{ord(char):04X}")
        for line_number, line in enumerate(_SOURCE_LINE_BREAKS.split(text), start=1)
        for column, char in enumerate(line, start=1)
        if char in _BIDI_AND_INVISIBLE
    )
    return BidiCheckResult(not violations, violations)


def _validate_json_value(value: object) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise TypeError("Audit payload object keys must be strings")
            _validate_json_value(item)
    elif isinstance(value, list):
        for item in value:
            _validate_json_value(item)
    elif value is None or isinstance(value, str | bool):
        return
    elif isinstance(value, int):
        if abs(value) > _MAX_SAFE_INTEGER:
            raise ValueError("Audit payload integers must be JavaScript-safe")
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("Audit payload numbers must be finite")
        if value.is_integer() and abs(value) > _MAX_SAFE_INTEGER:
            raise ValueError("Audit payload integers must be JavaScript-safe")
    else:
        raise TypeError("Audit payload values must be JSON types")


def _canonical_json(value: object) -> str:
    if isinstance(value, dict):
        # Sort by UTF-16 code units, as JavaScript does for strings.
        keys = sorted(value, key=lambda key: key.encode("utf-16-be"))
        return (
            "{"
            + ",".join(f"{_canonical_json(key)}:{_canonical_json(value[key])}" for key in keys)
            + "}"
        )
    if isinstance(value, list):
        return "[" + ",".join(map(_canonical_json, value)) + "]"
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        # Python and JavaScript use different thresholds for exponential notation.
        decimal = Decimal(repr(value))
        if abs(value) >= 1e-6:
            return format(decimal, "f")
        return format(decimal, "e")
    return json.dumps(value, ensure_ascii=False)


def compute_chain_event_hash(prev_hash: str, payload: dict) -> str:
    if not isinstance(payload, dict):
        raise TypeError("Audit event payload must be a JSON object")
    _validate_json_value(payload)
    canonical = _canonical_json(payload)
    return hashlib.sha256(f"{prev_hash}:{canonical}".encode()).hexdigest()


def verify_hash_chain(
    events: Sequence[AuditChainEvent],
    expected_count: int | None = None,
    expected_terminal_hash: str | None = None,
) -> ChainVerificationResult:
    """Verify links from genesis and optionally check a trusted count or terminal hash.

    Count mismatches identify the first missing or extra event. A mismatched terminal
    hash is reported at the end of the chain.
    """
    prev_hash = GENESIS_HASH
    verified_count = 0
    for event in events:
        if expected_count is not None and verified_count >= expected_count:
            return ChainVerificationResult(False, verified_count)
        if event.prev_hash != prev_hash:
            return ChainVerificationResult(False, verified_count)
        try:
            expected_hash = compute_chain_event_hash(prev_hash, event.payload)
        except (TypeError, ValueError, RecursionError):
            return ChainVerificationResult(False, verified_count)
        if event.event_hash != expected_hash:
            return ChainVerificationResult(False, verified_count)
        prev_hash = expected_hash
        verified_count += 1
    if expected_count is not None and verified_count != expected_count:
        return ChainVerificationResult(False, verified_count)
    if expected_terminal_hash is not None and prev_hash != expected_terminal_hash:
        return ChainVerificationResult(False, verified_count)
    return ChainVerificationResult(True)
