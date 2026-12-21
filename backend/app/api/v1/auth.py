from uuid import UUID

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.database import get_session
from app.core.exceptions import AppError
from app.core.security import decode_token, session_version_matches
from app.core.trace_middleware import apply_logout_clear_site_data
from app.repositories.users import UserRepository
from app.schemas.auth import (
    AuthData,
    LoginRequest,
    RefreshData,
    RegisterRequest,
    RegistrationData,
    RejoinRequest,
    SessionStatusData,
    UserView,
)
from app.schemas.common import ApiResponse, success
from app.schemas.enterprises import EnterpriseEnrollment, JoinPreview
from app.services.auth import (
    AuthService,
    IssuedTokens,
    access_cookie_max_age,
    refresh_cookie_max_age,
)
from app.services.identity_keys import session_identity
from app.services.join_codes import JoinCodeService
from app.services.login_limit import LoginLimiter, canonical_source

router = APIRouter()


def _set_auth_cookies(response: Response, tokens: IssuedTokens) -> None:
    common = {
        "httponly": True,
        "secure": settings.app_env == "production",
        "samesite": "lax",
        "path": "/",
    }
    response.headers["Cache-Control"] = "private, no-store"
    response.set_cookie(
        "careerproof_access",
        tokens.access_token,
        max_age=access_cookie_max_age(),
        **common,
    )
    response.set_cookie(
        "careerproof_refresh",
        tokens.refresh_token,
        max_age=refresh_cookie_max_age(),
        **common,
    )


def _auth_data(tokens: IssuedTokens) -> AuthData:
    return AuthData(
        user=UserView.model_validate(tokens.user),
        access_token_expires_in=access_cookie_max_age(),
    )


@router.post("/register", response_model=ApiResponse[RegistrationData], status_code=201,
             response_model_exclude_none=True)
async def register(
    payload: RegisterRequest,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[RegistrationData]:
    # Bound the expensive password hash per source before touching Argon2. The
    # guard is optional so an ASGI app built without create_app() still works.
    limiter = getattr(request.app.state, "registration_limit", None)
    if limiter is not None:
        limiter.admit(canonical_source(request.client.host if request.client else None))
    tokens = await AuthService(session).register(payload)
    _set_auth_cookies(response, tokens)
    return success(RegistrationData(
        **_auth_data(tokens).model_dump(), identity_key=tokens.identity_key,
    ), message="registered")


async def _admit_login(session, request, payload):
    try:
        return await LoginLimiter(session).admit(
            str(payload.email), request.client.host if request.client else None,
        )
    except SQLAlchemyError as exc:
        await session.rollback()
        raise AppError("登录服务暂不可用，请稍后重试", code=5033, status_code=503) from exc


@router.post("/rejoin/preview", response_model=ApiResponse[JoinPreview])
async def preview_rejoin(
    payload: RejoinRequest, request: Request, response: Response,
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[JoinPreview]:
    await _admit_login(session, request, payload)
    user = await AuthService(session).verify_account(payload)
    response.headers["Cache-Control"] = "private, no-store"
    return success(await JoinCodeService(session).preview(payload.code, user, rejoining=True))


@router.post("/rejoin", response_model=ApiResponse[EnterpriseEnrollment])
async def rejoin(
    payload: RejoinRequest, request: Request, response: Response,
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[EnterpriseEnrollment]:
    """Re-enroll after suspension with a fresh join code. Never issue a login session."""
    pair = await _admit_login(session, request, payload)
    user = await AuthService(session).verify_account(payload)
    response.headers["Cache-Control"] = "private, no-store"
    return success(await JoinCodeService(session).join(
        payload.code, user, rejoining=True, admitted_pair_key=pair,
    ))


@router.post("/login", response_model=ApiResponse[AuthData])
async def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[AuthData]:
    pair = await _admit_login(session, request, payload)
    tokens = await AuthService(session).login(payload, admitted_pair_key=pair)
    _set_auth_cookies(response, tokens)
    return success(_auth_data(tokens), message="authenticated")


@router.post("/refresh", response_model=ApiResponse[RefreshData])
async def refresh(
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[RefreshData]:
    refresh_token = request.cookies.get("careerproof_refresh")
    if not refresh_token:
        raise AppError("缺少刷新凭证", code=4018, status_code=401)
    tokens = await AuthService(session).refresh(refresh_token)
    _set_auth_cookies(response, tokens)
    return success(RefreshData(access_token_expires_in=access_cookie_max_age()))


@router.post("/logout", response_model=ApiResponse[dict])
async def logout(
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[dict]:
    await AuthService(session).revoke(request.cookies.get("careerproof_refresh"))
    response.delete_cookie("careerproof_access", path="/")
    response.delete_cookie("careerproof_refresh", path="/")
    apply_logout_clear_site_data(response)
    return success({}, message="logged out")


@router.get("/session", response_model=ApiResponse[SessionStatusData])
async def session_status(
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[SessionStatusData]:
    """Read-only cookie session probe that avoids 401 console noise on public pages."""
    response.headers["Cache-Control"] = "private, no-store"
    has_refresh = bool(request.cookies.get("careerproof_refresh"))
    token = request.cookies.get("careerproof_access")
    if not token:
        return success(SessionStatusData(authenticated=False, has_refresh_session=has_refresh))
    try:
        payload = decode_token(token, "access")
        user_id = UUID(payload["sub"])
    except (AppError, KeyError, ValueError):
        return success(SessionStatusData(authenticated=False, has_refresh_session=has_refresh))
    user = await UserRepository(session).get(user_id)
    if not user or not user.is_active or not session_version_matches(payload, user.version):
        return success(SessionStatusData(authenticated=False, has_refresh_session=has_refresh))
    try:
        await session_identity(session, user, payload)
    except AppError:
        return success(SessionStatusData(authenticated=False, has_refresh_session=False))
    return success(
        SessionStatusData(
            authenticated=True,
            has_refresh_session=has_refresh,
            user=UserView.model_validate(user),
        )
    )
