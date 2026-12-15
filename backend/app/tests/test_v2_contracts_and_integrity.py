"""Verify the v2 integrity and HTTP contracts without a running database."""

import asyncio
import hashlib
import json
import re
from base64 import b64encode, urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, replace
from datetime import UTC, datetime
from html.parser import HTMLParser
from random import Random
from threading import Barrier
from types import SimpleNamespace
from urllib.parse import parse_qs, quote_plus, urljoin, urlsplit
from uuid import UUID

import jwt
import pytest
from fastapi import Request, Response
from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
from pydantic import SecretStr

from app.api.v1.mcp_tools import McpOriginSettings
from app.core import evidence_integrity, trace_middleware
from app.core.config import settings
from app.core.evidence_integrity import (
    GENESIS_HASH,
    AuditChainEvent,
    BidiViolation,
    ChainVerificationResult,
    compute_chain_event_hash,
    compute_evidence_digests,
    verify_bidi_clean,
    verify_hash_chain,
)
from app.core.trace_middleware import apply_logout_clear_site_data
from app.main import create_app
from app.models.analysis import AnalysisTask, MatchReport
from app.tests.test_jobs_api import job_payload, jobs_db, organization, register  # noqa: F401
from scripts import export_openapi_contract

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
PARENT_ID = "00f067aa0ba902b7"
PUBLIC_ORIGIN = "http://careerproof.test"
API_ORIGIN = "https://api.example"
METADATA_PATH = "/.well-known/oauth-protected-resource"
ISSUER_METADATA_PATH = "/.well-known/oauth-authorization-server"
MCP_PATH = "/api/v1/mcp"
ISSUER_PATH = "/api/v1/mcp-tools"
INVOKE_PATH = ISSUER_PATH + "/invoke"
CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities"
VERSION = "2026-07-28"
VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
BODY_LIMIT = 256 * 1024
CORS_HEADERS = {"traceparent", "server-timing", "x-request-id", "www-authenticate"}


def test_evidence_digests_report_blake2b_fallback(monkeypatch):
    monkeypatch.setattr(evidence_integrity, "blake3", None)
    data = b"\x00evidence\xff"

    digests = compute_evidence_digests(data)

    assert digests.sha256_fips == hashlib.sha256(data).hexdigest()
    assert digests.digest_hex == hashlib.blake2b(data, digest_size=32).hexdigest()
    assert digests.blake3_hex == digests.digest_hex
    assert digests.hash_algorithm == "blake2b-256-fallback"
    assert asdict(digests)["digest_hex"] == asdict(digests)["blake3_hex"]


def test_evidence_digests_use_blake3_when_available(monkeypatch):
    # Known BLAKE3 digest of 'abc'. A stand-in exercises selection without the extra.
    expected = "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85"
    if evidence_integrity.blake3 is None:

        def blake3(data: bytes):
            assert data == b"abc"
            return SimpleNamespace(hexdigest=lambda: expected)

        monkeypatch.setattr(evidence_integrity, "blake3", SimpleNamespace(blake3=blake3))

    digests = compute_evidence_digests(b"abc")

    assert digests.sha256_fips == hashlib.sha256(b"abc").hexdigest()
    assert digests.digest_hex == expected
    assert digests.blake3_hex == digests.digest_hex
    assert digests.hash_algorithm == "blake3"


def test_bidi_check_accepts_clean_source_with_non_ascii_text():
    result = verify_bidi_clean("def message():\n    return '简历 العربية'\n")

    assert result.clean
    assert result.violations == ()


def test_bidi_check_reports_exact_positions():
    result = verify_bidi_clean("ok\r\n😀a\u202eb\u2066\n\t\u200b")

    assert not result.clean
    assert result.violations == (
        BidiViolation(2, 3, "U+202E"),
        BidiViolation(2, 5, "U+2066"),
        BidiViolation(3, 2, "U+200B"),
    )


@pytest.mark.parametrize("line_break", ["\r\n", "\n", "\r", "\u2028", "\u2029"])
def test_bidi_check_counts_js_line_breaks_and_unicode_codepoints(line_break):
    assert verify_bidi_clean(f"a{line_break}😀a\u202e").violations == (
        BidiViolation(2, 3, "U+202E"),
    )


@pytest.mark.parametrize("character", ["\u0085", "\x0b", "\x0c", "\x1c", "\x1d", "\x1e"])
def test_bidi_check_keeps_other_control_characters_in_the_same_line(character):
    assert verify_bidi_clean(f"x{character}\u202e").violations == (BidiViolation(1, 3, "U+202E"),)


@pytest.mark.parametrize(
    "codepoint",
    [*range(0x202A, 0x202F), *range(0x2066, 0x206A), 0x200E, 0x200F, 0x061C, 0x200B],
)
def test_bidi_check_rejects_each_control(codepoint):
    result = verify_bidi_clean(chr(codepoint))

    assert not result.clean
    assert result.violations == (BidiViolation(1, 1, f"U+{codepoint:04X}"),)


@pytest.fixture
def chain():
    events = []
    prev_hash = GENESIS_HASH
    for action in ("created", "reviewed", "exported"):
        payload = {"action": action, "evidence_id": "简历"}
        event_hash = compute_chain_event_hash(prev_hash, payload)
        events.append(AuditChainEvent(prev_hash, payload, event_hash))
        prev_hash = event_hash
    return events


def test_chain_digest_uses_canonical_utf8_json():
    raw = f'{GENESIS_HASH}:{{"a":{{"x":1,"y":2}},"z":"简历"}}'.encode()
    digest = hashlib.sha256(raw).hexdigest()

    assert compute_chain_event_hash(GENESIS_HASH, {"z": "简历", "a": {"y": 2, "x": 1}}) == digest
    assert compute_chain_event_hash(GENESIS_HASH, {"a": {"x": 1, "y": 2}, "z": "简历"}) == digest


def test_chain_digest_matches_portable_json_numbers_and_key_order():
    payload = {"\ue000": -0.0, "😀": [True, False, 1.0, 1e-6, 1e-7, -1.2e-7]}
    canonical = '{"😀":[true,false,1,0.000001,1e-7,-1.2e-7],"\ue000":0}'
    digest = hashlib.sha256(f"{GENESIS_HASH}:{canonical}".encode()).hexdigest()
    assert compute_chain_event_hash(GENESIS_HASH, payload) == digest
    assert compute_chain_event_hash(GENESIS_HASH, {"n": 1.0}) == compute_chain_event_hash(
        GENESIS_HASH, {"n": 1}
    )


def test_chain_digest_normalizes_mixed_integral_numbers_in_nested_payloads():
    payload = {"items": [1.0, {"one": 1, "zero": -0.0}, True, 1]}
    equivalent = {"items": [1, {"zero": 0, "one": 1.0}, True, 1.0]}
    distinct = {"items": [1, {"zero": 0, "one": 1}, 1, 1]}
    canonical = '{"items":[1,{"one":1,"zero":0},true,1]}'
    expected = hashlib.sha256(f"{GENESIS_HASH}:{canonical}".encode()).hexdigest()

    assert compute_chain_event_hash(GENESIS_HASH, payload) == expected
    assert compute_chain_event_hash(GENESIS_HASH, equivalent) == expected
    assert compute_chain_event_hash(GENESIS_HASH, distinct) != expected


@pytest.mark.parametrize("key", [1, 1.0, True, None, ("tuple",)])
def test_chain_rejects_non_string_keys_at_any_depth(key):
    with pytest.raises(TypeError, match="keys must be strings"):
        compute_chain_event_hash(GENESIS_HASH, {key: "top level"})
    with pytest.raises(TypeError, match="keys must be strings"):
        compute_chain_event_hash(GENESIS_HASH, {"nested": [{key: True}]})


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -float("inf"), 2**53, float(2**53)])
def test_chain_rejects_nonportable_numbers(value):
    with pytest.raises(ValueError, match="finite|JavaScript-safe"):
        compute_chain_event_hash(GENESIS_HASH, {"nested": [value]})


def test_hash_chain_accepts_genesis_and_valid_events(chain):
    assert verify_hash_chain([]) == ChainVerificationResult(True)
    assert verify_hash_chain(chain) == ChainVerificationResult(True)


def test_hash_chain_checks_trusted_count_and_terminal_hash(chain):
    terminal = chain[-1].event_hash
    assert verify_hash_chain([], expected_count=0, expected_terminal_hash=GENESIS_HASH).valid
    assert verify_hash_chain(chain, expected_count=3, expected_terminal_hash=terminal).valid
    assert verify_hash_chain(chain[:-1]).valid
    assert verify_hash_chain(chain[:-1], expected_count=3) == ChainVerificationResult(False, 2)
    truncated = verify_hash_chain(chain[:-1], expected_terminal_hash=terminal)
    assert truncated == ChainVerificationResult(False, 2)
    assert verify_hash_chain(chain, expected_count=2) == ChainVerificationResult(False, 2)
    assert verify_hash_chain(chain, expected_terminal_hash=GENESIS_HASH) == ChainVerificationResult(
        False, 3
    )


@pytest.mark.parametrize(("bad_link", "first_failure"), [(0, 0), (2, 1)])
def test_hash_chain_reports_first_failure_when_chain_is_too_long(chain, bad_link, first_failure):
    chain[bad_link] = replace(chain[bad_link], prev_hash="broken")
    assert verify_hash_chain(chain, expected_count=1) == ChainVerificationResult(
        False, first_failure
    )


def test_hash_chain_does_not_count_an_append_after_iteration(chain):
    class GrowingChain(list):
        def __iter__(self):
            yield from super().__iter__()
            self.append(chain[-1])

    events = GrowingChain(chain[:-1])
    result = verify_hash_chain(
        events, expected_count=len(chain), expected_terminal_hash=chain[-2].event_hash
    )

    assert len(events) == len(chain)
    assert result == ChainVerificationResult(False, len(chain) - 1)


