"""Stateless HTTP discovery and invocation for CareerProof's read-only MCP tools."""

import base64
import json
from typing import Any, Literal, NotRequired, TypedDict

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import bearer
from app.api.v1.mcp_tools import (
    CHALLENGE_HEADERS,
    PROTECTED_RESOURCE_METADATA_PATH,
    bearer_challenge,
    canonical_api_origin,
    read_identity,
    read_mcp_body,
)
from app.core.config import settings
from app.core.database import get_session
from app.core.exceptions import AppError
from app.schemas.common import ApiResponse
from app.schemas.mcp_tools import ToolInvocation
from app.services.mcp_tools import TOOLS, invoke_tool

McpProtocolVersion = Literal["2026-07-28"]
McpToolName = Literal["get_report_summary", "search_evidence", "compare_reports"]
_PROTOCOL_VERSION: McpProtocolVersion = "2026-07-28"
_VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities"
_ISSUER_METADATA_PATH = "/.well-known/oauth-authorization-server"
_TOOL_DESCRIPTIONS: dict[McpToolName, str] = {
    "get_report_summary": "Read a redacted summary of an authorized report.",
    "search_evidence": "Search saved excerpts from an authorized report.",
    "compare_reports": "Compare authorized reports for the same person and job.",
}


class ToolAnnotations(BaseModel):
    readOnlyHint: Literal[True]
    destructiveHint: Literal[False]
    openWorldHint: Literal[False]


class DiscoveryTool(BaseModel):
    name: McpToolName
    description: str
    inputSchema: dict[str, Any] = Field(description="JSON Schema for the tool's arguments.")
    annotations: ToolAnnotations


def _list_tools() -> list[DiscoveryTool]:
    return [
        DiscoveryTool(
            name=name,
            description=description,
            inputSchema=TOOLS[name].model_json_schema(),
            annotations=ToolAnnotations(
                readOnlyHint=True, destructiveHint=False, openWorldHint=False
            ),
        )
        for name, description in _TOOL_DESCRIPTIONS.items()
    ]


class DiscoveryCapabilities(BaseModel):
    statelessCore: Literal[True]
    readOnlyOnly: Literal[True]


class DiscoveryDocument(BaseModel):
    protocolVersion: McpProtocolVersion
    transport: Literal["streamable-http-stateless"]
    capabilities: DiscoveryCapabilities
    tools: list[DiscoveryTool] = Field(
        examples=[[tool.model_dump() for tool in _list_tools()]],
    )


class McpServerInfo(BaseModel):
    name: Literal["CareerProof"]
    version: str


class McpToolsCapability(BaseModel):
    listChanged: Literal[False]


class McpCapabilities(BaseModel):
    tools: McpToolsCapability


class McpResultMetadata(BaseModel):
    server_info: McpServerInfo = Field(alias="io.modelcontextprotocol/serverInfo")


class McpCompletedResult(BaseModel):
    resultType: Literal["complete"]
    meta: McpResultMetadata = Field(alias="_meta")


class McpPublicResult(McpCompletedResult):
    protocolVersion: McpProtocolVersion
    ttlMs: Literal[0]
    cacheScope: Literal["public"]


class McpDiscoverResult(McpPublicResult):
    supportedVersions: list[McpProtocolVersion]
    capabilities: McpCapabilities


class McpToolListResult(McpPublicResult):
    tools: list[DiscoveryTool]


class McpTextContent(BaseModel):
    type: Literal["text"]
    text: str


class McpToolExport(BaseModel):
    result: dict[str, Any]
    boundary: str
    grantId: str


class McpToolCallResult(McpCompletedResult):
    content: list[McpTextContent]
    structuredContent: McpToolExport | None = Field(
        default=None, description="Report export returned by a successful call."
    )
    isError: bool = Field(default=False, description="True for a tool execution error.")


class McpSuccessResponse(BaseModel):
    jsonrpc: Literal["2.0"]
    id: str | int
    result: McpDiscoverResult | McpToolListResult | McpToolCallResult


class McpVersionErrorData(TypedDict):
    supported: list[McpProtocolVersion]
    requested: str


