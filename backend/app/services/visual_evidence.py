"""Owner-scoped screenshot observations and local review, isolated from grades."""

import asyncio
import asyncio as _asyncio
import hashlib
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import Path
from time import monotonic
from types import SimpleNamespace
from uuid import UUID

import httpx
from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import ValidationError
from sqlalchemy import select

from app.agents.contracts import overclaim_flags
from app.agents.evidence_workflow import _model_semaphore
from app.agents.provider import ProviderInputBudgetError, _redact_external_value
from app.agents.vision_provider import VISION_PROMPT_VERSION, get_vision_provider
from app.core.config import settings
from app.core.exceptions import AppError
from app.models.analysis import AiUsageLog, AnalysisTask
from app.models.enums import TaskStatus, UserRole
from app.models.identity import StudentProfile, User
from app.models.portfolio import Project, ProjectVersion
from app.schemas.visual import VisualResponse, VisualReviewView
from app.services import analysis as _analysis_service
from app.services.budget.usage import (
    _daily_ai_budget,
    _log_interrupted_booking,
    record_interrupted_usage,
)
from app.tools.credential_redaction import redact_credential_values
from app.tools.storage import LocalStorage


async def owned_image(session, version_id, user):
    if user.role != UserRole.STUDENT:
        raise AppError("图片材料不存在或无权访问", code=4043, status_code=404)
    row = await session.scalar(
        select(ProjectVersion)
        .join(Project)
        .join(StudentProfile, StudentProfile.id == Project.student_id)
        .join(User, User.id == StudentProfile.user_id)
        .where(
            ProjectVersion.id == UUID(str(version_id)),
            StudentProfile.user_id == user.id,
            User.is_active.is_(True),
            User.role == UserRole.STUDENT,
        )
        .execution_options(populate_existing=True)
    )
    if not row:
        raise AppError("图片材料不存在或无权访问", code=4043, status_code=404)
    suffix = Path(row.original_filename or "").suffix.lower()
    if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".bmp"}:
        raise AppError("视觉观察仅支持单张图片作品；PDF请先使用本地OCR", code=4227, status_code=422)
    return row


def verified_image_bytes(row):
    """Cached observations must still refer to an available, unchanged original."""
    try:
        raw = LocalStorage(settings.storage_base_dir).resolve(row.archive_storage_key).read_bytes()
    except OSError as exc:
        raise AppError("图片原文件不可读取，请重新上传", code=4096, status_code=409) from exc
    if len(raw) > 10 * 1024 * 1024 or hashlib.sha256(raw).hexdigest() != row.content_hash:
        raise AppError("图片与保存版本不一致，请重新上传", code=4096, status_code=409)
    return raw


def safe_png(row):
    raw = verified_image_bytes(row)
    try:
        with Image.open(BytesIO(raw)) as image:
            if image.width * image.height > settings.ocr_max_image_pixels:
                raise AppError("图片像素过大，请压缩后重试", code=4026, status_code=413)
            # Re-encode without EXIF/comments. Pixel content is NOT automatically anonymized.
            normalized = ImageOps.exif_transpose(image).convert("RGB")
            normalized.thumbnail((1280, 1280))
            output = BytesIO()
            normalized.save(output, format="PNG")
            return output.getvalue()
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError) as exc:
        raise AppError("图片无法读取", code=4024, status_code=422) from exc


def view(task):
    saved = task.input_snapshot
    created = task.created_at
    if created.tzinfo is None:
        created = created.replace(tzinfo=UTC)
    observations = None
    completed = task.status == TaskStatus.COMPLETED
    failure_kind = saved.get("failureKind")
    if completed:
        try:
            observations = validate_observations(saved.get("observations"))
        except (ValueError, KeyError, TypeError):
            # Validate legacy cache/read paths too; never export rejected model
            # text or silently rewrite the original persisted observation.
            completed = False
            failure_kind = "saved_invalid_output"
    return VisualReviewView(
        id=task.id,
        project_version_id=saved["projectVersionId"],
        source_hash=saved["sourceHash"],
        status="completed" if completed else "unavailable",
        model=saved.get("model"),
        failure_kind=failure_kind,
        prompt_version=saved["promptVersion"],
        observations=observations,
        usage=saved.get("usage"),
        review_status=saved.get("reviewStatus", "pending"),
        reviewer_note=saved.get("reviewerNote", ""),
        reviewed_at=saved.get("reviewedAt"),
        created_at=created,
    )