def test_hash_chain_reports_invalid_payload_in_the_chain(chain):
    chain[1] = replace(chain[1], payload={"nested": [{"items": [{"1": "valid", 1: "invalid"}]}]})
    assert verify_hash_chain(chain) == ChainVerificationResult(False, 1)


@pytest.mark.parametrize("payload", [None, False, 42, "text", [], [1, 2]])
def test_hash_chain_requires_object_payload_even_when_its_digest_matches(chain, payload):
    previous = chain[0].event_hash
    with pytest.raises(TypeError, match="object"):
        compute_chain_event_hash(previous, payload)
    canonical = json.dumps(payload, separators=(",", ":"))
    digest = hashlib.sha256(f"{previous}:{canonical}".encode()).hexdigest()
    event = AuditChainEvent(previous, payload, digest)
    assert verify_hash_chain([chain[0], event]) == ChainVerificationResult(False, 1)


def test_hash_chain_verifies_nested_payloads_concurrently():
    first_payload = {"items": [{"score": 1.0, "sources": ["简历", None]}]}
    first = AuditChainEvent(
        GENESIS_HASH, first_payload, compute_chain_event_hash(GENESIS_HASH, first_payload)
    )
    last_payload = {"review": {"scores": [1, 2.0], "accepted": True}}
    last = AuditChainEvent(
        first.event_hash, last_payload, compute_chain_event_hash(first.event_hash, last_payload)
    )
    equivalent = replace(last, payload={"review": {"accepted": True, "scores": [1.0, 2]}})
    edited = replace(last, payload={"review": {"scores": [2, 1], "accepted": True}})
    invalid = replace(last, payload={"review": {"scores": [1, {2: True}]}})
    forks = [(first, event) for event in (last, equivalent, edited, invalid)]
    ready = Barrier(len(forks))

    def verify(events):
        ready.wait(timeout=10)
        return verify_hash_chain(events, expected_count=2, expected_terminal_hash=last.event_hash)

    with ThreadPoolExecutor(max_workers=len(forks)) as pool:
        results = list(pool.map(verify, forks))

    assert results == [ChainVerificationResult(True)] * 2 + [ChainVerificationResult(False, 1)] * 2


def test_hash_chain_keeps_its_event_snapshot_while_writer_edits_nested_payload(chain):
    payload = {"items": [{"label": "original"}]}
    previous = chain[0].event_hash
    event = AuditChainEvent(previous, payload, compute_chain_event_hash(previous, payload))
    rendezvous = Barrier(2, timeout=10)

    class SharedChain(list):
        def __iter__(self):
            yield self[0]
            rendezvous.wait()
            rendezvous.wait()
            yield self[1]

    with ThreadPoolExecutor(max_workers=1) as pool:
        verification = pool.submit(verify_hash_chain, SharedChain([chain[0], event]))
        rendezvous.wait()
        del payload["items"][0]["label"]
        event.payload["items"].clear()
        rendezvous.wait()
        assert verification.result(timeout=10) == ChainVerificationResult(True)
    assert event.payload == {"items": [{"label": "original"}]}


def test_hash_chain_finds_edited_payload(chain):
    chain[1] = replace(chain[1], payload={"action": "edited", "evidence_id": "简历"})

    assert verify_hash_chain(chain) == ChainVerificationResult(False, 1)


def test_hash_chain_finds_deleted_middle_event(chain):
    assert verify_hash_chain([chain[0], chain[2]]) == ChainVerificationResult(False, 1)


def test_hash_chain_finds_reordered_events(chain):
    assert verify_hash_chain([chain[0], chain[2], chain[1]]) == ChainVerificationResult(False, 1)


def test_hash_chain_checks_the_first_link(chain):
    prev_hash = "f" * 64
    event = AuditChainEvent(
        prev_hash, chain[0].payload, compute_chain_event_hash(prev_hash, chain[0].payload)
    )

    assert verify_hash_chain([event]) == ChainVerificationResult(False, 0)


@pytest.fixture(autouse=True)
def isolate_mcp_origin_settings(monkeypatch):
    monkeypatch.setitem(McpOriginSettings.model_config, "env_file", None)
    monkeypatch.delenv("PUBLIC_API_ORIGIN", raising=False)
    monkeypatch.delenv("ALLOWED_HOSTS", raising=False)
    monkeypatch.delenv("MCP_OAUTH_CLIENT_SECRETS", raising=False)
    monkeypatch.delenv("MCP_OAUTH_CLIENT_REDIRECT_URIS", raising=False)


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(settings, "debug", False)
    monkeypatch.setattr(settings, "frontend_origins", [PUBLIC_ORIGIN])
    monkeypatch.setattr(settings, "api_v1_prefix", "/api/v1")
    app = create_app()

    @app.get("/trace")
    def trace(request: Request):
        return {"traceparent": request.state.traceparent}

    @app.post("/logout")
    def logout():
        response = Response(status_code=204, headers={"Cache-Control": "public"})
        return apply_logout_clear_site_data(response)

    @app.get("/error")
    def error():
        raise RuntimeError("private exception detail")

    # Requests use the production middleware stack without running the lifespan.
    return TestClient(app, base_url=API_ORIGIN, raise_server_exceptions=False)


@pytest.mark.parametrize(
    ("version", "flags", "suffix", "sampled"),
    [
        ("00", "00", "", "00"),
        ("00", "05", "", "01"),
        ("00", "ff", "", "01"),
        ("01", "03", "", "01"),
        ("fe", "fe", "-future", "00"),
        ("fe", "ff", "-future", "01"),
    ],
)
def test_trace_propagates_trace_id_and_only_sampled_bit(client, version, flags, suffix, sampled):
    incoming = f"{version}-{TRACE_ID}-{PARENT_ID}-{flags}{suffix}"
    response = client.get("/trace", headers={"traceparent": incoming})

    assert response.status_code == 200
    traceparent = response.headers["traceparent"]
    assert response.json() == {"traceparent": traceparent}
    assert re.fullmatch(rf"00-{TRACE_ID}-[0-9a-f]{{16}}-{sampled}", traceparent)
    assert traceparent.split("-")[2] not in {PARENT_ID, "0" * 16}
    assert re.fullmatch(r"app;dur=\d+\.\d{2}", response.headers["Server-Timing"])


def test_trace_accepts_all_supported_versions_and_preserves_only_sampling():
    random = Random(20260728)
    flags = list(range(256))
    random.shuffle(flags)
    for index, flag in enumerate(flags):
        version = index % 255
        trace_id = f"{random.randrange(1, 2**128):032x}"
        parent_id = f"{random.randrange(1, 2**64):016x}"
        suffix = "-future" if version else ""
        incoming = f"{version:02x}-{trace_id}-{parent_id}-{flag:02x}{suffix}"

        outgoing = trace_middleware._child_traceparent(incoming)

        assert re.fullmatch(rf"00-{trace_id}-[0-9a-f]{{16}}-0{flag % 2}", outgoing), incoming
        assert outgoing.split("-")[2] not in {parent_id, "0" * 16}, incoming


@pytest.mark.parametrize(
    "incoming",
    [
        None,
        "invalid",
        f"ff-{TRACE_ID}-{PARENT_ID}-01",
        f"00-{TRACE_ID}-{PARENT_ID}-01-extra",
        f"01-{TRACE_ID}-{PARENT_ID}-01extra",
        f"00-{TRACE_ID.upper()}-{PARENT_ID}-01",
        f"00-{'0' * 32}-{PARENT_ID}-01",
        f"00-{TRACE_ID}-{'0' * 16}-01",
        f"00-{TRACE_ID}-{PARENT_ID}-01\n",
    ],
)
def test_trace_mints_a_valid_context_for_missing_or_invalid_input(client, incoming):
    headers = {} if incoming is None else {"traceparent": incoming}
    response = client.get("/trace", headers=headers)

    assert response.status_code == 200
    traceparent = response.headers["traceparent"]
    assert response.json() == {"traceparent": traceparent}
    assert re.fullmatch(r"00-[0-9a-f]{32}-[0-9a-f]{16}-00", traceparent)
    _, trace_id, parent_id, _ = traceparent.split("-")
    assert trace_id not in {"0" * 32, TRACE_ID}
    assert parent_id not in {"0" * 16, PARENT_ID}


@pytest.mark.parametrize("combined", [False, True], ids=["separate-fields", "comma-joined"])
async def test_trace_starts_a_new_context_for_multiple_parents(client, combined):
    trace_ids = [TRACE_ID, "1234567890abcdef1234567890abcdef"]
    values = [f"00-{trace_id}-{PARENT_ID}-01" for trace_id in trace_ids]
    headers = [("traceparent", value) for value in ([", ".join(values)] if combined else values)]
    async with AsyncClient(transport=ASGITransport(app=client.app), base_url=API_ORIGIN) as http:
        response = await http.get("/trace", headers=headers)

    assert response.status_code == 200
    traceparent = response.headers["traceparent"]
    assert response.json() == {"traceparent": traceparent}
    assert re.fullmatch(r"00-[0-9a-f]{32}-[0-9a-f]{16}-00", traceparent)
    assert traceparent.split("-")[1] not in {*trace_ids, "0" * 32}


@pytest.mark.parametrize("duplicate", [False, True], ids=["single-parent", "duplicate-parents"])
def test_trace_and_cors_accept_original_case_asgi_headers(client, duplicate):
    other_id = "1234567890abcdef1234567890abcdef"
    headers = [
        (b"Origin", PUBLIC_ORIGIN.encode()),
        (b"TraceParent", f"00-{TRACE_ID}-{PARENT_ID}-01".encode()),
    ]
    if duplicate:
        headers.append((b"traceparent", f"00-{other_id}-{PARENT_ID}-01".encode()))

    # Inject the raw ASGI fields after the HTTP client has normalized its own headers.
    async def transport(scope, receive, send):
        await client.app({**scope, "headers": [*scope["headers"], *headers]}, receive, send)

    response = TestClient(transport).get("/trace")
    assert response.status_code == 200
    traceparent = response.headers["traceparent"]
    assert response.json()["traceparent"] == traceparent
    if duplicate:
        assert re.fullmatch(r"00-[0-9a-f]{32}-[0-9a-f]{16}-00", traceparent)
        assert traceparent.split("-")[1] not in {TRACE_ID, other_id}
    else:
        assert re.fullmatch(rf"00-{TRACE_ID}-[0-9a-f]{{16}}-01", traceparent)
    assert response.headers["Access-Control-Allow-Origin"] == PUBLIC_ORIGIN


