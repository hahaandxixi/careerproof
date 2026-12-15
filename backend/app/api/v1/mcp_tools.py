"""MCP bridge endpoints: explicit scope grants, bearer-only read calls and revocation."""

import re
import secrets
from base64 import b64decode, urlsafe_b64encode
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from html import escape
from ipaddress import ip_address
from typing import Literal
from urllib.parse import parse_qs, unquote_plus, urlencode, urlsplit
from uuid import UUID

import jwt
from fastapi import APIRouter, Depends, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.security import HTTPAuthorizationCredentials
from fastapi.security.http import HTTPBase
from pydantic import AnyHttpUrl, BaseModel, Field, SecretStr, ValidationError, field_validator
from pydantic_settings import BaseSettings
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import bearer, get_current_user
from app.api.v1.auth import login
from app.core.config import Settings, settings
from app.core.database import get_session
from app.core.exceptions import AppError
from app.core.security import decode_token
from app.models.analysis import AnalysisTask, MatchReport
from app.models.audit import AuditLog
from app.models.enums import UserRole
from app.models.identity import User
from app.models.recruitment import Job
from app.repositories.users import UserRepository
from app.schemas.auth import LoginRequest
from app.schemas.common import ApiResponse, success
from app.schemas.mcp_tools import ExportGrant, ToolInvocation
from app.services.mcp_tools import audit, invoke_tool, issue_grant, owned_report

router = APIRouter(prefix="/mcp-tools", tags=["mcp-tools"])
PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource"
_MAX_BODY_BYTES = 256 * 1024
_SCOPE = "selected_own_reports"
_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
_CONSENT_HEADERS = {
    **_NO_STORE,
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
}
_CLIENT_AUTH = HTTPBase(scheme="basic", scheme_name="OAuthClientBasic", auto_error=False)
CHALLENGE_HEADERS = {
    "WWW-Authenticate": {
        "description": "Bearer challenge with the protected resource metadata URL.",
        "schema": {"type": "string"},
    }
}


class McpOriginSettings(BaseSettings):
    model_config = Settings.model_config

    public_api_origin: AnyHttpUrl | None = None
    # Exact API authorities (host and optional port) accepted from a reverse proxy.
    allowed_hosts: list[str] = []
    mcp_oauth_client_secrets: dict[str, SecretStr] = {}
    # Pre-registered browser clients, keyed by their OAuth client_id.
    mcp_oauth_client_redirect_uris: dict[str, list[str]] = {}

    @field_validator("mcp_oauth_client_redirect_uris")
    @classmethod
    def validate_redirect_uris(cls, clients: dict[str, list[str]]) -> dict[str, list[str]]:
        for uris in clients.values():
            for uri in uris:
                url = urlsplit(uri)
                if (
                    not url.hostname or url.port == 0 or url.username is not None or "#" in uri
                    or "\\" in uri or any(c.isspace() or ord(c) < 32 for c in uri)
                    or not (
                        url.scheme == "https"
                        or url.scheme == "http" and _is_loopback_host(url.hostname)
                    )
                    or {"state", "code", "error", "iss"} & parse_qs(url.query, True).keys()
                ):
                    raise ValueError("Expected an HTTPS or loopback callback with no OAuth fields")
        return clients

    @field_validator("public_api_origin")
    @classmethod
    def require_origin(cls, url: AnyHttpUrl | None) -> AnyHttpUrl | None:
        if url and (
            url.username is not None
            or url.password is not None
            or url.path not in (None, "/")
            or url.query is not None
            or url.fragment is not None
        ):
            raise ValueError("PUBLIC_API_ORIGIN must contain only the scheme and authority")
        return url


def _is_loopback_host(host: str) -> bool:
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