async def source_checked_view(task, row):
    """Read projection only: historical snapshots and reviews remain unchanged."""
    saved = view(task)
    if saved.status != "completed":
        return saved
    try:
        if saved.source_hash != row.content_hash:
            raise ValueError("Saved visual source hash differs from its material version")
        await asyncio.to_thread(verified_image_bytes, row)
    except (AppError, ValueError):
        return saved.model_copy(
            update={
                "status": "unavailable",
                "observations": None,
                "failure_kind": "source_unavailable_or_changed",
            }
        )
    return saved


async def latest_visual(session, version_id, user):
    row = await owned_image(session, version_id, user)
    task = await session.scalar(
        select(AnalysisTask)
        .where(
            AnalysisTask.created_by == user.id,
            AnalysisTask.task_type == "visual_review",
            AnalysisTask.input_snapshot["projectVersionId"].as_string() == str(version_id),
        )
        .order_by(AnalysisTask.created_at.desc(), AnalysisTask.id.desc())
        .limit(1)
        .execution_options(populate_existing=True)
    )
    return await source_checked_view(task, row) if task else None


class VisualClaimError(ValueError):
    """The response attempts to infer authorship, execution or ability."""


def validate_observations(raw):
    parsed = VisualResponse.model_validate(raw)
    for item in parsed.observations:
        # Reject capability/verification assertions; a cautious caveat is not evidence.
        if overclaim_flags(item.description) or overclaim_flags(item.needs_verification):
            raise VisualClaimError("Vision description or verification note overclaims proof")
    # Visible text is explicitly untrusted transcription, not a factual claim.
    # Private credentials must not be echoed in any model-generated text field.
    safe = redact_credential_values(_redact_external_value(parsed.model_dump()))
    return VisualResponse.model_validate(safe)


_INFLIGHT_EVENTS: dict[UUID, tuple[_asyncio.AbstractEventLoop, _asyncio.Event]] = {}


def _reservation_cutoff() -> datetime:
    return datetime.now(UTC) - timedelta(
        seconds=max(int(settings.ai_workflow_timeout_seconds * 2), 600)
    )


def _register_inflight(task_id: UUID) -> _asyncio.Event:
    event = _asyncio.Event()
    _INFLIGHT_EVENTS[task_id] = (_asyncio.get_running_loop(), event)
    return event


def _release_inflight(task_id: UUID, event: _asyncio.Event | None) -> None:
    entry = _INFLIGHT_EVENTS.pop(task_id, None)
    target = entry[1] if entry is not None else event
    if target is not None:
        target.set()


async def _running_visual_task(
    session, version_id, user_id, source_hash: str
) -> AnalysisTask | None:
    if not hasattr(session, "scalar"):
        return None
    return await session.scalar(
        select(AnalysisTask)
        .where(
            AnalysisTask.created_by == user_id,
            AnalysisTask.task_type == "visual_review",
            AnalysisTask.status == TaskStatus.RUNNING,
            AnalysisTask.created_at >= _reservation_cutoff(),
            AnalysisTask.input_snapshot["projectVersionId"].as_string() == str(version_id),
            AnalysisTask.input_snapshot["sourceHash"].as_string() == source_hash,
            AnalysisTask.input_snapshot["promptVersion"].as_string() == VISION_PROMPT_VERSION,
        )
        .order_by(AnalysisTask.created_at.desc(), AnalysisTask.id.desc())
        .limit(1)
        .execution_options(populate_existing=True)
    )


async def _wait_for_inflight_visual(session, running_task_id: UUID, row, user):
    # Release any open read transaction before waiting for the owner request's
    # external vision model call so connections never sit idle in transaction.
    version_id = row.id
    await session.commit()
    deadline = monotonic() + max(float(settings.ai_workflow_timeout_seconds), 1.0) + 5.0
    current_loop = _asyncio.get_running_loop()
    while True:
        task = await session.get(AnalysisTask, running_task_id, populate_existing=True)
        if task is None:
            fresh_row = await owned_image(session, version_id, user)
            await session.commit()
            await asyncio.to_thread(safe_png, fresh_row)
            raise AppError("图片观察已被取消，请重试", code=4096, status_code=409)
        if task.status != TaskStatus.RUNNING:
            fresh_row = await owned_image(session, version_id, user)
            result = await source_checked_view(task, fresh_row)
            await session.commit()
            return result
        remaining = deadline - monotonic()
        if remaining <= 0:
            await session.commit()
            raise AppError("图片分析仍在进行中，请稍后重试", code=4099, status_code=409)
        await session.commit()
        entry = _INFLIGHT_EVENTS.get(running_task_id)
        if entry is not None and entry[0] is current_loop:
            with suppress(TimeoutError):
                await _asyncio.wait_for(entry[1].wait(), timeout=min(0.25, remaining))
        else:
            await _asyncio.sleep(min(0.02, remaining))