def test_logout_clears_site_data_and_disallows_caching(client):
    response = client.post("/logout")

    assert response.status_code == 204
    assert response.headers["Clear-Site-Data"] == '"cache", "cookies", "storage"'
    assert response.headers["Cache-Control"] == "no-store"


def test_server_timing_appends_elapsed_milliseconds_with_two_decimals(client, monkeypatch):
    ticks = iter((4.0, 4.012346))
    monkeypatch.setattr(trace_middleware, "perf_counter", lambda: next(ticks))

    @client.app.get("/timed")
    def timed():
        return Response(status_code=204, headers={"Server-Timing": "db;dur=3.50"})

    response = client.get("/timed")

    assert response.status_code == 204
    assert response.headers.get_list("Server-Timing") == ["db;dur=3.50", "app;dur=12.35"]


@pytest.mark.parametrize(
    ("method", "path", "status"),
    [("GET", "/trace", 200), ("OPTIONS", MCP_PATH, 200), ("GET", "/error", 500)],
)
def test_trace_request_id_and_cors_headers_survive_preflight_and_server_error(
    client, method, path, status
):
    headers = {
        "Origin": PUBLIC_ORIGIN,
        "X-Request-ID": "integration-42",
        "traceparent": f"01-{TRACE_ID}-{PARENT_ID}-05",
    }
    if method == "OPTIONS":
        headers["Access-Control-Request-Method"] = "POST"
        headers["Access-Control-Request-Headers"] = "authorization, traceparent"
    response = client.request(method, path, headers=headers)

    assert response.status_code == status
    assert response.headers["Access-Control-Allow-Origin"] == PUBLIC_ORIGIN
    assert {
        name.strip().lower()
        for name in response.headers["Access-Control-Expose-Headers"].split(",")
    } == CORS_HEADERS
    assert re.fullmatch(rf"00-{TRACE_ID}-[0-9a-f]{{16}}-01", response.headers["traceparent"])
    assert re.fullmatch(r"app;dur=\d+\.\d{2}", response.headers["Server-Timing"])
    assert response.headers["X-Request-ID"] == "integration-42"
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    if status == 500:
        assert response.json()["code"] == 5000
        assert response.json()["requestId"] == "integration-42"
        assert "private exception detail" not in response.text


def test_mcp_discovery_advertises_stateless_read_only_tools(client):
    response = client.get("/api/v1/mcp/discover")

    assert response.status_code == 200
    assert "mcp-session-id" not in response.headers
    data = response.json()
    assert data["protocolVersion"] == "2026-07-28"
    assert data["transport"] == "streamable-http-stateless"
    assert data["capabilities"] == {"statelessCore": True, "readOnlyOnly": True}
    expected_inputs = {
        "get_report_summary": ["report_id"],
        "search_evidence": ["report_id", "query"],
        "compare_reports": ["base_id", "target_id"],
    }
    assert len(data["tools"]) == len(expected_inputs)
    assert {tool["name"] for tool in data["tools"]} == set(expected_inputs)
    for tool in data["tools"]:
        assert tool["annotations"] == {
            "readOnlyHint": True,
            "destructiveHint": False,
            "openWorldHint": False,
        }
        assert tool["inputSchema"]["required"] == expected_inputs[tool["name"]]


def rpc_request(method, request_id=1, **params):
    headers = {"MCP-Protocol-Version": VERSION, "Mcp-Method": method}
    if method == "tools/call":
        headers["Mcp-Name"] = params["name"]
    body = {
        "jsonrpc": "2.0",
        "id": request_id,
        "method": method,
        "params": {"_meta": {VERSION_KEY: VERSION, CAPABILITIES_KEY: {}}, **params},
    }
    return {"headers": headers, "json": body}


def test_mcp_rpc_discovery_and_tools_list_are_stateless(client):
    listing = client.post(MCP_PATH, **rpc_request("tools/list"))
    assert listing.status_code == 200
    assert "mcp-session-id" not in listing.headers
    assert listing.json()["id"] == 1
    result = listing.json()["result"]
    assert result["protocolVersion"] == VERSION
    assert result["resultType"] == "complete"
    assert result["ttlMs"] == 0
    assert result["cacheScope"] == "public"
    assert result["tools"] == client.get(f"{MCP_PATH}/discover").json()["tools"]
    response = client.post(MCP_PATH, **rpc_request("server/discover", "discovery"))
    assert response.status_code == 200
    assert "mcp-session-id" not in response.headers
    envelope = response.json()
    assert envelope["jsonrpc"] == "2.0"
    assert envelope["id"] == "discovery"
    assert envelope["result"]["protocolVersion"] == VERSION
    assert envelope["result"]["capabilities"] == {"tools": {"listChanged": False}}
    assert envelope["result"]["supportedVersions"] == [VERSION]
    assert envelope["result"]["resultType"] == "complete"
    assert envelope["result"]["ttlMs"] == 0
    assert envelope["result"]["cacheScope"] == "public"


@pytest.mark.parametrize(
    "missing", [("MCP-Protocol-Version",), ("Mcp-Method",), ("MCP-Protocol-Version", "Mcp-Method")]
)
def test_mcp_rpc_requires_each_transport_header(client, missing):
    request = rpc_request("tools/list", "missing")
    for header in missing:
        del request["headers"][header]
    response = client.post(MCP_PATH, **request)
    assert response.status_code == 400
    assert response.json()["id"] == "missing"
    assert response.json()["error"]["code"] == -32020


@pytest.mark.parametrize(
    ("field", "other"),
    [
        ("MCP-Protocol-Version", "1900-01-01"),
        ("Mcp-Method", "tools/list"),
        ("Mcp-Name", "compare_reports"),
    ],
)
@pytest.mark.parametrize("order", ["matching-first", "matching-last", "both-matching"])
async def test_mcp_rpc_requires_single_routing_fields(client, field, other, order):
    call = rpc_request("tools/call", "duplicate", name="get_report_summary", arguments={})
    matching = call["headers"].pop(field)
    values = {
        "matching-first": [matching, other],
        "matching-last": [other, matching],
        "both-matching": [matching, matching],
    }[order]
    headers = [*call["headers"].items(), *((field, value) for value in values)]
    async with AsyncClient(transport=ASGITransport(app=client.app), base_url=API_ORIGIN) as http:
        response = await http.post(MCP_PATH, json=call["json"], headers=headers)
    assert response.status_code == 400
    assert response.json()["id"] == "duplicate"
    assert response.json()["error"]["code"] == -32020


def test_mcp_rpc_rejects_bare_request_without_any_transport_metadata(client):
    response = client.post(MCP_PATH, json={"jsonrpc": "2.0", "id": 7, "method": "tools/list"})
    assert response.status_code == 400
    assert response.json()["id"] == 7
    assert response.json()["error"]["code"] == -32020


@pytest.mark.parametrize(
    ("header_method", "version", "status", "code"),
    [
        ("tools/list", VERSION, 200, None),
        ("tools/call", VERSION, 400, -32020),
        ("tools/list", "1900-01-01", 400, -32022),
    ],
)
def test_mcp_rpc_validates_supplied_transport_headers(client, header_method, version, status, code):
    response = client.post(
        MCP_PATH,
        headers={"MCP-Protocol-Version": version, "Mcp-Method": header_method},
        json={
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/list",
            "params": {
                "_meta": {"io.modelcontextprotocol/protocolVersion": version, CAPABILITIES_KEY: {}}
            },
        },
    )
    assert response.status_code == status
    if code is not None:
        assert response.json()["error"]["code"] == code
        assert response.json()["id"] == 10


@pytest.mark.parametrize(
    "name_header",
    [
        "=?base64?" + b64encode(b"compare_reports").decode("ascii") + "?=",
        "=?base64?!!!?=",
        "=?base64?/w==?=",  # Valid Base64, invalid UTF-8.
    ],
    ids=["different-name", "invalid-base64", "invalid-utf8"],
)
def test_mcp_rpc_rejects_invalid_encoded_name(client, name_header):
    call = rpc_request("tools/call", 0, name="get_report_summary", arguments={})
    call["headers"]["Mcp-Name"] = name_header
    response = client.post(MCP_PATH, **call)
    assert response.status_code == 400
    assert response.json()["id"] == 0
    assert response.json()["error"]["code"] == -32020


@pytest.mark.parametrize("capabilities", [None, False, [], "unknown"])
def test_mcp_rpc_requires_object_client_capabilities(client, capabilities):
    meta = {"io.modelcontextprotocol/protocolVersion": VERSION}
    if capabilities is not None:
        meta[CAPABILITIES_KEY] = capabilities
    response = client.post(
        MCP_PATH,
        headers={"MCP-Protocol-Version": VERSION, "Mcp-Method": "tools/list"},
        json={"jsonrpc": "2.0", "id": "list", "method": "tools/list", "params": {"_meta": meta}},
    )
    assert response.status_code == 400
    assert response.json()["id"] == "list"
    assert response.json()["error"]["code"] == -32602
    assert CAPABILITIES_KEY in response.json()["error"]["message"]