class McpErrorDetail(TypedDict):
    code: int
    message: str
    data: NotRequired[McpVersionErrorData]


class McpErrorResponse(TypedDict):
    jsonrpc: Literal["2.0"]
    id: NotRequired[str | int]
    error: McpErrorDetail


class ProtectedResourceMetadata(TypedDict):
    resource: str
    authorization_servers: list[str]
    bearer_methods_supported: list[Literal["header"]]


class AuthorizationServerMetadata(TypedDict):
    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    response_types_supported: list[Literal["code"]]
    grant_types_supported: list[str]
    scopes_supported: list[str]
    bearer_methods_supported: list[Literal["header"]]
    code_challenge_methods_supported: list[Literal["S256"]]
    token_endpoint_auth_methods_supported: list[
        Literal["none", "client_secret_post", "client_secret_basic"]
    ]
    grant_issuance: str


_RPC_BODY_SCHEMA = {
    "type": "object",
    "required": ["jsonrpc", "method"],
    "properties": {
        "jsonrpc": {"const": "2.0"},
        "id": {"type": ["string", "integer"]},
        "method": {"type": "string", "minLength": 1},
        "params": {"type": "object"},
    },
    "oneOf": [
        {
            "title": "Request",
            "required": ["id", "params"],
            "properties": {
                "method": {"enum": ["server/discover", "tools/list", "tools/call"]},
                "params": {
                    "required": ["_meta"],
                    "properties": {
                        "_meta": {
                            "type": "object",
                            "required": [_VERSION_KEY, _CAPABILITIES_KEY],
                            "properties": {
                                _VERSION_KEY: {"const": _PROTOCOL_VERSION},
                                _CAPABILITIES_KEY: {"type": "object"},
                            },
                        }
                    },
                },
            },
            "if": {"properties": {"method": {"const": "tools/call"}}},
            "then": {
                "properties": {
                    "params": {
                        "required": ["name"],
                        "properties": {
                            "name": {"enum": list(TOOLS)},
                            "arguments": {"type": "object"},
                        },
                    }
                }
            },
        },
        {"title": "Notification", "not": {"required": ["id"]}},
    ],
}


async def mcp_discover() -> DiscoveryDocument:
    """List public schemas for the stateless read-only MCP tools."""
    return DiscoveryDocument(
        protocolVersion=_PROTOCOL_VERSION,
        transport="streamable-http-stateless",
        capabilities=DiscoveryCapabilities(statelessCore=True, readOnlyOnly=True),
        tools=_list_tools(),
    )


def _rpc_error(
    request_id: str | int | None,
    code: int,
    message: str,
    status_code: int,
    *,
    data: McpVersionErrorData | None = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    error: McpErrorDetail = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    payload: McpErrorResponse = {"jsonrpc": "2.0", "error": error}
    if request_id is not None:
        payload["id"] = request_id
    return JSONResponse(payload, status_code=status_code, headers=headers)


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"Invalid JSON constant: {value}")


def _readable_id(payload: dict) -> str | int | None:
    request_id = payload.get("id")
    if type(request_id) is int:
        return request_id
    if isinstance(request_id, str):
        try:
            request_id.encode("utf-8")
        except UnicodeEncodeError:
            return None
        return request_id
    return None


def _single_routing_header(request: Request, name: str) -> str | None:
    values = request.headers.getlist(name)
    return values[0] if len(values) == 1 else None


def _name_header_matches(header: str | None, name: object) -> bool:
    if not header:
        return False
    prefix = "=?base64?"
    suffix = "?="
    if header.startswith(prefix) and header.endswith(suffix):
        encoded = header.removeprefix(prefix).removesuffix(suffix)
        try:
            header = base64.b64decode(encoded, validate=True).decode("utf-8")
        except ValueError:
            return False
    return header == name