async def _delete_placeholder(session, task_id: UUID) -> None:
    task = await session.get(AnalysisTask, task_id)
    if task is not None and task.status == TaskStatus.RUNNING:
        await session.delete(task)
        await session.commit()


async def _cleanup_interrupted_visual(
    *,
    task_id: UUID,
    created_by: UUID,
    version_id: UUID,
    source_hash: str,
    provider,
    failure_kind: str = "request_cancelled",
    current_step: str = "图片观察请求已取消",
) -> None:
    try:
        usage = provider.combined_usage() if provider is not None else None
    except Exception:
        usage = None
    has_tokens = usage is not None and bool(
        usage.input_tokens or usage.output_tokens or usage.cache_hit_tokens
    )

    async def _cleanup() -> None:
        if not has_tokens:
            async with _analysis_service.async_session_factory() as release_session:
                task = await release_session.get(AnalysisTask, task_id)
                if task is not None and task.status == TaskStatus.RUNNING:
                    task.status = TaskStatus.FAILED
                    task.progress = 100
                    task.completed_at = datetime.now(UTC)
                    task.current_step = current_step
                    task.input_snapshot = {**task.input_snapshot, "failureKind": failure_kind}
                    await release_session.commit()
            return

        needs_release = False
        already_booked = False
        async with _analysis_service.async_session_factory() as check_session:
            task = await check_session.get(AnalysisTask, task_id)
            needs_release = task is not None and task.status == TaskStatus.RUNNING
            already_booked = bool(
                await check_session.scalar(
                    select(AiUsageLog.id)
                    .where(AiUsageLog.analysis_task_id == task_id)
                    .limit(1)
                )
            )
        try:
            if not already_booked:
                await record_interrupted_usage(
                    created_by=created_by,
                    task_type="visual_review_interrupted",
                    provider_name=provider.name,
                    model=provider.model,
                    usage=usage,
                    snapshot={
                        "projectVersionId": str(version_id),
                        "sourceHash": source_hash,
                        "promptVersion": VISION_PROMPT_VERSION,
                    },
                    current_step=current_step,
                    session_factory=_analysis_service.async_session_factory,
                )
        finally:
            if needs_release:
                async with _analysis_service.async_session_factory() as release_session:
                    task = await release_session.get(AnalysisTask, task_id)
                    if task is not None and task.status == TaskStatus.RUNNING:
                        task.status = TaskStatus.FAILED
                        task.progress = 100
                        task.completed_at = datetime.now(UTC)
                        task.current_step = current_step
                        task.input_snapshot = {**task.input_snapshot, "failureKind": failure_kind}
                        await release_session.commit()

    cleanup = _asyncio.create_task(_cleanup())
    try:
        await _asyncio.shield(cleanup)
    except _asyncio.CancelledError:
        cleanup.add_done_callback(_log_interrupted_booking)
        raise
    except Exception:
        pass


def current_visual(saved, row):
    return (
        saved is not None
        and saved.status == "completed"
        and saved.observations is not None
        and saved.source_hash == row.content_hash
        and saved.prompt_version == VISION_PROMPT_VERSION
    )


def _is_inflight_view(saved, source_hash: str) -> bool:
    return (
        isinstance(saved, VisualReviewView)
        and saved.status == "unavailable"
        and saved.observations is None
        and saved.failure_kind is None
        and saved.model is None
        and saved.usage is None
        and saved.source_hash == source_hash
        and saved.prompt_version == VISION_PROMPT_VERSION
    )