async def test_mcp_rpc_enforces_byte_limit_before_decoding_or_reading_more_chunks(client):
    request = rpc_request("tools/list", 0)
    valid = json.dumps(request["json"]).encode().ljust(BODY_LIMIT, b" ")
    accepted = client.post(MCP_PATH, content=valid, headers=request["headers"])
    assert accepted.status_code == 200
    assert accepted.json()["id"] == 0

    async def chunks():
        yield b"\xff" * (BODY_LIMIT - 1)
        yield b"xx"
        pytest.fail("read past the first oversized chunk")

    async with AsyncClient(transport=ASGITransport(app=client.app), base_url=API_ORIGIN) as http:
        for headers in ({}, {"Content-Length": "1"}):
            response = await http.post(MCP_PATH, content=chunks(), headers=headers)
            assert response.status_code == 413
            error = response.json()
            assert "id" not in error
            assert error["error"]["code"] == -32600


@pytest.mark.parametrize("length_header", [{}, {"Content-Length": "1"}])
async def test_invoke_limits_stream_before_json_parsing_or_authentication(client, length_header):
    async def chunks():
        yield b" " * BODY_LIMIT
        yield b" "
        pytest.fail("invoke read past its body limit")

    async with AsyncClient(transport=ASGITransport(app=client.app), base_url=API_ORIGIN) as http:
        response = await http.post(
            INVOKE_PATH,
            content=chunks(),
            headers={"Content-Type": "application/json", **length_header},
        )
    assert response.status_code == 413


@pytest.mark.parametrize("method", ["delete_report", "resources/write", "mcp-tools/grants"])
def test_mcp_rpc_rejects_unsupported_mutating_methods(client, method):
    response = client.post(MCP_PATH, **rpc_request(method, 7))
    assert response.status_code == 404
    assert response.json() == {
        "jsonrpc": "2.0",
        "id": 7,
        "error": {"code": -32601, "message": "Method not found"},
    }


@pytest.mark.parametrize(
    "content",
    [b"{", b"\xff", b'{"jsonrpc":"2.0","id":1,"method":"tools/list","params":NaN}'],
)
def test_mcp_rpc_rejects_malformed_json_with_parse_error(client, content):
    response = client.post(MCP_PATH, content=content, headers={"Content-Type": "application/json"})
    assert response.status_code == 400
    assert response.json() == {
        "jsonrpc": "2.0",
        "error": {"code": -32700, "message": "Parse error"},
    }


@pytest.mark.parametrize(
    ("content", "expected_id"),
    [
        (b"[]", None),
        (b"{}", None),
        (b'{"jsonrpc":"1.0","id":7,"method":"tools/list"}', 7),
        (b'{"jsonrpc":"1.0","id":0,"method":"tools/list"}', 0),
        (b'{"jsonrpc":"1.0","id":"","method":"tools/list"}', ""),
        (b'{"jsonrpc":"2.0","id":null,"method":"tools/list"}', None),
        (b'{"jsonrpc":"2.0","id":true,"method":"tools/list"}', None),
        (b'{"jsonrpc":"2.0","id":21,"method":"tools/list","params":1}', 21),
        (b'{"jsonrpc":"2.0","id":"abc","method":"tools/list","params":{"_meta":[]}}', "abc"),
        (b'{"jsonrpc":"2.0","id":"\\ud800","method":"tools/list"}', None),
    ],
)
def test_mcp_rpc_rejects_invalid_requests_with_json_rpc_error(client, content, expected_id):
    response = client.post(MCP_PATH, content=content, headers={"Content-Type": "application/json"})
    assert response.status_code == 400
    expected = {
        "jsonrpc": "2.0",
        "error": {"code": -32600, "message": "Invalid Request"},
    }
    if expected_id is not None:
        expected["id"] = expected_id
    assert response.json() == expected


@pytest.mark.parametrize("method", ["notifications/initialized", "notifications/progress"])
@pytest.mark.parametrize("versioned", [False, True])
def test_mcp_rpc_accepts_notifications_with_empty_body(client, method, versioned):
    headers = {"MCP-Protocol-Version": VERSION, "Mcp-Method": method} if versioned else {}
    response = client.post(
        MCP_PATH, json={"jsonrpc": "2.0", "method": method, "params": {}}, headers=headers
    )
    assert response.status_code == 202
    assert response.content == b""
    assert "Content-Type" not in response.headers


def test_mcp_versioned_initialize_reports_method_not_found(client):
    response = client.post(
        MCP_PATH,
        json={
            "jsonrpc": "2.0",
            "id": 5,
            "method": "initialize",
            "params": {
                "_meta": {"io.modelcontextprotocol/protocolVersion": VERSION, CAPABILITIES_KEY: {}}
            },
        },
        headers={"MCP-Protocol-Version": VERSION, "Mcp-Method": "initialize"},
    )
    assert response.status_code == 404
    assert response.json()["id"] == 5
    assert response.json()["error"]["code"] == -32601


def test_mcp_rpc_rejects_untrusted_browser_origin(client):
    response = client.post(
        MCP_PATH,
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        headers={"Origin": "https://untrusted.example"},
    )
    assert response.status_code == 403
    assert "Access-Control-Allow-Origin" not in response.headers


def test_mcp_root_metadata_does_not_advertise_an_origin_wide_resource(client):
    for params, status in [({}, 404), ({"resource": API_ORIGIN}, 400)]:
        response = client.get(METADATA_PATH, params=params)
        assert response.status_code == status
        assert "resource" not in response.json()
        assert "authorization_servers" not in response.json()


@pytest.mark.parametrize("suffix", [INVOKE_PATH, MCP_PATH])
def test_mcp_protected_resource_metadata_ignores_host_header(client, suffix):
    response = client.get(f"{METADATA_PATH}{suffix}", headers={"Host": "forged.example"})

    assert response.status_code == 200
    assert response.headers["Content-Type"] == "application/json"
    assert response.json() == {
        "resource": API_ORIGIN + suffix,
        "authorization_servers": [API_ORIGIN + ISSUER_PATH],
        "bearer_methods_supported": ["header"],
    }


@pytest.mark.parametrize("path", [MCP_PATH, INVOKE_PATH])
def test_mcp_resource_selector_and_issuer_discovery(client, path):
    resource = API_ORIGIN + path
    scoped = client.get(METADATA_PATH + path).json()
    assert scoped["resource"] == resource
    for selector in (path, resource):
        response = client.get(METADATA_PATH, params={"resource": selector})
        assert response.status_code == 200
        assert response.json() == scoped
    assert client.get(METADATA_PATH, params={"resource": PUBLIC_ORIGIN + path}).status_code == 400
    other = INVOKE_PATH if path == MCP_PATH else MCP_PATH
    mismatch = client.get(METADATA_PATH + path, params={"resource": API_ORIGIN + other})
    assert mismatch.status_code == 400
    (issuer,) = scoped["authorization_servers"]
    for url in (
        issuer,
        ISSUER_METADATA_PATH,
        issuer.replace(API_ORIGIN, API_ORIGIN + ISSUER_METADATA_PATH),
        "/.well-known/openid-configuration" + ISSUER_PATH,
    ):
        response = client.get(url)
        assert response.status_code == 200
        metadata = response.json()
        assert metadata["issuer"] == (API_ORIGIN if url == ISSUER_METADATA_PATH else issuer)
        assert metadata["token_endpoint"] == issuer + "/oauth/token"
        assert metadata["bearer_methods_supported"] == ["header"]
        assert metadata["authorization_endpoint"] == issuer + "/oauth/authorize"
        assert metadata["response_types_supported"] == ["code"]
        assert set(metadata["grant_types_supported"]) == {"authorization_code", issuer + "/grants"}
        assert metadata["code_challenge_methods_supported"] == ["S256"]
        assert set(metadata["token_endpoint_auth_methods_supported"]) == {
            "none",
            "client_secret_post",
            "client_secret_basic",
        }
        assert metadata["scopes_supported"] == ["selected_own_reports"]
        assert "external_client_consent" in metadata["grant_issuance"]
        assert "post" in client.app.openapi()["paths"][ISSUER_PATH + "/grants"]


@pytest.mark.parametrize(
    ("allowed", "host", "expected"),
    [
        ([], "unlisted.example", None),
        ([], "127.0.0.1", "https://127.0.0.1"),
        (["public.example:9443"], "unlisted.example", None),
        (["public.example:9443"], "public.example:9443", "https://public.example:9443"),
    ],
)
def test_mcp_origin_without_listener_requires_trusted_authority(
    monkeypatch, allowed, host, expected
):
    monkeypatch.setenv("ALLOWED_HOSTS", json.dumps(allowed))
    application = create_app()

    async def without_server(scope, receive, send):
        scope.pop("server", None)
        await application(scope, receive, send)

    response = TestClient(without_server).get(METADATA_PATH + MCP_PATH, headers={"Host": host})
    if expected:
        assert response.status_code == 200
        assert response.json()["resource"] == expected + MCP_PATH
    else:
        assert response.status_code == 503
        assert response.json()["message"] == "Public API origin is not configured"


def test_mcp_metadata_uses_pinned_public_origin_even_with_proxy_headers(monkeypatch):
    monkeypatch.setenv("PUBLIC_API_ORIGIN", "https://api.example:8443/")
    client = TestClient(create_app(), base_url="http://127.0.0.1:8140")
    headers = {"Host": "unknown.example", "X-Forwarded-Host": "other.example"}
    response = client.get(METADATA_PATH + MCP_PATH, headers=headers)
    assert response.json()["resource"] == "https://api.example:8443" + MCP_PATH


@pytest.mark.parametrize(
    ("headers", "origin"),
    [
        ({"Host": "api.example"}, API_ORIGIN),
        ({"X-Forwarded-Host": "api.example", "X-Forwarded-Proto": "https"}, API_ORIGIN),
        ({"X-Forwarded-Host": "unknown.example", "X-Forwarded-Proto": "https"}, None),
        ({"X-Forwarded-Host": "api.example, other", "X-Forwarded-Proto": "https"}, None),
        ({"X-Forwarded-Host": "api.example", "X-Forwarded-Proto": "ftp"}, None),
    ],
)
def test_mcp_metadata_only_accepts_allowed_proxy_authorities(monkeypatch, headers, origin):
    monkeypatch.setenv("ALLOWED_HOSTS", '["api.example"]')
    client = TestClient(create_app(), base_url="http://127.0.0.1:8140")
    response = client.get(METADATA_PATH + MCP_PATH, headers=headers)
    assert response.json()["resource"] == (origin or "https://127.0.0.1:8140") + MCP_PATH