def canonical_api_origin(request: Request) -> str:
    """Advertise HTTPS unless development explicitly pins an HTTP loopback origin."""
    config = request.app.state.mcp_origin
    if config.public_api_origin:
        url = urlsplit(str(config.public_api_origin))
        if (
            url.scheme == "http"
            and settings.app_env == "development"
            and _is_loopback_host(url.hostname)
        ):
            return f"http://{url.netloc}"
        return f"https://{url.netloc}"

    scheme = request.scope["scheme"]
    server = request.scope.get("server")
    allowed = {host.lower() for host in config.allowed_hosts if host}
    authority = ""
    if server:
        host, port = server
        authority = f"[{host}]" if ":" in host and not host.startswith("[") else host.lower()
        if port not in (None, 443 if scheme == "https" else 80):
            authority = f"{authority}:{port}"
        allowed.add(authority)
    else:
        allowed.update(("localhost", "127.0.0.1", "[::1]", "test", "testserver"))

    host = request.headers.get("host", "").lower()
    if host in allowed:
        authority = host
    forwarded_host = request.headers.get("x-forwarded-host", "").lower()
    forwarded_proto = request.headers.get("x-forwarded-proto")
    if forwarded_host in allowed and forwarded_proto in ("http", "https"):
        authority = forwarded_host
    if not authority:
        raise AppError("Public API origin is not configured", status_code=503)
    return f"https://{authority}"


async def read_mcp_body(request: Request) -> bytearray:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _MAX_BODY_BYTES:
            raise AppError("Request body exceeds 256 KiB", status_code=413)
        body.extend(chunk)
    return body


def bearer_challenge(request: Request, *, invalid_token: bool = False) -> dict[str, str]:
    metadata = f"{canonical_api_origin(request)}{PROTECTED_RESOURCE_METADATA_PATH}"
    challenge = f'Bearer resource_metadata="{metadata}{request.scope["path"]}"'
    if invalid_token:
        challenge += ', error="invalid_token"'
    return {"WWW-Authenticate": challenge}


def _is_tool_resource(request: Request, resource: str | None) -> bool:
    origin = canonical_api_origin(request)
    return any(
        resource == origin + request.app.url_path_for(name) for name in ("mcp_rpc", "invoke")
    )


def _decode_grant(request: Request, token: str, legacy_rest: bool) -> dict:
    algorithms = [settings.jwt_algorithm]
    if legacy_rest:
        # Original REST grants have no audience and do not depend on a configured public URI.
        try:
            claims = jwt.decode(token, settings.jwt_secret, algorithms=algorithms)
        except jwt.InvalidAudienceError:
            pass  # Audience-bearing tokens must pass the endpoint check below.
        else:
            if "aud" in claims:
                raise jwt.InvalidAudienceError("Empty audience")
            return claims

    endpoint = request.app.url_path_for("invoke" if legacy_rest else "mcp_rpc")
    return jwt.decode(
        token, settings.jwt_secret, algorithms=algorithms,
        audience=canonical_api_origin(request) + endpoint,
        options={"require": ["aud"], "strict_aud": True},
    )


async def read_identity(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None,
    session: AsyncSession,
    *,
    legacy_rest: bool = False,
):
    try:
        if not credentials:
            raise AppError("A dedicated read-only bearer token is required", status_code=401)
        claims = _decode_grant(request, credentials.credentials, legacy_rest)
        if claims.get("type") != "mcp_readonly":
            raise AppError("Read-only credentials are invalid", status_code=401)
        user = await UserRepository(session).get(UUID(claims["sub"]))
        if (
            not user
            or not user.is_active
            or user.role != UserRole.STUDENT
            or not isinstance(claims.get("reports"), list)
            or not isinstance(claims.get("jti"), str)
        ):
            raise AppError("Read-only credentials are invalid", status_code=401)
        return user, claims
    except (AppError, jwt.PyJWTError, ValueError, KeyError):
        await audit(session, None, "mcp.auth_denied", None, {"status": "rejected"})
        raise AppError("Read-only credentials are invalid or expired", status_code=401) from None


class PkceGrant(ExportGrant):
    resource: str
    client_id: str = Field(min_length=1, max_length=255)
    code_challenge_method: Literal["S256"]
    code_challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


class AuthorizationRequest(BaseModel):
    response_type: Literal["code"]
    client_id: str = Field(min_length=1, max_length=255)
    redirect_uri: str
    resource: str
    scope: Literal["selected_own_reports"] = _SCOPE
    state: str | None = None
    code_challenge_method: Literal["S256"]
    code_challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


class TokenForm(BaseModel):
    grant_type: str
    resource: str
    scope: str | None = None
    client_id: str | None = Field(default=None, min_length=1, max_length=255)
    client_secret: SecretStr | None = None
    code: str | None = None
    code_verifier: str | None = None
    redirect_uri: str | None = None
    report_ids: list[UUID] = Field(default_factory=list, max_length=20)
    external_client_consent: bool = False