async def observe_image(session, version_id, request, user):
    row = await owned_image(session, version_id, user)
    if not request.external_image_consent:
        raise AppError(
            "请确认原图已去除敏感信息并允许发送至DeepSeek视觉模型", code=4224, status_code=422
        )
    user_id = user.id
    source_hash = row.content_hash
    # Verify the frozen source even on a cache hit; never serve old observations
    # against a deleted or changed image. Consent remains checked before this read.
    await asyncio.to_thread(safe_png, row)
    saved = await latest_visual(session, version_id, user)
    if current_visual(saved, row):
        return saved
    running_before = await _running_visual_task(session, version_id, user_id, source_hash)
    previous_attempt_id = (
        None
        if (
            saved is None
            or _is_inflight_view(saved, source_hash)
            or (running_before is not None and saved.id == running_before.id)
        )
        else saved.id
    )
    allowed, _, _ = await _daily_ai_budget(session, user_id)
    # The account lock may have waited for an identical image call to reserve
    # or finish. Re-read before reserving another slot or returning 429.
    saved = await latest_visual(session, version_id, user)
    if current_visual(saved, row):
        return saved
    running_task = await _running_visual_task(session, version_id, user_id, source_hash)
    if running_task is not None:
        return await _wait_for_inflight_visual(session, running_task.id, row, user)
    if _is_inflight_view(saved, source_hash):
        # An in-flight attempt may have committed between the post-lock read and
        # the RUNNING lookup above. No new RUNNING row can be created while we
        # hold the account lock, so re-read once to observe its final status.
        saved = await latest_visual(session, version_id, user)
        if current_visual(saved, row):
            return saved
    if (
        saved is not None
        and not _is_inflight_view(saved, source_hash)
        and saved.id != previous_attempt_id
        and saved.source_hash == source_hash
        and saved.prompt_version == VISION_PROMPT_VERSION
    ):
        # An attempt finished while this request waited for the account lock.
        # Share its safe unavailable result too; a waiting request is not an
        # intentional retry. A later request sees the same ID before the lock
        # and may explicitly retry within budget without caching failures forever.
        return saved
    if not allowed:
        raise AppError("今日模型用量已达上限", code=4292, status_code=429)
    # Recheck the frozen source while still under the account lock so a missing
    # or changed file never persists a RUNNING reservation row.
    await asyncio.to_thread(safe_png, row)
    source_ref = (
        SimpleNamespace(
            archive_storage_key=row.archive_storage_key,
            content_hash=source_hash,
        )
        if hasattr(row, "archive_storage_key")
        else row
    )
    task = AnalysisTask(
        created_by=user_id,
        task_type="visual_review",
        progress=0,
        status=TaskStatus.RUNNING,
        started_at=datetime.now(UTC),
        current_step="正在调用视觉模型分析图片",
        input_snapshot={
            "projectVersionId": str(version_id),
            "sourceHash": source_hash,
            "promptVersion": VISION_PROMPT_VERSION,
            "model": None,
            "observations": None,
            "usage": None,
            "externalImageConsent": True,
            "reviewStatus": "pending",
            "failureKind": None,
        },
    )
    session.add(task)
    await session.flush()
    task_id = task.id
    event = _register_inflight(task_id)
    # Release the account lock and transaction before the slow vision call,
    # while the persisted RUNNING row reserves the daily budget slot.
    await session.commit()

    provider = None
    observations = None
    failure_kind = None
    committed = False
    try:
        try:
            async with (
                asyncio.timeout(settings.ai_workflow_timeout_seconds),
                _model_semaphore(),
            ):
                # Account-budget and global-model queues can wait after the first
                # validation. Recheck the actual source before creating a provider;
                # never spend on bytes from an invalidated queued material version.
                png = await asyncio.to_thread(safe_png, source_ref)
                provider = get_vision_provider()
                observations = validate_observations(await provider.observe(png))
        except AppError:
            if provider is None:
                # Source rejection precedes provider creation: drop the unused
                # RUNNING reservation with no fabricated observation or usage row.
                await _delete_placeholder(session, task_id)
                committed = True
                raise
            failure_kind = "vision_unavailable"
        except httpx.HTTPStatusError as exc:
            failure_kind = f"provider_http_{exc.response.status_code}"
        except TimeoutError:
            failure_kind = "workflow_timeout"
        except httpx.TimeoutException:
            failure_kind = "provider_timeout"
        except httpx.NetworkError:
            failure_kind = "provider_network"
        except ProviderInputBudgetError:
            failure_kind = "input_budget_exceeded"
        except VisualClaimError:
            failure_kind = "unverified_claim"
        except ValidationError as exc:
            # Persist categories only. Never expose rejected text or image data.
            fields = {part for err in exc.errors(include_input=False) for part in err["loc"]}
            failure_kind = "invalid_region" if "region" in fields else "invalid_fields"
        except (ValueError, KeyError, TypeError):
            failure_kind = "invalid_response" if provider else "provider_configuration"
        except Exception:
            # Preserve OCR/source; never substitute fabricated vision descriptions.
            failure_kind = "vision_unavailable"

        usage = provider.combined_usage() if provider else None
        saved_task = await session.get(AnalysisTask, task_id)
        if saved_task is None:
            saved_task = AnalysisTask(
                id=task_id,
                created_by=user_id,
                task_type="visual_review",
            )
            session.add(saved_task)
        saved_task.progress = 100
        saved_task.status = TaskStatus.COMPLETED if observations else TaskStatus.FAILED
        saved_task.completed_at = datetime.now(UTC)
        saved_task.current_step = (
            "图片观察已保存" if observations else "视觉模型不可用，保留本地OCR与原图"
        )
        saved_task.input_snapshot = {
            "projectVersionId": str(version_id),
            "sourceHash": source_hash,
            "promptVersion": VISION_PROMPT_VERSION,
            "model": provider.model if provider else None,
            "observations": observations.model_dump() if observations else None,
            "usage": usage.model_dump() if usage else None,
            "externalImageConsent": True,
            "reviewStatus": "pending",
            "failureKind": failure_kind,
        }
        await session.flush()
        if usage:
            session.add(
                AiUsageLog(
                    analysis_task_id=task_id,
                    model=provider.model,
                    input_tokens=usage.input_tokens,
                    output_tokens=usage.output_tokens,
                    cache_hit_tokens=usage.cache_hit_tokens,
                    latency_ms=usage.latency_ms,
                    unit_price_snapshot={"provider": provider.name, "priceVerified": False},
                )
            )
        await session.commit()
        committed = True
        return await source_checked_view(saved_task, source_ref)
    except BaseException as exc:
        if not committed:
            interrupted = not isinstance(exc, Exception)
            try:
                if hasattr(session, "rollback"):
                    with suppress(Exception):
                        await session.rollback()
            finally:
                await _cleanup_interrupted_visual(
                    task_id=task_id,
                    created_by=user_id,
                    version_id=version_id,
                    source_hash=source_hash,
                    provider=provider,
                    failure_kind="request_cancelled" if interrupted else "vision_unavailable",
                    current_step="图片观察请求已取消" if interrupted else "视觉模型结果保存失败",
                )
        raise
    finally:
        _release_inflight(task_id, event)