def test_loopback_discovery_leads_to_https_token_endpoint_with_custom_prefix(monkeypatch):
    monkeypatch.setattr(settings, "frontend_origins", ["http://127.0.0.1:3140"])
    monkeypatch.setattr(settings, "api_v1_prefix", "/integration/v2")
    app = create_app()
    client = TestClient(app, base_url="http://127.0.0.1:8140")
    rpc_path = "/integration/v2/mcp"
    response = client.get(f"{METADATA_PATH}{rpc_path}", headers={"Host": "backend.internal:8140"})
    assert response.status_code == 200
    resource = response.json()
    assert resource == {
        "resource": f"https://127.0.0.1:8140{rpc_path}",
        "authorization_servers": ["https://127.0.0.1:8140/integration/v2/mcp-tools"],
        "bearer_methods_supported": ["header"],
    }
    assert client.get(f"{rpc_path}/discover").status_code == 200
    (issuer,) = resource["authorization_servers"]
    parts = urlsplit(issuer)
    metadata_url = parts._replace(path=ISSUER_METADATA_PATH + parts.path).geturl()
    response = client.get(metadata_url)
    assert response.status_code == 200
    metadata = response.json()
    assert metadata["issuer"] == issuer
    assert metadata["token_endpoint"] == issuer + "/oauth/token"
    assert client.post(rpc_path, **rpc_request("tools/list")).status_code == 200
    assert "/integration/v2/mcp-tools/invoke" in app.openapi()["paths"]
    assert client.get(f"{MCP_PATH}/discover").status_code == 404
    assert client.post(MCP_PATH, json={}).status_code == 404


@pytest.mark.parametrize(
    ("environment", "pinned_origin", "expected_origin"),
    [
        ("development", "http://localhost:8140", "http://localhost:8140"),
        ("production", "http://localhost:8140", "https://localhost:8140"),
        ("development", "http://api.example:8140", "https://api.example:8140"),
    ],
)
def test_http_origin_override_is_specific_to_loopback_development(
    monkeypatch, environment, pinned_origin, expected_origin
):
    monkeypatch.setattr(settings, "app_env", environment)
    monkeypatch.setenv("PUBLIC_API_ORIGIN", pinned_origin)
    client = TestClient(create_app(), base_url="http://127.0.0.1:8140")
    resource = client.get(METADATA_PATH + MCP_PATH).json()
    assert resource["resource"] == expected_origin + MCP_PATH
    (issuer,) = resource["authorization_servers"]
    assert issuer == expected_origin + ISSUER_PATH
    assert client.get(issuer).json()["token_endpoint"] == issuer + "/oauth/token"


@pytest.fixture
async def mcp_owner(jobs_db):  # noqa: F811
    app, factory = jobs_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="https://127.0.0.1:8140") as hr,
        AsyncClient(transport=transport, base_url="https://127.0.0.1:8140") as owner,
    ):
        await register(hr, "rpc-hr@example.com")
        org = await organization(hr)
        job = (await hr.post("/api/v1/jobs", json=job_payload(org))).json()["data"]
        student = await register(owner, "rpc-student@example.com", "student")
        async with factory() as session:
            task = AnalysisTask(created_by=UUID(student["id"]), task_type="job_match")
            session.add(task)
            await session.flush()
            report = MatchReport(
                analysis_task_id=task.id,
                job_id=UUID(job["id"]),
                candidate_ref=student["id"],
                summary="Redact private@example.com",
                created_at=datetime.now(UTC),
            )
            session.add(report)
            await session.commit()
            report_id = str(report.id)
        yield owner, report_id


def assert_oauth_token(response, resource):
    assert response.status_code == 200, response.text
    data = response.json()
    assert set(data) == {"access_token", "token_type", "expires_in", "scope"}
    assert data["token_type"] == "Bearer"
    assert 0 < data["expires_in"] <= 600
    assert data["scope"] == "selected_own_reports"
    claims = jwt.decode(
        data["access_token"],
        settings.jwt_secret,
        algorithms=[settings.jwt_algorithm],
        audience=resource,
    )
    assert claims["aud"] == resource
    assert response.headers["Cache-Control"] == "no-store"
    assert response.headers["Pragma"] == "no-cache"
    return {"Authorization": f"Bearer {data['access_token']}"}


def assert_bearer_challenge(response, *, invalid_token):
    assert response.status_code == 401
    url = response.request.url
    metadata_url = url.copy_with(path=METADATA_PATH + url.path)
    scheme, parameters = response.headers["WWW-Authenticate"].split(" ", 1)
    assert scheme.lower() == "bearer"
    expected = {f'resource_metadata="{metadata_url}"'}
    if invalid_token:
        expected.add('error="invalid_token"')
    assert {param.strip() for param in parameters.split(",")} == expected


def expired_credentials(auth):
    token = auth["Authorization"].removeprefix("Bearer ")
    claims = jwt.decode(
        token, settings.jwt_secret,
        algorithms=[settings.jwt_algorithm], options={"verify_aud": False},
    )
    expired = jwt.encode({**claims, "exp": 1}, settings.jwt_secret, settings.jwt_algorithm)
    return {"Authorization": f"Bearer {expired}"}


@pytest.mark.parametrize("path", [MCP_PATH, INVOKE_PATH])
async def test_discovered_resource_can_issue_a_token_with_default_scope(mcp_owner, path):
    owner, report_id = mcp_owner
    metadata = await owner.get(METADATA_PATH + path)
    assert metadata.status_code == 200
    resource = metadata.json()["resource"]
    (issuer,) = metadata.json()["authorization_servers"]
    server = (await owner.get(issuer)).json()
    grant_type = issuer + "/grants"
    assert grant_type in server["grant_types_supported"]
    form = {
        "resource": resource,
        "grant_type": grant_type,
        "report_ids": report_id,
        "external_client_consent": "true",
    }
    for scope_fields in ({}, {"scope": ""}):
        token = await owner.post(
            server["token_endpoint"],
            data={**form, **scope_fields},
            headers={"Origin": str(owner.base_url).rstrip("/")},
        )
        assert_oauth_token(token, resource)


async def test_mcp_rpc_tools_call_uses_existing_grant_scope_and_revocation(mcp_owner):
    owner, report_id = mcp_owner
    invocation = rpc_request(
        "tools/call", name="get_report_summary", arguments={"report_id": report_id}
    )
    no_bearer = await owner.post(MCP_PATH, **invocation)
    assert_bearer_challenge(no_bearer, invalid_token=False)
    resource = (await owner.get(METADATA_PATH + MCP_PATH)).json()
    (issuer,) = resource["authorization_servers"]
    token_url = (await owner.get(issuer)).json()["token_endpoint"]
    grant_url = issuer + "/grants"
    form = {
        "grant_type": grant_url,
        "report_ids": report_id,
        "external_client_consent": "true",
        "scope": "selected_own_reports",
    }
    origin = {"Origin": str(owner.base_url).rstrip("/")}
    for resource_fields in (
        {},
        {"resource": str(owner.base_url).rstrip("/")},
        {"resource": "https://other.example" + MCP_PATH},
    ):
        rejected = await owner.post(token_url, data={**form, **resource_fields}, headers=origin)
        assert rejected.status_code == 400 and rejected.json()["error"] == "invalid_target"
    form["resource"] = resource["resource"]
    rejected = await owner.post(token_url, data={**form, "scope": "write"}, headers=origin)
    assert rejected.status_code == 400 and rejected.json()["error"] == "invalid_scope"
    rejected = await owner.post(token_url, data=form, headers={"Origin": "https://other.example"})
    assert 400 <= rejected.status_code < 500 and "access_token" not in rejected.json()
    no_consent = await owner.post(
        token_url, data={**form, "external_client_consent": "false"}, headers=origin
    )
    assert no_consent.status_code == 400 and no_consent.json()["error"] == "invalid_grant"
    unowned = await owner.post(
        token_url,
        data={**form, "report_ids": f"{report_id},00000000-0000-4000-8000-000000000000"},
        headers=origin,
    )
    assert unowned.status_code == 400 and unowned.json()["error"] == "invalid_grant"
    token = await owner.post(token_url, data=form, headers=origin)
    auth = assert_oauth_token(token, resource["resource"])
    expired = await owner.post(
        MCP_PATH,
        json=invocation["json"],
        headers={**invocation["headers"], **expired_credentials(auth)},
    )
    assert_bearer_challenge(expired, invalid_token=True)
    invocation["headers"].update(auth)
    name = invocation["json"]["params"]["name"]
    invocation["headers"]["Mcp-Name"] = f"=?base64?{b64encode(name.encode()).decode('ascii')}?="
    result = await owner.post(MCP_PATH, **invocation)
    assert result.status_code == 200, result.text
    export = result.json()["result"]["structuredContent"]
    assert export["result"]["reportId"] == report_id
    assert "private@example.com" not in result.text

    rest_call = {"tool": "get_report_summary", "arguments": {"report_id": report_id}}
    wrong_resource = await owner.post(INVOKE_PATH, json=rest_call, headers=auth)
    assert_bearer_challenge(wrong_resource, invalid_token=True)
    assert (await owner.delete(f"{grant_url}/{export['grantId']}")).status_code == 200
    revoked = await owner.post(MCP_PATH, **invocation)
    assert_bearer_challenge(revoked, invalid_token=True)
    for credentials in ({}, {"Authorization": "Bearer invalid"}, auth):
        denied = await owner.post(
            INVOKE_PATH,
            json=rest_call,
            headers={"Origin": settings.frontend_origins[0], **credentials},
        )
        assert_bearer_challenge(denied, invalid_token=bool(credentials))
        assert denied.json()["code"] == 4000
        metadata_url = f"https://127.0.0.1:8140{METADATA_PATH}{INVOKE_PATH}"
        assert "WWW-Authenticate" in denied.headers["Access-Control-Expose-Headers"]
        assert (await owner.get(metadata_url)).json()["resource"] == (
            f"https://127.0.0.1:8140{INVOKE_PATH}"
        )


