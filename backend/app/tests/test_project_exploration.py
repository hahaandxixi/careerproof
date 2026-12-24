"""Offline HTTP exercises with an inert storage fixture and a SELECT-only session."""

import hashlib
from types import SimpleNamespace as Row
from uuid import UUID

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from app.api.dependencies import get_current_user
from app.api.v1.project_exploration import router
from app.core.database import get_session
from app.core.exceptions import install_exception_handlers
from app.models.enums import UserRole
from app.schemas.analysis import CareerPlanRequest, JobRecommendationRequest, MatchCreate
from app.services import project_exploration as service

URL = "/project-job-previews"
SQL = "SELECT store_id, COUNT(*) AS volume\nFROM orders\nGROUP BY store_id;\n"


def uid(n):
    return UUID(int=n)


def body(*ids):
    return {"projectVersionIds": [str(uid(i)) for i in ids]}


class ReadOnlySession:
    def __init__(self, folder):
        self.folder = folder
        self.versions = {}
        self.files = []
        self.jobs = []
        self.requirements = []
        self.reads = []

    def project(self, i, role="portfolio", status="completed", name="orders.zip"):
        v = Row(
            id=uid(i),
            material_role=role,
            analysis_status=status,
            version_number=i,
            original_filename=name,
            content_hash="a" * 64,
        )
        self.versions[v.id] = (v, "门店对账")
        self.file(i, "stores.sql", SQL)

    def file(self, i, name, text):
        key = f"{i}-{name}"
        data = text.encode()
        (self.folder / key).write_bytes(data)
        self.files.append(
            Row(
                project_version_id=uid(i),
                id=uid(5000 + len(self.files)),
                relative_path=name,
                storage_key=key,
                size_bytes=len(data),
                content_hash=hashlib.sha256(data).hexdigest(),
            )
        )

    def job(self, i, text="按门店分组统计订单数量", title="数据处理实习生", skill="SQL"):
        job = Row(
            id=uid(100 + i),
            version=1,
            title=title,
            category="data_analysis",
            city="广州",
            company_name="云栈科技",
            employment_type="internship",
        )
        self.jobs.append(job)
        self.requirements.append(
            Row(
                id=uid(2000 + i),
                job_id=job.id,
                raw_text=text,
                skill_name=skill,
                is_required=True,
                weight=1,
            )
        )

    async def execute(self, query):
        assert query.is_select
        sql = str(query)
        if "SELECT jobs.id, jobs.version" in sql:
            params = query.compile().params
            assert "jobs.discovery_visible IS true" in sql and "published" in params.values()
            self.reads.append("rechecked")
            return [(j.id, j.version) for j in self.jobs if j.id in params["id_1"]]
        assert "projects.student_id" in sql and "student_profiles.user_id" in sql
        assert "projects.is_archived IS false" in sql
        params = query.compile().params
        assert uid(900) in params.values()
        self.reads.append("versions")
        return [self.versions[i] for i in params["id_1"] if i in self.versions]

    async def scalars(self, query):
        assert query.is_select
        sql = str(query)
        params = query.compile().params
        if "FROM project_files" in sql:
            assert "projects.student_id" in sql and "student_profiles.user_id" in sql
            self.reads.append("files")
            return [f for f in self.files if f.project_version_id in params["project_version_id_1"]]
        if "FROM jobs" in sql:
            assert "jobs.discovery_visible IS true" in sql and "published" in params.values()
            assert "ORDER BY jobs.created_at DESC, jobs.id DESC" in sql
            assert "ready" in params.values()
            assert query._limit is None
            self.reads.append("visible")
            return self.jobs[: query._limit]
        assert "FROM job_requirements" in sql
        self.reads.append("requirements")
        return [r for r in self.requirements if r.job_id in params["job_id_1"]]


@pytest.fixture
async def preview(tmp_path, monkeypatch):
    db = ReadOnlySession(tmp_path)
    db.project(1)
    user = Row(id=uid(900), role=UserRole.STUDENT)
    app = FastAPI()
    install_exception_handlers(app)
    app.include_router(router)
    app.dependency_overrides[get_session] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    monkeypatch.setattr(service.settings, "storage_base_dir", tmp_path)

    async def offline(function, requirements, materials, base):
        assert function is service.analyze_recommendation_materials and base == tmp_path
        assert materials.resume_text == ""
        assert all(s["kind"] == "project" for s in materials.snapshots)
        result, usable = function(requirements, materials, base)
        assert not any(i.claimed for i in result.items)
        assert not any(step.get("semanticEmbedding") for step in result.retrieval_steps)
        return result, usable

    monkeypatch.setattr(service, "run_isolated", offline)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://offline") as client:
        yield Row(client=client, db=db, app=app, user=user)


@pytest.mark.parametrize(
    "payload",
    [
        {},
        body(),
        body(1, 1),
        body(*range(11)),
        {"projectVersionIds": None},
        {**body(1), "resumeVersionId": str(uid(3))},
        {**body(1), "externalAiConsent": True},
    ],
)
async def test_invalid_input_is_rejected_before_read(preview, payload):
    response = await preview.client.post(URL, json=payload)
    assert response.status_code == 422 and not preview.db.reads


async def test_denied_before_file_read(preview):
    response = await preview.client.post(URL, json=body(1, 99))
    assert response.status_code == 404 and str(uid(99)) not in response.text
    preview.user.role = UserRole.ENTERPRISE
    assert (await preview.client.post(URL, json=body(1))).status_code == 403
    del preview.app.dependency_overrides[get_current_user]
    assert (await preview.client.post(URL, json=body(1))).status_code == 401
    assert preview.db.reads == ["versions"]