def _token_form_schema() -> dict:
    schema = TokenForm.model_json_schema()
    private_grant = {"type": "string", "pattern": r"^https?://.+/grants$"}
    schema["properties"]["grant_type"]["anyOf"] = [{"const": "authorization_code"}, private_grant]
    schema["properties"]["scope"] = {"const": _SCOPE}
    schema["oneOf"] = [
        {
            "title": "Redeem a single-use S256 code",
            "required": ["code", "code_verifier"],
            "properties": {
                "code": {"type": "string", "minLength": 1},
                "code_verifier": {"type": "string", "pattern": r"^[A-Za-z0-9._~-]{43,128}$"},
                "report_ids": False,
                "external_client_consent": False,
            },
        },
        {
            "title": "Authorize selected reports as their owner",
            "required": ["report_ids", "external_client_consent"],
            "properties": {
                "grant_type": private_grant,
                "report_ids": {"minItems": 1},
                "external_client_consent": {"const": True},
                "code": False,
                "code_verifier": False,
                "redirect_uri": False,
            },
        },
    ]
    return schema


class TokenResponse(BaseModel):
    access_token: str
    token_type: Literal["Bearer"]
    expires_in: int
    scope: Literal["selected_own_reports"]


class OAuthErrorResponse(BaseModel):
    error: str


def _grant_type(request: Request) -> str:
    return canonical_api_origin(request) + str(request.app.url_path_for("grant"))