@pytest.fixture
async def legacy_grant(mcp_owner):
    owner, report_id = mcp_owner
    grant = await owner.post(
        ISSUER_PATH + "/grants", json={"report_ids": [report_id], "external_client_consent": True}
    )
    assert grant.status_code == 200
    return {"Authorization": f"Bearer {grant.json()['data']['token']}"}


async def test_rpc_tool_validation_returns_tool_error(mcp_owner):
    owner, report_id = mcp_owner
    resource = (await owner.get(METADATA_PATH + MCP_PATH)).json()["resource"]
    origin = str(owner.base_url).rstrip("/")
    token = await owner.post(
        ISSUER_PATH + "/oauth/token",
        data={
            "grant_type": origin + ISSUER_PATH + "/grants",
            "resource": resource,
            "report_ids": report_id,
            "external_client_consent": "true",
        },
        headers={"Origin": origin},
    )
    invalid = rpc_request("tools/call", "input-error", name="get_report_summary", arguments={})
    invalid["headers"].update(assert_oauth_token(token, resource))
    invalid_result = await owner.post(MCP_PATH, **invalid)
    assert invalid_result.status_code == 200
    envelope = invalid_result.json()
    assert envelope["id"] == "input-error" and "error" not in envelope
    assert envelope["result"]["content"] == [{"type": "text", "text": "工具参数无效"}]
    assert envelope["result"]["isError"] is True
    assert "structuredContent" not in envelope["result"]


async def test_rest_invoke_preserves_json_and_authentication_contract(mcp_owner, legacy_grant):
    owner, report_id = mcp_owner
    rest_call = {"tool": "get_report_summary", "arguments": {"report_id": report_id}}
    token = legacy_grant["Authorization"].removeprefix("Bearer ")
    claims = jwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    assert "aud" not in claims
    at_limit = json.dumps(rest_call).encode().ljust(BODY_LIMIT, b" ")
    accepted = await owner.post(
        INVOKE_PATH, content=at_limit, headers={**legacy_grant, "Content-Type": "application/json"}
    )
    assert accepted.status_code == 200
    assert accepted.json()["data"]["result"]["reportId"] == report_id
    assert_bearer_challenge(
        await owner.post(INVOKE_PATH, json=rest_call, headers=expired_credentials(legacy_grant)),
        invalid_token=True,
    )
    for audience in (None, "", "https://other.example" + INVOKE_PATH):
        invalid = jwt.encode(
            {**claims, "aud": audience}, settings.jwt_secret, algorithm=settings.jwt_algorithm
        )
        denied = await owner.post(
            INVOKE_PATH, json=rest_call, headers={"Authorization": f"Bearer {invalid}"}
        )
        assert denied.status_code == 401
    rpc = rpc_request("tools/call", name=rest_call["tool"], arguments=rest_call["arguments"])
    rpc["headers"].update(legacy_grant)
    assert (await owner.post(MCP_PATH, **rpc)).status_code == 401
    for auth, schema_status in ((legacy_grant, 422), ({}, 401)):
        invalid_json = await owner.post(
            INVOKE_PATH, content=b"{", headers={**auth, "Content-Type": "application/json"}
        )
        assert invalid_json.status_code == 422
        invalid_model = await owner.post(INVOKE_PATH, json={"tool": 1}, headers=auth)
        assert invalid_model.status_code == schema_status
        no_media_type = await owner.post(INVOKE_PATH, content=json.dumps(rest_call), headers=auth)
        assert no_media_type.status_code == schema_status

    grant_id = accepted.json()["data"]["grantId"]
    assert (await owner.delete(f"{ISSUER_PATH}/grants/{grant_id}")).status_code == 200
    revoked = await owner.post(INVOKE_PATH, json=rest_call, headers=legacy_grant)
    assert_bearer_challenge(revoked, invalid_token=True)


def s256_challenge(verifier):
    return urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")


def pkce_consent(report_id, client_id, resource, verifier):
    return {
        "report_ids": [report_id],
        "external_client_consent": True,
        "client_id": client_id,
        "resource": resource,
        "code_challenge_method": "S256",
        "code_challenge": s256_challenge(verifier),
    }


def html_tags(response):
    assert response.status_code == 200 and response.headers["Content-Type"].startswith("text/html")
    tags = []

    class Tags(HTMLParser):
        def handle_starttag(self, tag, attrs):
            tags.append((tag, dict(attrs)))

    Tags().feed(response.text)
    return tags


def form_post_url(response, tags):
    form = next(
        attrs for tag, attrs in tags
        if tag == "form" and attrs.get("method", "").lower() == "post"
    )
    return urljoin(str(response.url), form.get("action") or "")


@pytest.mark.parametrize(
    ("registered_origin", "callback_origin", "include_redirect"),
    [
        ("https://client.example", "https://client.example", True),
        ("http://127.0.0.1:8888", "http://127.0.0.1:41234", True),
        ("http://[::1]:8888", "http://[::1]:41234", False),
    ],
    ids=["web", "native-ipv4", "native-ipv6-without-token-redirect"],
)
async def test_standard_oauth_discovery_browser_consent_and_pkce_exchange(
    mcp_owner, jobs_db, monkeypatch,  # noqa: F811
    registered_origin, callback_origin, include_redirect,
):
    owner, report_id = mcp_owner
    app, _ = jobs_db
    client_id = "registered-mcp-client"
    registered = registered_origin + "/callback?source=mcp"
    redirect = callback_origin + "/callback?source=mcp"
    monkeypatch.setitem(
        app.state.mcp_origin.mcp_oauth_client_redirect_uris, client_id, [registered]
    )
    verifier = "standard-pkce-verifier-" * 3
    state = "example +/& state"
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url=owner.base_url) as caller,
        AsyncClient(transport=transport, base_url=owner.base_url) as browser,
    ):
        rpc = rpc_request(
            "tools/call", name="get_report_summary", arguments={"report_id": report_id}
        )
        challenge = await caller.post(MCP_PATH, **rpc)
        assert_bearer_challenge(challenge, invalid_token=False)
        metadata_url = re.search(
            r'resource_metadata="([^"]+)"', challenge.headers["WWW-Authenticate"]
        )[1]
        protected = (await caller.get(metadata_url)).json()
        (issuer,) = protected["authorization_servers"]
        parts = urlsplit(issuer)
        discovery_url = parts._replace(path=ISSUER_METADATA_PATH + parts.path).geturl()
        server = (await caller.get(discovery_url)).json()
        assert "authorization_code" in server["grant_types_supported"]
        resource = protected["resource"]
        params = {
            "client_id": client_id,
            "response_type": "code",
            "redirect_uri": redirect,
            "resource": resource,
            "state": state,
            "code_challenge": s256_challenge(verifier),
            "code_challenge_method": "S256",
        }
        authorize = server["authorization_endpoint"]
        address = urlsplit(redirect)
        for unregistered in (
            address._replace(netloc="localhost:41234"),
            address._replace(path="/different"),
            address._replace(query="source=other"),
        ):
            invalid = await browser.get(
                authorize, params={**params, "redirect_uri": unregistered.geturl()}
            )
            assert 400 <= invalid.status_code < 500 and "Location" not in invalid.headers

        login = await browser.get(authorize, params=params)
        login_tags = html_tags(login)
        login_inputs = {attrs["name"]: attrs for tag, attrs in login_tags if tag == "input"}
        assert login_inputs["password"]["type"] == "password"
        assert "email" in login_inputs
        assert login_inputs["decision"]["value"] == "login"
        assert not any(attrs.get("name") == "report_ids" for _, attrs in login_tags)
        origin = {"Origin": str(browser.base_url).rstrip("/")}
        login_url = form_post_url(login, login_tags)
        retry = await browser.post(
            login_url, headers=origin,
            data={"decision": "login", "email": "rpc-student@example.com", "password": "wrong"},
        )
        assert retry.status_code == 401 and 'name="password"' in retry.text
        assert "careerproof_access" not in browser.cookies
        sign_in = await browser.post(
            login_url,
            data={
                "decision": "login",
                "email": "rpc-student@example.com",
                "password": "jobs-test-password",
            },
            headers=origin,
        )
        assert sign_in.status_code == 303
        resume_url = urljoin(str(sign_in.url), sign_in.headers["Location"])
        assert urlsplit(resume_url)._replace(query="") == urlsplit(authorize)
        assert parse_qs(urlsplit(resume_url).query) == parse_qs(urlsplit(str(login.url)).query)
        page = await browser.get(resume_url)
        tags = html_tags(page)
        post_url = form_post_url(page, tags)
        assert any(
            tag == "input" and attrs.get("name") == "report_ids" and attrs.get("value") == report_id
            for tag, attrs in tags
        )
        decisions = {attrs.get("value") for _, attrs in tags if attrs.get("name") == "decision"}
        assert {"approve", "deny"} <= decisions
        approval = {"decision": "approve", "report_ids": report_id}
        cross_origin = await browser.post(
            post_url, data=approval, headers={"Origin": "https://unrelated.example"}
        )
        assert cross_origin.status_code == 403 and "Location" not in cross_origin.headers
        outside_scope = await browser.post(
            post_url, headers=origin,
            data={"decision": "approve", "report_ids": "00000000-0000-4000-8000-000000000000"},
        )
        failure = parse_qs(urlsplit(outside_scope.headers["Location"]).query)
        assert outside_scope.status_code == 303 and failure["error"] == ["access_denied"]
        assert "code" not in failure
        denied = await browser.post(post_url, data={"decision": "deny"}, headers=origin)
        assert denied.status_code == 303
        callback = urlsplit(denied.headers["Location"])
        assert callback._replace(query="") == urlsplit(redirect)._replace(query="")
        assert parse_qs(callback.query) == {
            "source": ["mcp"], "error": ["access_denied"], "state": [state]
        }

        approved = await browser.post(post_url, data=approval, headers=origin)
        assert approved.status_code == 303
        callback = urlsplit(approved.headers["Location"])
        assert callback._replace(query="") == urlsplit(redirect)._replace(query="")
        query = parse_qs(callback.query)
        (code,) = query.pop("code")
        assert query == {"source": ["mcp"], "state": [state]}
        exchange = {
            "grant_type": "authorization_code",
            "client_id": client_id,
            "resource": resource,
            "code": code,
            "code_verifier": verifier,
        }
        if include_redirect:
            exchange["redirect_uri"] = redirect
        token_endpoint = server["token_endpoint"]
        for change in (
            {"code_verifier": "x" * 43},
            {"client_id": "another-client"},
            {"redirect_uri": registered if registered != redirect else redirect + "-other"},
            {"grant_type": issuer + "/grants"},
        ):
            invalid = await caller.post(token_endpoint, data={**exchange, **change})
            assert invalid.status_code == 400 and "access_token" not in invalid.json()
        token = await caller.post(token_endpoint, data=exchange)
        rpc["headers"].update(assert_oauth_token(token, resource))
        result = await caller.post(MCP_PATH, **rpc)
        assert result.status_code == 200
        assert result.json()["result"]["structuredContent"]["result"]["reportId"] == report_id
        replay = await caller.post(token_endpoint, data=exchange)
        assert replay.status_code == 400 and replay.json()["error"] == "invalid_grant"