async def _call_tool(
    request: Request, session: AsyncSession, request_id: str | int, params: dict
) -> dict | JSONResponse:
    try:
        invocation = ToolInvocation(tool=params.get("name"), arguments=params.get("arguments", {}))
    except ValidationError:
        return _rpc_error(request_id, -32602, "Invalid params", 400)
    if invocation.tool not in TOOLS:
        return _rpc_error(request_id, -32602, "Unknown read-only tool", 400)

    credentials = await bearer(request)
    if credentials is None:
        return _rpc_error(
            request_id,
            -32000,
            "Read-only bearer token required",
            401,
            headers=bearer_challenge(request),
        )
    try:
        user, claims = await read_identity(request, credentials, session)
        export = await invoke_tool(session, user, claims, invocation)
    except AppError as exc:
        if exc.status_code == 422:
            return {"content": [{"type": "text", "text": exc.message}], "isError": True}
        return _rpc_error(
            request_id,
            -32000,
            exc.message,
            exc.status_code,
            headers=(
                bearer_challenge(request, invalid_token=True) if exc.status_code == 401 else None
            ),
        )
    return {
        "content": [{"type": "text", "text": json.dumps(export, ensure_ascii=False)}],
        "structuredContent": export,
    }


async def mcp_rpc(request: Request, session: AsyncSession = Depends(get_session)) -> Response:
    """Send one stateless JSON-RPC 2.0 request using MCP protocol version 2026-07-28.

    Discovery and listing are public. For `tools/call`, send a dedicated read-only
    report grant as `Authorization: Bearer <token>`. Session cookies and account
    access tokens cannot authorize tool calls. Request bodies may contain at most 256 KiB.
    Invalid arguments for an authenticated tool call produce an HTTP 200 result with
    `isError: true` and a text explanation.
    Requests with an id require MCP-Protocol-Version and Mcp-Method, plus Mcp-Name for
    `tools/call`. In params._meta, include the matching protocol version and an object
    under `io.modelcontextprotocol/clientCapabilities`, which may be empty.
    Use `server/discover` for version discovery. Notifications receive an empty HTTP 202.
    """
    origin = request.headers.get("origin")
    if (
        origin is not None
        and origin not in settings.frontend_origins
        and origin != canonical_api_origin(request)
    ):
        return _rpc_error(None, -32000, "Origin not allowed", 403)
    try:
        body = await read_mcp_body(request)
    except AppError as exc:
        return _rpc_error(None, -32600, exc.message, exc.status_code)
    try:
        payload = json.loads(body.decode("utf-8"), parse_constant=_reject_json_constant)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError, RecursionError):
        return _rpc_error(None, -32700, "Parse error", 400)

    if not isinstance(payload, dict):
        return _rpc_error(None, -32600, "Invalid Request", 400)
    request_id = _readable_id(payload)
    method = payload.get("method")
    params = payload.get("params", {})
    if (
        payload.get("jsonrpc") != "2.0"
        or not isinstance(method, str)
        or not method
        or not isinstance(params, dict)
        or ("id" in payload and request_id is None)
    ):
        return _rpc_error(request_id, -32600, "Invalid Request", 400)
    if "id" not in payload:
        return Response(status_code=202)

    meta = params.get("_meta", {})
    if not isinstance(meta, dict):
        return _rpc_error(request_id, -32600, "Invalid Request", 400)
    version_header = _single_routing_header(request, "MCP-Protocol-Version")
    method_header = _single_routing_header(request, "Mcp-Method")
    name_header = _single_routing_header(request, "Mcp-Name")
    version = meta.get(_VERSION_KEY)
    if (
        not version_header
        or version_header != version
        or method_header != method
        or (method == "tools/call" and not _name_header_matches(name_header, params.get("name")))
    ):
        return _rpc_error(request_id, -32020, "Header mismatch", 400)
    if version != _PROTOCOL_VERSION:
        return _rpc_error(
            request_id,
            -32022,
            "Unsupported protocol version",
            400,
            data={"supported": [_PROTOCOL_VERSION], "requested": version},
        )
    if not isinstance(meta.get(_CAPABILITIES_KEY), dict):
        return _rpc_error(request_id, -32602, f"{_CAPABILITIES_KEY} must be an object", 400)
    if method not in {"server/discover", "tools/list", "tools/call"}:
        return _rpc_error(request_id, -32601, "Method not found", 404)

    server_info = {"name": "CareerProof", "version": request.app.version}
    capabilities = {"tools": {"listChanged": False}}
    if method == "server/discover":
        result = {
            "protocolVersion": _PROTOCOL_VERSION,
            "supportedVersions": [_PROTOCOL_VERSION],
            "capabilities": capabilities,
        }
    elif method == "tools/list":
        result = {
            "protocolVersion": _PROTOCOL_VERSION,
            "tools": [tool.model_dump() for tool in _list_tools()],
        }
    else:
        result = await _call_tool(request, session, request_id, params)
        if isinstance(result, JSONResponse):
            return result
    result["resultType"] = "complete"
    result["_meta"] = {"io.modelcontextprotocol/serverInfo": server_info}
    if method in {"server/discover", "tools/list"}:
        result.update(ttlMs=0, cacheScope="public")
    return JSONResponse({"jsonrpc": "2.0", "id": request_id, "result": result})