@pytest.mark.parametrize("reason", ["reference", "pending", "image", "unreadable", "marker"])
async def test_skip_reasons_never_earn_credit(preview, reason):
    db = preview.db
    db.job(1)
    db.project(
        2,
        "reference" if reason == "reference" else "portfolio",
        "pending" if reason == "pending" else "completed",
        "one.png" if reason == "image" else "two.zip",
    )
    if reason == "marker":
        db.file(2, "SOURCE.txt", "THIRD-PARTY PUBLIC SOURCE / SYNTHETIC TEST FIXTURE\n")
    if reason == "unreadable":
        (db.folder / "2-stores.sql").write_bytes(b"changed")
    assert (await preview.client.post(URL, json=body(2))).status_code == 409
    response = await preview.client.post(URL, json=body(2, 1))
    data = response.json()["data"]
    assert data["skippedProjectCount"] == 1 and data["skippedProjects"][0]["reason"]
    assert data["skippedProjects"][0]["projectVersionId"] == str(uid(2))
    assert [m["id"] for m in data["materials"]] == [str(uid(1))]
    assert data["recommendations"][0]["evidence"][0]["projectVersionId"] == str(uid(1))


async def test_real_rules_dedup_and_revoke(preview):
    db = preview.db
    db.job(1)
    db.job(2)
    db.job(3, text="按门店分组统计订单数量和总金额")
    response = await preview.client.post(URL, json=body(1))
    assert response.headers["Cache-Control"] == "private, no-store"
    data = response.json()["data"]
    assert data == (await preview.client.post(URL, json=body(1))).json()["data"]
    assert (data["scannedCount"], data["candidateCount"], data["resultCount"]) == (3, 2, 2)
    assert data["primaryDirection"] == "data_analysis"
    first, second = data["recommendations"]
    assert first["supportedCount"] == second["partialCount"] == 1
    assert not first["claimedCount"] and not second["claimedCount"]
    (evidence,) = first["evidence"]
    assert evidence["requirementId"] == first["requirements"][0]["requirementId"]
    assert evidence["contentHash"] == hashlib.sha256(SQL.encode()).hexdigest()
    assert evidence["snippet"] == SQL.rstrip()
    assert (evidence["lineStart"], evidence["lineEnd"]) == (1, 3)
    del db.versions[uid(1)]
    assert (await preview.client.post(URL, json=body(1))).status_code == 404


async def test_older_relevant_job_survives_unrelated_python_roles(preview):
    db = preview.db
    db.file(
        1, "payments.py",
        "def summarize(payments):\n"
        "    totals = {}\n"
        "    for store, amount in payments:\n"
        "        totals[store] = totals.get(store, 0) + amount\n"
        "    return totals\n",
    )
    # Different companies can publish the same requirement. They are distinct
    # jobs, so deduplication cannot protect the top five from a false match.
    for i in range(99):
        text = ("使用 Python 核对库存，列出低于阈值的商品。", "为数量阈值添加异常测试。")[i % 2]
        db.job(i, text=text, title="仓储开发实习生", skill="Python")
        db.jobs[-1].company_name = f"仓储企业{i}"
    db.job(99, title="订单数据分析实习生")
    db.job(100, title="订单统计实习生")

    response = await preview.client.post(URL, json=body(1))
    assert response.status_code == 200
    data = response.json()["data"]
    assert data["scannedCount"] == data["candidateCount"] == 101
    assert [row["jobTitle"] for row in data["recommendations"]] == [
        "订单数据分析实习生", "订单统计实习生",
    ]


def test_equal_scores_favor_distinct_project_skills_not_repeated_labels():
    def partial(skill):
        return Row(skill=skill, verdict="partial")

    # Captured floats from the order reconciliation example. These two
    # fractions are identical before binary rounding.
    sql = service.material_rank(53.846153846153854, [partial("SQL")])
    both = service.material_rank(53.84615384615385, [partial("SQL"), partial("Python")])
    assert both > sql
    assert service.material_rank(53.84615384615385, [partial("SQL"), partial("sql")]) == sql
    assert service.material_rank(54, [partial("SQL")]) > both
    assert service.material_rank(
        53.84615384615385, [Row(skill="SQL", verdict="supported")]
    ) > both


async def test_no_jobs_no_hits_and_bounded_scan(preview):
    db = preview.db
    for n in (0, 1):
        data = (await preview.client.post(URL, json=body(1))).json()["data"]
        assert data["scannedCount"] == n and data["resultCount"] == 0
        assert not data["recommendations"] and data["primaryDirection"] is None
        db.job(n, text="实现 FastAPI 路由", skill="FastAPI")
    for i in range(2, 101):
        db.job(i, title=f"岗位 {i}")
    data = (await preview.client.post(URL, json=body(1))).json()["data"]
    assert (data["scannedCount"], data["candidateCount"], data["resultCount"]) == (101, 100, 5)
    assert all(r["jobId"] != str(uid(200)) for r in data["recommendations"])


@pytest.mark.parametrize("model", [MatchCreate, CareerPlanRequest, JobRecommendationRequest])
def test_other_paths_still_require_resume(model):
    payload = body(1)
    if model is MatchCreate:
        payload["jobId"] = str(uid(42))
    with pytest.raises(ValidationError) as error:
        model.model_validate(payload)
    assert [e["loc"] for e in error.value.errors()] == [("resumeVersionId",)]