@pytest.mark.parametrize("confidential", [False, True], ids=["public", "client-secret-post"])
async def test_oauth_pkce_exchange_binds_client_and_consumes_code_once(
    mcp_owner, jobs_db, monkeypatch, confidential  # noqa: F811
):
    owner, report_id = mcp_owner
    app, _ = jobs_db
    client_id = "fixture-client"
    verifier = "fixture-verifier-" * 4
    resource = (await owner.get(METADATA_PATH + INVOKE_PATH)).json()["resource"]
    consent = pkce_consent(report_id, client_id, resource, verifier)
    if confidential:
        monkeypatch.setitem(
            app.state.mcp_origin.mcp_oauth_client_secrets, client_id, SecretStr("fixture-secret")
        )
    grant_url = str(owner.base_url).rstrip("/") + ISSUER_PATH + "/grants"
    plain = await owner.post(grant_url, json={**consent, "code_challenge_method": "plain"})
    assert plain.status_code == 422
    without_resource = {key: value for key, value in consent.items() if key != "resource"}
    missing = await owner.post(grant_url, json=without_resource)
    assert missing.status_code == 422
    unknown = await owner.post(
        grant_url, json={**consent, "resource": "https://other.example" + INVOKE_PATH}
    )
    assert unknown.status_code == 400
    authorization = await owner.post(grant_url, json=consent)
    assert authorization.status_code == 200
    data = authorization.json()["data"]
    assert "token" not in data and "access_token" not in data
    form = {
        "grant_type": grant_url,
        "resource": resource,
        "client_id": client_id,
        "code": data["code"],
        "code_verifier": verifier,
    }
    token_path = ISSUER_PATH + "/oauth/token"
    async with AsyncClient(transport=ASGITransport(app=app), base_url=owner.base_url) as caller:
        if confidential:
            for secret_fields in ({}, {"client_secret": "incorrect"}):
                denied = await caller.post(token_path, data={**form, **secret_fields})
                assert denied.status_code == 401 and denied.json()["error"] == "invalid_client"
            form["client_secret"] = "fixture-secret"
        other = (await caller.get(METADATA_PATH + MCP_PATH)).json()["resource"]
        wrong_target = await caller.post(token_path, data={**form, "resource": other})
        assert wrong_target.status_code == 400 and wrong_target.json()["error"] == "invalid_target"
        missing_proof = {key: value for key, value in form.items() if key != "code_verifier"}
        denied = await caller.post(token_path, data=missing_proof)
        assert denied.status_code == 400 and denied.json()["error"] == "invalid_grant"
        for changed in ({"code_verifier": "x" * 64}, {"client_id": "different-client"}):
            bad_form = {**form, **changed}
            if "client_id" in changed:
                bad_form.pop("client_secret", None)
            denied = await caller.post(token_path, data=bad_form)
            assert denied.status_code == 400 and denied.json()["error"] == "invalid_grant"
        first, second = await asyncio.gather(
            caller.post(token_path, data=form), caller.post(token_path, data=form)
        )
        assert sorted([first.status_code, second.status_code]) == [200, 400]
        token, reused = (first, second) if first.status_code == 200 else (second, first)
        assert reused.json()["error"] == "invalid_grant"
        auth = assert_oauth_token(token, resource)
        result = await caller.post(
            INVOKE_PATH,
            json={"tool": "get_report_summary", "arguments": {"report_id": report_id}},
            headers=auth,
        )
        assert result.status_code == 200
        assert result.json()["data"]["result"]["reportId"] == report_id
        rpc = rpc_request(
            "tools/call", name="get_report_summary", arguments={"report_id": report_id}
        )
        rpc["headers"].update(auth)
        assert (await caller.post(MCP_PATH, **rpc)).status_code == 401


async def test_oauth_confidential_client_can_exchange_with_basic_alone(
    mcp_owner, jobs_db, monkeypatch  # noqa: F811
):
    owner, report_id = mcp_owner
    app, _ = jobs_db
    client_id, secret = "fixture:client+one", "fixture secret+two"
    monkeypatch.setitem(app.state.mcp_origin.mcp_oauth_client_secrets, client_id, SecretStr(secret))
    resource = (await owner.get(METADATA_PATH + MCP_PATH)).json()["resource"]
    verifier = "fixture-basic-verifier-" * 3
    grant_url = str(owner.base_url).rstrip("/") + ISSUER_PATH + "/grants"
    authorization = await owner.post(
        grant_url, json=pkce_consent(report_id, client_id, resource, verifier)
    )
    assert authorization.status_code == 200
    form = {
        "grant_type": grant_url,
        "resource": resource,
        "code": authorization.json()["data"]["code"],
        "code_verifier": verifier,
    }
    token_path = ISSUER_PATH + "/oauth/token"
    basic = (quote_plus(client_id), quote_plus(secret))
    async with AsyncClient(transport=ASGITransport(app=app), base_url=owner.base_url) as caller:
        for malformed in ("Basic", "Basic !!!"):
            denied = await caller.post(token_path, data=form, headers={"Authorization": malformed})
            assert denied.status_code == 401 and denied.json()["error"] == "invalid_client"
            assert denied.headers["WWW-Authenticate"].split()[0].lower() == "basic"
        denied = await caller.post(token_path, data=form, auth=(basic[0], "incorrect"))
        assert denied.status_code == 401 and denied.json()["error"] == "invalid_client"
        assert denied.headers["WWW-Authenticate"].split()[0].lower() == "basic"
        dual = await caller.post(
            token_path, data={**form, "client_id": client_id, "client_secret": secret}, auth=basic
        )
        assert dual.status_code == 400 and dual.json()["error"] == "invalid_request"
        token = await caller.post(token_path, data=form, auth=basic)
        assert_oauth_token(token, resource)


def test_oauth_token_requires_form_and_supported_grant_type(client):
    path = ISSUER_PATH + "/oauth/token"
    wrong_type = client.post(path, json={"grant_type": "client_credentials"})
    assert wrong_type.status_code == 415 and wrong_type.json()["error"] == "invalid_request"
    unsupported = client.post(path, data={"grant_type": "password"})
    assert unsupported.status_code == 400
    assert unsupported.json()["error"] == "unsupported_grant_type"


