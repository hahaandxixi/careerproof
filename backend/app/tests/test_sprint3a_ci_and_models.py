"""Sprint 3 Track A guards: ORM alignment with migration 0025 & offline OpenAPI contract."""

from __future__ import annotations

import sys
from pathlib import Path

from app.models.analysis import AiUsageLog, AnalysisTask

BACKEND_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = BACKEND_ROOT.parent


def test_orm_models_declare_0025_indexes_for_alembic_check() -> None:
    task_indexes = {idx.name: idx for idx in AnalysisTask.__table__.indexes}
    assert "ix_analysis_tasks_pending_queue" in task_indexes
    pending_idx = task_indexes["ix_analysis_tasks_pending_queue"]
    assert [col.name for col in pending_idx.columns] == ["created_at", "id"]
    pg_where = pending_idx.dialect_options["postgresql"].get("where")
    assert pg_where is not None and str(pg_where) == "status = 'PENDING'"

    usage_indexes = {idx.name: idx for idx in AiUsageLog.__table__.indexes}
    assert "ix_ai_usage_logs_task_created" in usage_indexes
    usage_idx = usage_indexes["ix_ai_usage_logs_task_created"]
    assert [col.name for col in usage_idx.columns] == ["analysis_task_id", "created_at"]


def test_offline_openapi_contract_script_passes() -> None:
    scripts_dir = str(BACKEND_ROOT / "scripts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import check_openapi_contract  # noqa: PLC0415

    schema = check_openapi_contract.build_schema()
    violations = check_openapi_contract.validate_contract(schema)
    assert violations == []


def test_product_build_and_cross_platform_ui_smoke_exist() -> None:
    launcher = REPO_ROOT / "Start-Local.ps1"
    smoke = REPO_ROOT / "scripts" / "e2e" / "ui-smoke.mjs"
    assert launcher.is_file()
    assert smoke.is_file()
    launcher_text = launcher.read_text(encoding="utf-8")
    assert "BACKEND_ORIGIN" in launcher_text
    assert "local-build-cache.mjs" in launcher_text
    cache = (REPO_ROOT / "scripts" / "local-build-cache.mjs").read_text(encoding="utf-8")
    assert "tsconfig.json" in cache
    assert "BACKEND_ORIGIN=http://127.0.0.1:8000" in cache
    smoke_text = smoke.read_text(encoding="utf-8")
    assert 'process.platform === "win32"' in smoke_text
    assert "--auth-email" in smoke_text