@router.post(
    "/grants", responses={400: {"model": OAuthErrorResponse, "description": "Unknown resource."}}
)
async def grant(
    payload: PkceGrant | ExportGrant,
    request: Request,
    response: Response,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    response.headers.update(_NO_STORE)
    if not isinstance(payload, PkceGrant):
        return success(await issue_grant(session, user, payload))

    if user.role != UserRole.STUDENT or not payload.external_client_consent:
        raise AppError("Explicit student consent is required", status_code=403)
    if not _is_tool_resource(request, payload.resource):
        return _oauth_error("invalid_target")
    code = await _issue_code(session, user, payload, _grant_type(request))
    return success({"code": code})


async def _issue_code(
    session: AsyncSession, user: User, payload: PkceGrant, grant_type: str,
    redirect_uri: str | None = None,
) -> str:
    for report_id in set(payload.report_ids):
        await owned_report(session, report_id, user)
    code = secrets.token_urlsafe(32)
    await audit(
        session, user.id, "mcp.oauth.code", sha256(code.encode()).hexdigest(),
        {
            "grantType": grant_type,
            "clientId": payload.client_id,
            "redirectUri": redirect_uri,
            "resource": payload.resource,
            "codeChallenge": payload.code_challenge,
            "reportIds": [str(report_id) for report_id in payload.report_ids],
            "expiresAt": (datetime.now(UTC) + timedelta(minutes=5)).isoformat(),
        },
    )
    return code


def _oauth_error(error: str, status: int = 400) -> JSONResponse:
    headers = _NO_STORE
    if error == "invalid_client":
        headers = {**headers, "WWW-Authenticate": 'Basic realm="mcp-tools"'}
    return JSONResponse({"error": error}, status_code=status, headers=headers)


def _authorization_redirect(uri: str, state: str | None, **fields: str) -> RedirectResponse:
    if state is not None:
        fields["state"] = state
    separator = "&" if "?" in uri else "?"
    return RedirectResponse(uri + separator + urlencode(fields), status_code=303, headers=_NO_STORE)


def _loopback_callback(uri: str) -> tuple[str, str] | None:
    # RFC 8252 §7.3 permits native apps to choose a port at launch. Compare every
    # other character exactly, including the numeric IP, path and registered query.
    match = re.fullmatch(
        r"http://(\[[0-9a-fA-F:.]+\]|[0-9.]+)(?::([0-9]{1,5}))?([/?][^#]*)?", uri
    )
    if not match:
        return None
    host, port, suffix = match.groups()
    if not _is_loopback_host(host.strip("[]")) or (port and not 1 <= int(port) <= 65535):
        return None
    return host, suffix or ""


def _authorization_request(request: Request) -> AuthorizationRequest | Response:
    query = request.query_params
    if len(query) != len(query.multi_items()) or not query.get("redirect_uri"):
        return _oauth_error("invalid_request")
    redirect_uri = query["redirect_uri"]
    registered = request.app.state.mcp_origin.mcp_oauth_client_redirect_uris.get(
        query.get("client_id"), ()
    )
    if redirect_uri not in registered:
        native = _loopback_callback(redirect_uri)
        if native is None or all(_loopback_callback(uri) != native for uri in registered):
            return _oauth_error("invalid_request")

    def reject(error: str) -> RedirectResponse:
        return _authorization_redirect(redirect_uri, query.get("state"), error=error)

    if "response_type" in query and query["response_type"] != "code":
        return reject("unsupported_response_type")
    if query.get("scope", _SCOPE) != _SCOPE:
        return reject("invalid_scope")
    if not _is_tool_resource(request, query.get("resource")):
        return reject("invalid_target")
    try:
        return AuthorizationRequest.model_validate(dict(query))
    except ValidationError:
        return reject("invalid_request")


def _consent_page(content: str) -> HTMLResponse:
    return HTMLResponse(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
        '<title>CareerProof 报告授权</title><main><h1>授权读取报告</h1>'
        + content + "</main></html>", headers=_CONSENT_HEADERS,
    )


def _login_page(error: str = "", status: int = 200) -> HTMLResponse:
    message = f'<p role="alert">{escape(error)}</p>' if error else ""
    page = _consent_page(
        "<p>登录 CareerProof 学生账号后，可选择要授权的报告。</p>"
        f'{message}<form method="post"><input type="hidden" name="decision" value="login">'
        '<p><label>邮箱 <input type="email" name="email" autocomplete="username" '
        'required></label></p><p><label>密码 <input type="password" name="password" '
        'autocomplete="current-password" required></label></p>'
        '<button type="submit">登录并选择报告</button></form>'
    )
    page.status_code = status
    return page


async def _login_and_resume(
    request: Request, session: AsyncSession, fields: dict[str, list[str]]
) -> Response:
    if len(fields.get("email", [])) != 1 or len(fields.get("password", [])) != 1:
        return _oauth_error("invalid_request")
    try:
        credentials = LoginRequest(email=fields["email"][0], password=fields["password"][0])
    except ValidationError:
        return _login_page("请填写有效的邮箱和密码。", 400)
    # Set the normal host-only session cookies on the issuer, then review consent in a GET.
    location = request.app.url_path_for("oauth_authorize") + "?" + request.url.query
    resume = RedirectResponse(location, status_code=303, headers=_NO_STORE)
    try:
        await login(credentials, request, resume, session)
    except AppError as exc:
        page = _login_page(exc.message, exc.status_code)
        if exc.headers:
            page.headers.update(exc.headers)
        return page
    return resume


async def _select_reports(
    session: AsyncSession, user: User, authorization: AuthorizationRequest
) -> HTMLResponse:
    reports = await session.execute(
        select(MatchReport.id, Job.title, MatchReport.created_at)
        .join(AnalysisTask, MatchReport.analysis_task_id == AnalysisTask.id)
        .join(Job, MatchReport.job_id == Job.id)
        .where(AnalysisTask.created_by == user.id)
        .order_by(MatchReport.created_at.desc(), MatchReport.id)
    )
    choices = "".join(
        f'<p><label><input type="checkbox" name="report_ids" value="{report_id}"> '
        f'{escape(title)} · {created:%Y-%m-%d %H:%M} · {report_id}</label></p>'
        for report_id, title, created in reports
    )
    approve = '<button name="decision" value="approve">授权读取所选报告</button>'
    return _consent_page(
        f"<p>当前账号：{escape(user.email)}</p>"
        f"<p>客户端 <b>{escape(authorization.client_id)}</b> 请求读取你的报告。"
        "请选择 1 至 20 份报告。授权有效期为 10 分钟。</p>"
        '<form method="post">'
        + (choices + approve if choices else "<p>当前账号没有可授权的报告。</p>")
        + '<button name="decision" value="deny">拒绝</button></form>'
    )


def _same_origin_consent(request: Request) -> bool:
    origins = request.headers.getlist("origin")
    if origins:
        return origins == [canonical_api_origin(request)]
    return request.headers.getlist("sec-fetch-site") == ["same-origin"]


def _authorization_parameters() -> list[dict]:
    schema = AuthorizationRequest.model_json_schema()
    return [
        {"name": key, "in": "query", "required": key in schema["required"], "schema": field}
        for key, field in schema["properties"].items()
    ]


@router.get(
    "/oauth/authorize", response_class=HTMLResponse,
    openapi_extra={"parameters": _authorization_parameters(), "security": [{}]},
    responses={
        303: {"description": "OAuth response at the registered redirect URI."},
        400: {
            "description": "Invalid client or redirect URI.",
            "content": {"application/json": {"schema": OAuthErrorResponse.model_json_schema()}},
        },
    },
)
@router.post("/oauth/authorize", include_in_schema=False)
async def oauth_authorize(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    session: AsyncSession = Depends(get_session),
):
    """Review a registered client's S256 request, then allow or deny selected report access."""
    authorization = _authorization_request(request)
    if isinstance(authorization, Response):
        return authorization
    is_review = request.method == "GET"
    fields = {}
    if not is_review:
        if not _same_origin_consent(request):
            return _oauth_error("invalid_request", 403)
        fields = await _read_oauth_form(request)
        if isinstance(fields, Response):
            return fields
        if fields.get("decision") == ["login"]:
            return await _login_and_resume(request, session, fields)
    try:
        user = await get_current_user(request, credentials, session)
    except AppError as exc:
        if not is_review or exc.status_code != 401:
            raise
        return _login_page()

    callback = authorization.redirect_uri
    state = authorization.state
    if user.role != UserRole.STUDENT:
        return _authorization_redirect(callback, state, error="access_denied")
    if is_review:
        return await _select_reports(session, user, authorization)
    if fields.get("decision") == ["deny"]:
        return _authorization_redirect(callback, state, error="access_denied")
    if fields.get("decision") != ["approve"]:
        return _oauth_error("invalid_request")
    try:
        consent = PkceGrant(
            report_ids=fields.get("report_ids", []), external_client_consent=True,
            client_id=authorization.client_id, resource=authorization.resource,
            code_challenge_method=authorization.code_challenge_method,
            code_challenge=authorization.code_challenge,
        )
        code = await _issue_code(session, user, consent, "authorization_code", callback)
    except ValidationError:
        return _oauth_error("invalid_request")
    except AppError as exc:
        if exc.status_code in (403, 404):
            return _authorization_redirect(callback, state, error="access_denied")
        raise
    return _authorization_redirect(callback, state, code=code)


async def _read_oauth_form(request: Request) -> dict[str, list[str]] | JSONResponse:
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type != "application/x-www-form-urlencoded":
        return _oauth_error("invalid_request", 415)
    try:
        body = await read_mcp_body(request)
        return parse_qs(body.decode(), keep_blank_values=True, errors="strict")
    except ValueError:
        return _oauth_error("invalid_request")
    except AppError as exc:
        return _oauth_error("invalid_request", exc.status_code)


def _authenticate_client(
    form: TokenForm, authorization: HTTPAuthorizationCredentials | None,
    client_secrets: dict[str, SecretStr],
) -> str | None | JSONResponse:
    client_id, secret = form.client_id, form.client_secret
    if authorization and authorization.scheme.lower() == "basic":
        if secret is not None:
            return _oauth_error("invalid_request")
        try:
            pair = b64decode(authorization.credentials, validate=True).decode("ascii")
            encoded_id, encoded_secret = pair.split(":", 1)
            basic_id = unquote_plus(encoded_id, errors="strict")
            secret = SecretStr(unquote_plus(encoded_secret, errors="strict"))
        except ValueError:
            return _oauth_error("invalid_client", 401)
        if client_id is not None and client_id != basic_id:
            return _oauth_error("invalid_request")
        client_id = basic_id
    elif authorization and authorization.scheme.lower() != "bearer":
        return _oauth_error("invalid_client", 401)

    configured = client_secrets.get(client_id)
    if configured is None and secret is None:
        return client_id
    if (
        configured is None
        or secret is None
        or not secrets.compare_digest(
            configured.get_secret_value().encode(), secret.get_secret_value().encode()
        )
    ):
        return _oauth_error("invalid_client", 401)
    return client_id


async def _redeem_code(
    session: AsyncSession, form: TokenForm, client_id: str | None
) -> dict | JSONResponse:
    verifier = form.code_verifier or ""
    if not re.fullmatch(r"[A-Za-z0-9._~-]{43,128}", verifier):
        return _oauth_error("invalid_grant")
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    pending = await session.scalar(
        select(AuditLog).where(
            AuditLog.resource_id == sha256(form.code.encode()).hexdigest(),
            AuditLog.action == "mcp.oauth.code",
        )
    )
    if (
        not pending
        or pending.details["grantType"] != form.grant_type
        or pending.details["clientId"] != client_id
        or not secrets.compare_digest(pending.details["codeChallenge"], challenge)
    ):
        return _oauth_error("invalid_grant")
    # OAuth 2.1 clients can omit redirect_uri. Check the exact approved callback
    # when a standard client supplies it. Private codes never involve a redirect.
    if (
        form.grant_type == "authorization_code"
        and form.redirect_uri is not None
        and form.redirect_uri != pending.details["redirectUri"]
    ):
        return _oauth_error("invalid_grant")
    if pending.details.get("resource") != form.resource:
        return _oauth_error("invalid_target")
    # Consume exactly once in the same transaction as the audited grant issuance.
    consumed = await session.scalar(
        update(AuditLog)
        .where(AuditLog.id == pending.id, AuditLog.action == "mcp.oauth.code")
        .values(action="mcp.oauth.exchanged")
        .returning(AuditLog.id)
    )
    if not consumed or datetime.fromisoformat(pending.details["expiresAt"]) <= datetime.now(UTC):
        return _oauth_error("invalid_grant")
    owner = await session.get(User, pending.actor_id) if pending.actor_id else None
    if not owner or not owner.is_active:
        return _oauth_error("invalid_grant")
    approved = ExportGrant(report_ids=pending.details["reportIds"], external_client_consent=True)
    return await issue_grant(session, owner, approved)


@router.post(
    "/oauth/token",
    response_model=TokenResponse,
    responses={
        400: {"model": OAuthErrorResponse, "description": "Invalid OAuth request or grant."},
        401: {
            "model": OAuthErrorResponse,
            "description": "Client authentication failed.",
            "headers": {
                "WWW-Authenticate": {
                    "description": "Basic challenge for invalid client credentials.",
                    "schema": {"type": "string"},
                }
            },
        },
        403: {"model": OAuthErrorResponse, "description": "Browser origin not allowed."},
        413: {"model": OAuthErrorResponse, "description": "Request body exceeds 256 KiB."},
        415: {"model": OAuthErrorResponse, "description": "Form encoding required."},
    },
    openapi_extra={
        "security": [{}],  # A PKCE exchange can be completed without a login bearer.
        "requestBody": {
            "required": True,
            "content": {
                "application/x-www-form-urlencoded": {
                    "schema": _token_form_schema(),
                    "encoding": {"report_ids": {"style": "form", "explode": False}},
                },
            },
        },
    },
)
async def oauth_token(
    request: Request,
    response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    authorization: HTTPAuthorizationCredentials | None = Depends(_CLIENT_AUTH),
    session: AsyncSession = Depends(get_session),
):
    """Exchange a client-bound S256 code or issue a grant with explicit owner consent.

    Send the canonical URI of the approved tool endpoint as resource and multiple report UUIDs
    in a single comma-separated report_ids form field. Confidential clients authenticate with
    HTTP Basic or client_secret_post.
    """
    parameters = await _read_oauth_form(request)
    if isinstance(parameters, Response):
        return parameters
    if any(len(values) != 1 for values in parameters.values()):
        return _oauth_error("invalid_request")
    # RFC 6749 §3.2 treats an empty value as omitted, after checking for duplicates.
    fields = {key: value for key, (value,) in parameters.items() if value != ""}
    if "report_ids" in fields:
        fields["report_ids"] = fields["report_ids"].split(",")

    if "grant_type" not in fields:
        return _oauth_error("invalid_request")
    if fields["grant_type"] not in ("authorization_code", _grant_type(request)):
        return _oauth_error("unsupported_grant_type")
    if "scope" in fields and fields["scope"] != _SCOPE:
        return _oauth_error("invalid_scope")
    if not _is_tool_resource(request, fields.get("resource")):
        return _oauth_error("invalid_target")
    try:
        form = TokenForm.model_validate(fields)
    except ValidationError:
        return _oauth_error("invalid_request")
    if len(request.headers.getlist("authorization")) > 1:
        return _oauth_error("invalid_request")
    if "authorization" in request.headers and authorization is None:
        return _oauth_error("invalid_client", 401)
    client_id = _authenticate_client(
        form, authorization, request.app.state.mcp_origin.mcp_oauth_client_secrets
    )
    if isinstance(client_id, JSONResponse):
        return client_id

    try:
        if form.code is not None:
            if form.report_ids or "external_client_consent" in fields:
                return _oauth_error("invalid_request")
            result = await _redeem_code(session, form, client_id)
            if isinstance(result, JSONResponse):
                return result
        else:
            if (
                form.grant_type == "authorization_code"
                or form.code_verifier is not None or form.redirect_uri is not None
                or not form.report_ids
            ):
                return _oauth_error("invalid_request")
            if credentials is None and request.cookies.get("careerproof_access"):
                origin = request.headers.get("origin")
                if origin is None:
                    if request.headers.get("sec-fetch-site") != "same-origin":
                        return _oauth_error("invalid_grant", 403)
                elif origin not in (canonical_api_origin(request), *settings.frontend_origins):
                    return _oauth_error("invalid_grant", 403)
            owner = await get_current_user(request, credentials, session)
            grant_request = ExportGrant(
                report_ids=form.report_ids, external_client_consent=form.external_client_consent
            )
            result = await issue_grant(session, owner, grant_request)
    except AppError as exc:
        if exc.status_code in (401, 403, 404):
            return _oauth_error("invalid_grant")
        raise
    response.headers.update(_NO_STORE)
    lifetime = datetime.fromisoformat(result["expiresAt"]) - datetime.now(UTC)
    # Keep the audited grant id, scope and expiry issued by the shared REST grant service.
    claims = decode_token(result["token"], "mcp_readonly")
    access_token = jwt.encode(
        {**claims, "aud": form.resource}, settings.jwt_secret, algorithm=settings.jwt_algorithm
    )
    return TokenResponse(
        access_token=access_token, token_type="Bearer",
        expires_in=max(0, int(lifetime.total_seconds())), scope=_SCOPE,
    )


@router.delete("/grants/{grant_id}")
async def revoke(
    grant_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    grant = await session.scalar(
        select(AuditLog)
        .where(
            AuditLog.actor_id == user.id,
            AuditLog.resource_id == str(grant_id),
            AuditLog.action == "mcp.grant",
        )
        .with_for_update()
    )
    if not grant:
        raise AppError("只读授权不存在或无权撤销", status_code=404)
    await audit(session, user.id, "mcp.revoke", str(grant_id), {"status": "revoked"})
    return success({"revoked": True})


async def challenged_identity(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    session: AsyncSession = Depends(get_session),
):
    # Both initial authentication and the tool's later revocation check can deny the grant.
    try:
        yield await read_identity(request, credentials, session, legacy_rest=True)
    except AppError as exc:
        if exc.status_code == 401:
            challenge = bearer_challenge(request, invalid_token=credentials is not None)
            exc.headers = {**(exc.headers or {}), **challenge}
        raise


async def _invocation(request: Request) -> ToolInvocation | RequestValidationError:
    body = await read_mcp_body(request)
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if not body:
        return RequestValidationError(
            [{"loc": ("body",), "msg": "Field required", "type": "missing"}]
        )
    if not (
        media_type == "application/json"
        or media_type.startswith("application/") and media_type.endswith("+json")
    ):
        return RequestValidationError(
            [{"loc": ("body",), "msg": "Expected a JSON request body", "type": "model_type"}]
        )
    try:
        return ToolInvocation.model_validate_json(body)
    except ValidationError as exc:
        errors = exc.errors(include_input=False)
        failure = RequestValidationError([{**err, "loc": ("body", *err["loc"])} for err in errors])
        # FastAPI rejects malformed JSON before authentication, then checks model fields
        # after resolving dependencies. Keep that order for requests within the byte limit.
        if any(err["type"] == "json_invalid" for err in errors):
            raise failure from exc
        return failure


@router.post(
    "/invoke",
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": ToolInvocation.model_json_schema()}},
        },
    },
    responses={
        401: {
            "model": ApiResponse[dict],
            "description": "A valid read-only bearer grant is required.",
            "headers": CHALLENGE_HEADERS,
        },
        413: {"model": ApiResponse[dict], "description": "Request body exceeds 256 KiB."},
        422: {"model": ApiResponse[dict], "description": "Invalid invocation or tool arguments."},
    },
)
async def invoke(
    request: ToolInvocation | RequestValidationError = Depends(_invocation),
    identity=Depends(challenged_identity, scope="function"),
    session: AsyncSession = Depends(get_session),
):
    if isinstance(request, RequestValidationError):
        raise request
    user, claims = identity
    return success(await invoke_tool(session, user, claims, request))