async def review_visual(session, review_id, request, user):
    task = await session.scalar(
        select(AnalysisTask)
        .where(
            AnalysisTask.id == review_id,
            AnalysisTask.created_by == user.id,
            AnalysisTask.task_type == "visual_review",
        )
        .with_for_update()
    )
    if not task or task.status != TaskStatus.COMPLETED:
        raise AppError("图片观察不存在或无权复核", code=4043, status_code=404)
    row = await owned_image(session, task.input_snapshot["projectVersionId"], user)
    checked = await source_checked_view(task, row)
    if checked.failure_kind == "source_unavailable_or_changed":
        raise AppError(
            "图片原文件不可读取或与观察来源不一致，请上传新版本后核对", code=4096, status_code=409
        )
    if checked.status != "completed":
        raise AppError("已保存的图片观察未通过当前校验，请重新分析", code=4097, status_code=409)
    task.input_snapshot = {
        **task.input_snapshot,
        "reviewStatus": request.status,
        "reviewerNote": request.note,
        "reviewedAt": datetime.now(UTC).isoformat() if request.status != "pending" else None,
    }
    await session.commit()
    return await source_checked_view(task, row)


async def visual_attachments(session, version_ids, user):
    selected = set(map(str, version_ids))
    if not selected or user.role != UserRole.STUDENT:
        return []
    # The caller also resolves material permissions, but this service must enforce
    # the actual image owner independently of any task's JSON version reference.
    rows = await session.scalars(
        select(ProjectVersion)
        .join(Project)
        .join(StudentProfile, StudentProfile.id == Project.student_id)
        .join(User, User.id == StudentProfile.user_id)
        .where(
            ProjectVersion.id.in_([UUID(value) for value in selected]),
            StudentProfile.user_id == user.id,
            User.is_active.is_(True),
            User.role == UserRole.STUDENT,
        )
    )
    versions = {
        str(row.id): row
        for row in rows
        if Path(row.original_filename or "").suffix.lower()
        in {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
        and row.analysis_status == "completed"
    }
    if not versions:
        return []
    tasks = await session.scalars(
        select(AnalysisTask)
        .where(
            AnalysisTask.created_by == user.id,
            AnalysisTask.task_type == "visual_review",
            AnalysisTask.input_snapshot["projectVersionId"].as_string().in_(versions),
        )
        .order_by(AnalysisTask.created_at.desc(), AnalysisTask.id.desc())
    )
    seen = set()
    result = []
    for task in tasks:
        version_id = task.input_snapshot.get("projectVersionId")
        if version_id in seen:
            continue
        # Mark latest before considering status: a newer failure/pending record
        # must not resurrect an older completed result in the new report.
        seen.add(version_id)
        if task.status != TaskStatus.COMPLETED:
            continue
        row = versions[version_id]
        try:
            saved = await source_checked_view(task, row)
            if not current_visual(saved, row):
                continue
        except (AppError, ValueError, KeyError, TypeError):
            # Omit unavailable/stale image observations; keep the text analysis.
            continue
        result.append(saved.model_dump(mode="json", by_alias=True))
    return result