@pytest.mark.parametrize(
    "body",
    [
        b"scope=selected_own_reports",
        b"scope=selected_own_reports&grant_type=",
        b"grant_type=first&grant_type=second",
        b"grant_type=&grant_type=password",
        b"grant_type=password&scope=&scope=",
    ],
)
def test_oauth_token_rejects_missing_grant_type_or_repeated_fields(client, body):
    response = client.post(
        ISSUER_PATH + "/oauth/token", content=body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == 400 and response.json()["error"] == "invalid_request"


def test_oauth_token_distinguishes_owner_and_client_authentication_errors(client):
    path = ISSUER_PATH + "/oauth/token"
    form = {
        "grant_type": API_ORIGIN + ISSUER_PATH + "/grants",
        "resource": API_ORIGIN + MCP_PATH,
        "report_ids": "00000000-0000-4000-8000-000000000000",
        "external_client_consent": "true",
    }
    expired = jwt.encode({"type": "access", "exp": 1}, settings.jwt_secret, settings.jwt_algorithm)
    for headers in ({}, {"Authorization": f"Bearer {expired}"}):
        response = client.post(path, data=form, headers=headers)
        assert response.status_code == 400
        assert response.json() == {"error": "invalid_grant"}
        assert "WWW-Authenticate" not in response.headers

    response = client.post(path, data=form, auth=("unknown-client", "wrong-secret"))
    assert response.status_code == 401
    assert response.json() == {"error": "invalid_client"}
    assert response.headers["WWW-Authenticate"] == 'Basic realm="mcp-tools"'


async def test_openapi_token_form_and_handler_agree_on_code_and_owner_consent(
    mcp_owner, jobs_db  # noqa: F811
):
    owner, report_id = mcp_owner
    app, _ = jobs_db
    path = ISSUER_PATH + "/oauth/token"
    op = app.openapi()["paths"][path]["post"]
    media = op["requestBody"]["content"]["application/x-www-form-urlencoded"]
    validator_class = pytest.importorskip("jsonschema").Draft202012Validator
    schema = media["schema"]
    assert "oneOf" in schema
    validator_class.check_schema(schema)
    validator = validator_class(schema)

    origin = str(owner.base_url).rstrip("/")
    resource = origin + INVOKE_PATH
    verifier = "schema-pkce-verifier-" * 3
    consent = pkce_consent(report_id, "schema-client", resource, verifier)
    grant_path = ISSUER_PATH + "/grants"
    authorized = await owner.post(grant_path, json=consent)
    assert authorized.status_code == 200
    base = {"grant_type": origin + grant_path, "resource": resource}
    redeem = {
        **base,
        "client_id": consent["client_id"],
        "code": authorized.json()["data"]["code"],
        "code_verifier": verifier,
    }
    direct = {**base, "report_ids": [report_id], "external_client_consent": True}
    for form, valid in [
        (base, False),
        ({**redeem, **direct}, False),
        ({**direct, "grant_type": "authorization_code"}, False),
        (direct, True),
        (redeem, True),
    ]:
        assert validator.is_valid(form) == valid, form
        wire = form.copy()
        if "report_ids" in wire:
            assert media["encoding"]["report_ids"]["explode"] is False
            wire["report_ids"] = ",".join(wire["report_ids"])
        result = await owner.post(path, data=wire, headers={"Origin": origin})
        if valid:
            assert_oauth_token(result, resource)
        else:
            assert result.status_code == 400 and result.json()["error"] == "invalid_request"


def test_mcp_openapi_and_handler_accept_the_same_request_and_notification_bodies(client):
    validator_class = pytest.importorskip("jsonschema").Draft202012Validator
    op = client.app.openapi()["paths"][MCP_PATH]["post"]
    schema = op["requestBody"]["content"]["application/json"]["schema"]
    validator_class.check_schema(schema)
    validator = validator_class(schema)
    listing = rpc_request("tools/list")
    headers = listing["headers"]
    request = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    notification = {"jsonrpc": "2.0", "method": "notifications/initialized"}
    invalid_capabilities = {"_meta": {VERSION_KEY: VERSION, CAPABILITIES_KEY: []}}
    for body, sent_headers, status in [
        (listing["json"], headers, 200),
        (request, headers, 400),
        ({**request, "params": {}}, headers, 400),
        ({**request, "params": {"_meta": {VERSION_KEY: VERSION}}}, headers, 400),
        ({**request, "params": {"_meta": {CAPABILITIES_KEY: {}}}}, headers, 400),
        ({**request, "params": invalid_capabilities}, headers, 400),
        (notification, {}, 202),
        ({**notification, "params": {}}, {}, 202),
        ({**notification, "id": None}, {}, 400),
        ({**notification, "params": []}, {}, 400),
    ]:
        assert validator.is_valid(body) == (status < 300), body
        assert client.post(MCP_PATH, json=body, headers=sent_headers).status_code == status, body


def test_openapi_describes_mcp_discovery_and_rpc_wire_contracts(client):
    schema = client.app.openapi()
    models = schema["components"]["schemas"]
    paths = schema["paths"]
    discovery = paths[f"{MCP_PATH}/discover"]["get"]
    assert discovery["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/DiscoveryDocument",
    }
    document = models["DiscoveryDocument"]
    assert set(document["required"]) == {"protocolVersion", "transport", "capabilities", "tools"}
    assert document["properties"]["protocolVersion"]["const"] == VERSION
    assert document["properties"]["transport"]["const"] == "streamable-http-stateless"
    tools = client.get(f"{MCP_PATH}/discover").json()["tools"]
    assert document["properties"]["tools"]["examples"] == [tools]
    tool = models["DiscoveryTool"]
    assert set(tool["required"]) == {"name", "description", "inputSchema", "annotations"}
    assert tool["properties"]["name"]["enum"] == [item["name"] for item in tools]
    assert tool["properties"]["inputSchema"]["type"] == "object"
    for name, expected in {
        "DiscoveryCapabilities": {"statelessCore": True, "readOnlyOnly": True},
        "ToolAnnotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    }.items():
        properties = models[name]["properties"]
        assert {key: value["const"] for key, value in properties.items()} == expected
        assert set(models[name]["required"]) == expected.keys()

    rpc = paths[MCP_PATH]["post"]
    body = rpc["requestBody"]["content"]["application/json"]
    assert rpc["requestBody"]["required"] is True
    assert body["schema"]["required"] == ["jsonrpc", "method"]
    assert body["schema"]["properties"]["id"]["type"] == ["string", "integer"]
    assert "id" not in body["examples"]["notification"]["value"]
    parameters = {param["name"]: param for param in rpc["parameters"]}
    assert parameters.keys() == {"MCP-Protocol-Version", "Mcp-Method", "Mcp-Name"}
    for parameter in parameters.values():
        assert parameter["required"] is False
        assert "with an id" in parameter["description"]
    assert "tools/call" in parameters["Mcp-Name"]["description"]
    headers = {key: parameters[key]["example"] for key in ("MCP-Protocol-Version", "Mcp-Method")}
    listed = client.post(MCP_PATH, json=body["examples"]["listTools"]["value"], headers=headers)
    assert listed.status_code == 200
    assert listed.json()["result"]["tools"] == tools
    assert rpc["security"] == [{}, {"HTTPBearer": []}]
    assert "HTTPBearer" in schema["components"]["securitySchemes"]

    responses = rpc["responses"]
    assert "content" not in responses["202"]
    assert responses["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/McpSuccessResponse",
    }
    success = models["McpSuccessResponse"]
    assert set(success["required"]) == {"jsonrpc", "id", "result"}
    assert success["properties"]["jsonrpc"]["const"] == "2.0"
    assert {item["type"] for item in success["properties"]["id"]["anyOf"]} == {"string", "integer"}
    result_models = {
        "McpDiscoverResult": {"supportedVersions", "capabilities"},
        "McpToolListResult": {"tools"},
        "McpToolCallResult": {"content"},
    }
    assert {item["$ref"] for item in success["properties"]["result"]["anyOf"]} == {
        f"#/components/schemas/{name}" for name in result_models
    }
    for name, fields in result_models.items():
        assert fields <= set(models[name]["required"])
    call_model = models["McpToolCallResult"]
    assert {"isError", "structuredContent"} <= call_model["properties"].keys()
    assert "structuredContent" not in call_model["required"]
    assert {"ttlMs", "cacheScope", "_meta", "resultType"} <= set(
        models["McpToolListResult"]["required"]
    )
    assert models["McpResultMetadata"]["required"] == ["io.modelcontextprotocol/serverInfo"]
    assert set(models["McpToolExport"]["required"]) == {"result", "boundary", "grantId"}

    for status in ("400", "401", "403", "404", "413", "429"):
        assert responses[status]["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/McpErrorResponse",
        }
    assert any(
        item["$ref"] == "#/components/schemas/McpErrorResponse"
        for item in responses["503"]["content"]["application/json"]["schema"]["anyOf"]
    )
    assert "WWW-Authenticate" in responses["401"]["headers"]
    invoke_401 = paths[INVOKE_PATH]["post"]["responses"]["401"]
    assert invoke_401["headers"] == responses["401"]["headers"]
    assert "$ref" in invoke_401["content"]["application/json"]["schema"]
    assert "413" in paths[INVOKE_PATH]["post"]["responses"]
    assert "application/json" in paths[INVOKE_PATH]["post"]["requestBody"]["content"]
    token_op = paths[ISSUER_PATH + "/oauth/token"]["post"]
    assert any(
        {name: []} in token_op["security"]
        for name, scheme in schema["components"]["securitySchemes"].items()
        if scheme["type"] == "http" and scheme["scheme"].lower() == "basic"
    )
    assert set(token_op["requestBody"]["content"]) == {"application/x-www-form-urlencoded"}
    token_form = token_op["requestBody"]["content"]["application/x-www-form-urlencoded"]["schema"]
    assert "resource" in token_form["required"]
    assert "resource" in models["PkceGrant"]["required"]
    for status in ("400", "401", "403", "413", "415"):
        assert "application/json" in token_op["responses"][status]["content"]
    assert "WWW-Authenticate" in token_op["responses"]["401"]["headers"]
    error = models["McpErrorResponse"]
    assert set(error["required"]) == {"jsonrpc", "error"}
    assert {item["type"] for item in error["properties"]["id"]["anyOf"]} == {
        "string",
        "integer",
    }
    assert set(models["McpErrorDetail"]["required"]) == {"code", "message"}
    parse_error = responses["400"]["content"]["application/json"]["examples"]["parseError"]["value"]
    assert "id" not in parse_error
    assert parse_error == client.post(MCP_PATH, content=b"{").json()


def test_export_openapi_writes_and_checks_snapshot(tmp_path, capsys):
    destination = tmp_path / "contracts" / "openapi-3.1.json"
    args = ["--output", str(destination)]

    assert export_openapi_contract.main([*args, "--check"]) == 1
    assert "missing snapshot" in capsys.readouterr().err
    assert not destination.exists()

    assert export_openapi_contract.main(args) == 0
    generated = destination.read_bytes()
    assert generated.endswith(b"\n")
    assert b"\r" not in generated
    schema = json.loads(generated)
    assert schema["openapi"].startswith("3.1.")
    rpc = schema["paths"][f"{settings.api_v1_prefix}/mcp"]["post"]
    example = rpc["responses"]["400"]["content"]["application/json"]["examples"]["parseError"]
    assert example["value"] == {
        "jsonrpc": "2.0",
        "error": {"code": -32700, "message": "Parse error"},
    }
    assert "Authorization: Bearer <token>" in rpc["description"]
    assert "application/json" in rpc["requestBody"]["content"]
    assert (
        "authorization_servers"
        in schema["components"]["schemas"]["ProtectedResourceMetadata"]["required"]
    )
    assert hashlib.sha256(generated).hexdigest() in capsys.readouterr().out
    assert export_openapi_contract.main([*args, "--check"]) == 0

    changed = generated.replace(b"\n", b"\r\n")
    destination.write_bytes(changed)
    assert export_openapi_contract.main([*args, "--check"]) == 1
    output = capsys.readouterr()
    assert "drift at line 1" in output.err
    assert hashlib.sha256(changed).hexdigest() in output.out
    assert destination.read_bytes() == changed