def add_mcp_parse_error_example(schema: dict, rpc_path: str) -> None:
    media = schema["paths"][rpc_path]["post"]["responses"]["400"]["content"]["application/json"]
    media.setdefault("examples", {})["parseError"] = {
        "value": McpErrorResponse(jsonrpc="2.0", error={"code": -32700, "message": "Parse error"}),
    }


def create_mcp_router(api_prefix: str) -> APIRouter:
    router = APIRouter(tags=["mcp"])
    rpc_path = f"{api_prefix}/mcp"
    issuer_path = f"{api_prefix}/mcp-tools"
    invoke_path = f"{issuer_path}/invoke"
    router.add_api_route(
        f"{rpc_path}/discover",
        mcp_discover,
        methods=["GET"],
        response_model=DiscoveryDocument,
    )
    router.add_api_route(
        rpc_path,
        mcp_rpc,
        methods=["POST"],
        # Document the raw JSONResponse while keeping parsing and 202 handling in mcp_rpc.
        response_model=McpSuccessResponse,
        responses={
            202: {"description": "Notification accepted. The response body is empty."},
            400: {
                "model": McpErrorResponse,
                "description": "Parse error, invalid JSON-RPC request, parameters, or headers.",
            },
            401: {
                "model": McpErrorResponse,
                "description": "A valid read-only bearer grant is required for tools/call.",
                "headers": CHALLENGE_HEADERS,
            },
            403: {"model": McpErrorResponse, "description": "Origin not allowed."},
            404: {
                "model": McpErrorResponse,
                "description": "Method not found or report outside the grant.",
            },
            413: {"model": McpErrorResponse, "description": "Request body exceeds 256 KiB."},
            429: {"model": McpErrorResponse, "description": "The grant call limit was reached."},
            503: {
                "model": McpErrorResponse | ApiResponse[dict[str, Any]],
                "description": "The tool is unavailable or the MCP public origin is unconfigured.",
            },
        },
        openapi_extra={
            "security": [{}, {"HTTPBearer": []}],
            "parameters": [
                {
                    "name": "MCP-Protocol-Version",
                    "in": "header",
                    "required": False,
                    "description": (
                        f"Send exactly once with an id. Must match params._meta[{_VERSION_KEY!r}]."
                    ),
                    "schema": {"type": "string"},
                    "example": _PROTOCOL_VERSION,
                },
                {
                    "name": "Mcp-Method",
                    "in": "header",
                    "required": False,
                    "description": "Send exactly once with an id. Must match the JSON-RPC method.",
                    "schema": {"type": "string"},
                    "example": "tools/list",
                },
                {
                    "name": "Mcp-Name",
                    "in": "header",
                    "required": False,
                    "description": (
                        "Send exactly once for tools/call requests with an id. Must match "
                        "params.name after decoding an optional =?base64?...?= UTF-8 value."
                    ),
                    "schema": {"type": "string"},
                },
            ],
            "requestBody": {
                "required": True,
                "content": {
                    "application/json": {
                        "schema": _RPC_BODY_SCHEMA,
                        "examples": {
                            "listTools": {
                                "value": {
                                    "jsonrpc": "2.0",
                                    "id": 1,
                                    "method": "tools/list",
                                    "params": {
                                        "_meta": {
                                            _VERSION_KEY: _PROTOCOL_VERSION,
                                            _CAPABILITIES_KEY: {},
                                        }
                                    },
                                }
                            },
                            "notification": {
                                "value": {"jsonrpc": "2.0", "method": "notifications/initialized"}
                            },
                        },
                    }
                },
            },
        },
    )

    def resource_metadata(origin: str, resource_path: str) -> ProtectedResourceMetadata:
        return {
            "resource": f"{origin}{resource_path}",
            "authorization_servers": [f"{origin}{issuer_path}"],
            "bearer_methods_supported": ["header"],
        }

    resource_errors = {400: {"model": ApiResponse[dict], "description": "Unknown MCP resource."}}

    @router.get(
        PROTECTED_RESOURCE_METADATA_PATH,
        responses={
            **resource_errors,
            404: {"model": ApiResponse[dict], "description": "No origin-wide protected resource."},
        },
    )
    async def default_protected_resource(
        request: Request, resource: str | None = None
    ) -> ProtectedResourceMetadata:
        """Select an MCP protected resource by exact endpoint path or canonical URL."""
        if resource is None:
            raise AppError("No origin-wide protected resource", status_code=404)
        origin = canonical_api_origin(request)
        for path in (rpc_path, invoke_path):
            if resource in (path, origin + path):
                return resource_metadata(origin, path)
        raise AppError("Unknown MCP resource", status_code=400)

    @router.get(PROTECTED_RESOURCE_METADATA_PATH + invoke_path, responses=resource_errors)
    @router.get(PROTECTED_RESOURCE_METADATA_PATH + rpc_path, responses=resource_errors)
    async def oauth_protected_resource(
        request: Request, resource: str | None = None
    ) -> ProtectedResourceMetadata:
        """Describe the one protected API endpoint named in the well-known path."""
        origin = canonical_api_origin(request)
        path = rpc_path if request.scope["path"].endswith(rpc_path) else invoke_path
        if resource is not None and resource not in (path, origin + path):
            raise AppError("Unknown MCP resource", status_code=400)
        return resource_metadata(origin, path)

    @router.get(_ISSUER_METADATA_PATH)
    @router.get(_ISSUER_METADATA_PATH + issuer_path)
    @router.get("/.well-known/openid-configuration" + issuer_path)
    @router.get(issuer_path)
    async def oauth_authorization_server(request: Request) -> AuthorizationServerMetadata:
        """Discover browser authorization and token exchange for read-only report grants."""
        origin = canonical_api_origin(request)
        scoped_issuer = origin + issuer_path
        root_metadata = request.scope["path"].endswith(_ISSUER_METADATA_PATH)
        return {
            "issuer": origin if root_metadata else scoped_issuer,
            "authorization_endpoint": f"{scoped_issuer}/oauth/authorize",
            "token_endpoint": f"{scoped_issuer}/oauth/token",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", f"{scoped_issuer}/grants"],
            "scopes_supported": ["selected_own_reports"],
            "bearer_methods_supported": ["header"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": [
                "none", "client_secret_post", "client_secret_basic"
            ],
            "grant_issuance": (
                "For the private grant, the signed-in student approves report_ids "
                "with external_client_consent=true. "
                "To issue a code, POST these fields, the canonical protected endpoint URI as "
                "resource, client_id, code_challenge_method=S256 and code_challenge as JSON "
                "to the grant type URI. At the token endpoint, POST "
                "application/x-www-form-urlencoded with grant_type set to that URI, the same "
                "resource, code and code_verifier. "
                "Public clients include client_id in the form. Confidential clients authenticate "
                "with HTTP Basic or with client_id and client_secret in the form. "
                "A signed-in student can also submit grant_type, resource, a single "
                "comma-separated report_ids field and external_client_consent=true directly "
                "at the token endpoint using an account bearer token or a signed-in browser "
                "session with an approved Origin. "
                "The access token has the selected_own_reports scope."
            ),
        }

    return router
