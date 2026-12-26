"""HTTP permissions, classification and immutable requirement tests on temporary SQLite."""

import json
from datetime import UTC, datetime
from uuid import UUID, uuid4

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.agents.provider import DeepSeekProvider
from app.core.database import Base, get_session
from app.main import create_app
from app.models.analysis import AiUsageLog, AnalysisTask, MatchReport
from app.models.enums import MembershipRole, TaskStatus, UserRole
from app.models.identity import EnterpriseMembership, User
from app.models.recruitment import Job
from app.services.identity_keys import bind_key
from app.services.job_drafting import validate_draft


@pytest.fixture
async def jobs_db(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'jobs.db'}")

    @event.listens_for(engine.sync_engine, "connect")
    def configure_sqlite(connection, _record):
        connection.create_function(
            "num_nonnulls", -1, lambda *args: sum(a is not None for a in args)
        )
        cursor = connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    async with engine.begin() as connection:
        await connection.run_sync(
            lambda sync: Base.metadata.create_all(
                sync,
                tables=[t for t in Base.metadata.sorted_tables if t.name != "knowledge_chunks"],
            )
        )
    factory = async_sessionmaker(engine, expire_on_commit=False)

    async def session_override():
        async with factory() as session:
            yield session

    app = create_app()
    app.dependency_overrides[get_session] = session_override
    try:
        yield app, factory
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


async def register(client, email, role="enterprise"):
    response = await client.post(
        "/api/v1/auth/register",
        json={
            "email": email,
            "password": "jobs-test-password",
            "displayName": "测试用户",
            "role": role,
        },
    )
    assert response.status_code == 201, response.text
    data = response.json()["data"]
    if role == "enterprise":
        client.test_login = {"email": email, "password": "jobs-test-password",
                             "identityKey": data["identityKey"]}
    return data["user"]


async def admin_organization(client, name="真实组织"):
    response = await client.post("/api/v1/enterprises", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()["data"]


def use_role(client, org, role):
    client.headers.update({"X-Enterprise-Id": org["id"], "X-Enterprise-Role": role})


async def seed_member(session, membership):
    """Bind the testing account's registration key to the first grant, as enrollment does."""
    session.add(membership)
    return await bind_key(session, membership)


async def add_role(client, org, role):
    """Move a fixture to one role. Never create overlapping active memberships."""
    from app.models.identity import EnterpriseDepartment

    user = (await client.get("/api/v1/users/me")).json()["data"]
    uid = user["id"]
    replacement = None
    eid = UUID(org["id"])
    app = client._transport.app
    async for session in app.dependency_overrides[get_session]():
        member = await session.scalar(select(EnterpriseMembership).where(
            EnterpriseMembership.enterprise_id == eid,
            EnterpriseMembership.user_id == UUID(uid), EnterpriseMembership.is_active,
        ))
        if member and member.role != MembershipRole(role):
            member.is_active = False
            await session.flush()
            member = None
        if member is None:
            member = EnterpriseMembership(
                enterprise_id=eid, user_id=UUID(uid), role=MembershipRole(role),
            )
            replacement = await seed_member(session, member)
        if role == "reviewer":
            dept = await session.scalar(select(EnterpriseDepartment).where(
                EnterpriseDepartment.enterprise_id == eid, EnterpriseDepartment.name == "技术部",
            ))
            if not dept:
                dept = EnterpriseDepartment(enterprise_id=eid, name="技术部")
                session.add(dept)
                await session.flush()
            member.department_id = dept.id
            for job in await session.scalars(select(Job).where(Job.enterprise_id == eid)):
                job.department_id = dept.id
        await session.commit()
    if replacement:
        logged_in = await client.post("/api/v1/auth/login", json={
            "email": user["email"], "password": "jobs-test-password", "identityKey": replacement,
        })
        assert logged_in.status_code == 200
    client.active_test_key = replacement or client.test_login["identityKey"]
    use_role(client, org, role)
    return uid


async def seed_hr(app, org):
    """Provide the HR prerequisite when the test exercises another role."""
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as hr:
        await register(hr, f"hr-{uuid4().hex}@example.com")
        return await add_role(hr, org, "hr")


async def staff_open_jobs(app, org):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as reviewer:
        await register(reviewer, f"review-{uuid4().hex}@example.com")
        await add_role(reviewer, org, "reviewer")


async def organization(client, name="真实组织"):
    """The creator keeps administration and a different person publishes the job."""
    async with AsyncClient(
        transport=ASGITransport(app=client._transport.app), base_url="http://test"
    ) as owner:
        await register(owner, f"org-{uuid4().hex}@example.com")
        org = await admin_organization(owner, name)
        client.test_admin_login = owner.test_login
    await add_role(client, org, "hr")
    return org


async def sign_in(client, key=None):
    data = {**client.test_login}
    if key:
        data["identityKey"] = key
    response = await client.post("/api/v1/auth/login", json=data)
    assert response.status_code == 200
    assert "identityKey" not in response.json()["data"]


async def login_as_test_admin(client):
    # Use the actual owner credential. Changing a reviewer header must not grant access.
    response = await client.post("/api/v1/auth/login", json=client.test_admin_login)
    assert response.status_code == 200
    client.headers.pop("X-Enterprise-Id", None)
    client.headers.pop("X-Enterprise-Role", None)


async def test_ai_job_draft_requires_confirmation_and_preserves_exact_source(jobs_db, monkeypatch):
    from app.services import job_drafting

    description = "岗位要求：熟练使用 Python 编写数据处理脚本；熟悉 SQL 数据查询优先。"

    async def handler(request):
        body = json.loads(request.content)
        assert body["response_format"] == {"type": "json_object"}
        assert description in body["messages"][1]["content"]
        return httpx.Response(200, json={
            "choices": [{"message": {"content": json.dumps({"requirements": [{
                "raw_text": "使用 Python 编写数据处理脚本",
                "skill_name": "Python", "weight": 5, "is_required": True,
                "source_quote": "熟练使用 Python 编写数据处理脚本",
                "evidence_request": "提供数据处理脚本和样例输入输出",
                "verification_question": "如何处理样例中的缺失值？",
                "weight_reason": "原文将脚本编写列为核心要求",
            }]}, ensure_ascii=False)}}],
            "usage": {"prompt_tokens": 30, "completion_tokens": 20},
        })

    monkeypatch.setattr(job_drafting, "get_ai_provider", lambda: DeepSeekProvider(
        api_key="synthetic-key", base_url="https://api.deepseek.com",
        model="deepseek-flash", timeout_seconds=5,
        transport=httpx.MockTransport(handler),
    ))
    app, _factory = jobs_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as owner:
        await register(owner, "draft-owner@example.com")
        org = await organization(owner)
        denied = await owner.post("/api/v1/jobs/ai-draft", json={
            "description": description, "externalAiConsent": False,
        })
        assert denied.status_code == 422
        response = await owner.post("/api/v1/jobs/ai-draft", json={
            "description": description, "externalAiConsent": True,
        })
        assert response.status_code == 200, response.text
        draft = response.json()["data"]
        assert draft["confirmed"] is False
        assert draft["requirements"][0]["verificationQuestion"] == "如何处理样例中的缺失值？"
        assert draft["requirements"][0]["sourceQuote"] == description[
            draft["requirements"][0]["sourceStart"]:draft["requirements"][0]["sourceEnd"]
        ]
        assert (await owner.get("/api/v1/jobs/mine")).json()["data"]["total"] == 0
        requirement = draft["requirements"][0]
        invalid = await owner.post("/api/v1/jobs", json=job_payload(
            org, description=description,
            requirements=[{**requirement, "sourceStart": requirement["sourceStart"] + 1}],
        ))
        assert invalid.status_code == 422
        created = await owner.post("/api/v1/jobs", json=job_payload(
            org, status="draft", description=description, requirements=[requirement],
        ))
        assert created.status_code == 201, created.text
        job = created.json()["data"]
        assert job["status"] == "draft"
        assert job["requirements"][0]["sourceQuote"] == requirement["sourceQuote"]
        assert (await owner.patch(f"/api/v1/jobs/{job['id']}", json={
            "description": "全新岗位描述",
        })).status_code == 422
        published = await owner.patch(f"/api/v1/jobs/{job['id']}", json={
            "status": "published",
        })
        assert published.status_code == 200, published.text
        published_source = published.json()["data"]["requirements"][0]["sourceQuote"]
        assert published_source == requirement["sourceQuote"]


def test_ai_job_draft_rejects_invented_source_quote():
    with pytest.raises(ValueError, match="absent from the original"):
        validate_draft({"requirements": [{
            "raw_text": "需要五年经验", "skill_name": "Python",
            "weight": 5, "is_required": True,
            "source_quote": "五年经验",
        }]}, "岗位描述只提到 Python 开发", "synthetic", None)


def job_payload(enterprise, **values):
    return {
        "enterpriseId": enterprise["id"],
        "title": "数据分析实习生",
        "companyName": "伪造公司名",
        "description": "用户调研与数据复盘",
        "status": "published",
        "category": "data_analysis",
        "city": "南京",
        "employmentType": "internship",
        "requirements": [{"rawText": "能够使用Excel分析数据", "skillName": "Excel"}],
        **values,
    }


async def test_publish_and_initial_assignment_are_atomic(jobs_db):
    from app.models.identity import EnterpriseDepartment

    app, factory = jobs_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as hr:
        await register(hr, "publish@example.com")
        org = await organization(hr)
        async with factory() as session:
            dept = EnterpriseDepartment(enterprise_id=UUID(org["id"]), name="数据平台部")
            session.add(dept)
            await session.flush()
            did = str(dept.id)
            await session.commit()
        bad = await hr.post("/api/v1/jobs", json=job_payload(org, departmentId=str(uuid4())))
        assert bad.status_code == 409
        created = await hr.post("/api/v1/jobs", json=job_payload(org, departmentId=did))
        assert (
            created.status_code == 201
            and created.json()["data"]["staffingStatus"] == "missing_reviewer"
        )
        draft = await hr.post("/api/v1/jobs", json=job_payload(org, status="draft"))
        path = "/api/v1/jobs/" + draft.json()["data"]["id"]
        update = {"status": "published", "departmentId": did}
        assert (await hr.patch(path, json=update)).status_code == 200
        assert (await hr.patch(path, json=update)).status_code == 409
        async with factory() as session:
            jobs = (
                await session.scalars(select(Job).where(Job.enterprise_id == UUID(org["id"])))
            ).all()
            assert len(jobs) == 2 and all(str(j.department_id) == did for j in jobs)


async def test_owner_creation_public_filters_and_private_drafts(jobs_db):
    app, _factory = jobs_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as owner:
        await register(owner, "owner@example.com")
        org = await organization(owner)
        assert org["role"] == "owner" and org["isVerified"] is False
        identities = (await owner.get("/api/v1/enterprises/me")).json()["data"]
        assert [(row["id"], row["role"]) for row in identities] == [(org["id"], "hr")]
        published = await owner.post("/api/v1/jobs", json=job_payload(org))
        assert published.status_code == 201, published.text
        assert published.json()["data"]["companyName"] == org["name"]
        draft = (await owner.post("/api/v1/jobs", json=job_payload(org, status="draft"))).json()[
            "data"
        ]
        assert (await owner.get(f"/api/v1/jobs/{draft['id']}")).status_code == 200
        assert (await owner.get("/api/v1/jobs/mine")).json()["data"]["total"] == 2
        assert (await owner.get("/api/v1/jobs")).json()["data"]["total"] == 0
        await staff_open_jobs(app, org)
        async with AsyncClient(transport=transport, base_url="http://test") as visitor:
            response = await visitor.get(
                "/api/v1/jobs",
                params={
                    "q": "数据",
                    "category": "data_analysis",
                    "city": "南京",
                    "employmentType": "internship",
                    "pageSize": 1,
                },
            )
            data = response.json()["data"]
            assert data["total"] == 1 and len(data["items"]) == 1
            assert data["items"][0]["requirementCount"] == 1
            assert data["items"][0]["employmentType"] == "internship"
            assert (await visitor.get("/api/v1/jobs", params={"q": "%"})).json()["data"][
                "total"
            ] == 0
            assert (await visitor.get("/api/v1/jobs", params={"city": "北京"})).json()["data"][
                "total"
            ] == 0
            assert (await visitor.get(f"/api/v1/jobs/{draft['id']}")).status_code == 404
            assert (await visitor.post("/api/v1/jobs", json=job_payload(org))).status_code == 401
            assert (await visitor.get("/api/v1/jobs/mine")).status_code == 401
            options = (await visitor.get("/api/v1/jobs/options")).json()["data"]
            assert "operations" in {c["value"] for c in options["categories"]}
            assert "活动策划" in {s["name"] for s in options["skills"]}


async def test_managed_job_keywords_include_literal_descriptions(jobs_db):
    app, factory = jobs_db
    transport = ASGITransport(app=app)

    async def post(client, org, **values):
        response = await client.post("/api/v1/jobs", json=job_payload(org, **values))
        assert response.status_code == 201, response.text
        return response.json()["data"]["id"]

    async def mine(client, **params):
        response = await client.get("/api/v1/jobs/mine", params=params)
        assert response.status_code == 200, response.text
        return response.json()["data"]

    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as other,
        AsyncClient(transport=transport, base_url="http://test") as admin,
    ):
        await register(owner, "description-owner@example.com")
        org = await organization(owner, "合成搜索企业")
        description = "协作编号 R%_/9"
        published = await post(owner, org, description=description)
        draft = await post(owner, org, description=description, status="draft", city="北京")
        await post(owner, org, description="协作编号 RXXY/9")

        await register(other, "description-other@example.com")
        other_org = await organization(other, "另一家合成企业")
        foreign = await post(other, other_org, description=description, status="closed")
        admin_user = await register(admin, "description-admin@example.com")
        async with factory() as session:
            user = await session.get(User, UUID(admin_user["id"]))
            user.role = UserRole.ADMIN
            for job_id in (published, draft):
                job = await session.get(Job, UUID(job_id))
                job.created_at = datetime(2026, 1, 1, tzinfo=UTC)
            await session.commit()

        keyword = {"q": "  r%_/9  "}
        page1 = await mine(owner, **keyword, pageSize=1)
        page2 = await mine(owner, **keyword, pageSize=1, page=99)
        assert page1["total"] == page2["total"] == page2["page"] == 2
        assert [page["items"][0]["id"] for page in (page1, page2)] == sorted(
            [published, draft], reverse=True,
        )
        filtered = await mine(owner, **keyword, city="北京")
        assert filtered["total"] == 1 and filtered["items"][0]["status"] == "draft"
        assert await mine(owner, q=" \t ") == await mine(owner)
        for term in ("实习生", "合成搜索", "Excel"):
            assert (await mine(owner, q=term))["total"] == 3

        managed = await mine(admin, **keyword)
        assert managed["total"] == 3
        assert {item["id"] for item in managed["items"]} == {published, draft, foreign}


async def test_cross_enterprise_student_reviewer_and_inactive_are_denied(jobs_db, monkeypatch):
    def no_model():
        pytest.fail("AI provider must not be reached by an unauthorized account")

    monkeypatch.setattr("app.services.job_drafting.get_ai_provider", no_model)
    ai_request = {"description": "使用 Python 开发和维护数据接口。", "externalAiConsent": True}
    app, factory = jobs_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as owner:
        await register(owner, "owner@example.com")
        org = await organization(owner)
        draft = (await owner.post("/api/v1/jobs", json=job_payload(org, status="draft"))).json()[
            "data"
        ]
        async with AsyncClient(transport=transport, base_url="http://test") as outsider:
            user = await register(outsider, "outsider@example.com")
            denied = await outsider.post("/api/v1/jobs/ai-draft", json=ai_request)
            assert denied.status_code == 403
            assert (await outsider.post("/api/v1/jobs", json=job_payload(org))).status_code == 403
            assert (await outsider.get(f"/api/v1/jobs/{draft['id']}")).status_code == 403
            assert (
                await outsider.patch(f"/api/v1/jobs/{draft['id']}", json={"status": "published"})
            ).status_code == 403
            assert (await outsider.get("/api/v1/jobs/mine")).status_code == 403
            async with factory() as session:
                membership = EnterpriseMembership(
                    enterprise_id=UUID(org["id"]),
                    user_id=UUID(user["id"]),
                    role=MembershipRole.REVIEWER,
                    is_active=True,
                )
                await seed_member(session, membership)
                await session.commit()
                membership_id = membership.id
            denied = await outsider.post("/api/v1/jobs/ai-draft", json=ai_request)
            assert denied.status_code == 403
            assert (await outsider.post("/api/v1/jobs", json=job_payload(org))).status_code == 403
            async with factory() as session:
                membership = await session.get(EnterpriseMembership, membership_id)
                membership.role = MembershipRole.HR
                membership.is_active = False
                await session.commit()
            assert (await outsider.post("/api/v1/jobs", json=job_payload(org))).status_code == 401
            denied = await outsider.post("/api/v1/jobs/ai-draft", json=ai_request)
            assert denied.status_code == 401
            async with factory() as session:
                membership = await session.get(EnterpriseMembership, membership_id)
                membership.is_active = True
                await session.commit()
            assert (await outsider.post("/api/v1/jobs", json=job_payload(org))).status_code == 201
            assert (
                await outsider.patch(f"/api/v1/jobs/{draft['id']}", json={"status": "published"})
            ).status_code == 200
        async with AsyncClient(transport=transport, base_url="http://test") as student:
            await register(student, "student@example.com", "student")
            assert (
                await student.post("/api/v1/enterprises", json={"name": "拒绝"})
            ).status_code == 403
            assert (await student.post("/api/v1/jobs", json=job_payload(org))).status_code == 403
            assert (await student.get("/api/v1/jobs/mine")).status_code == 403


async def test_updates_lock_requirements_with_match_history(jobs_db):
    app, factory = jobs_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as owner:
        user = await register(owner, "owner@example.com")
        org = await organization(owner)
        job = (await owner.post("/api/v1/jobs", json=job_payload(org))).json()["data"]
        path = f"/api/v1/jobs/{job['id']}"
        new_requirements = [{"rawText": "能够制定活动目标和预算", "skillName": "活动策划"}]
        changed = await owner.patch(
            path, json={"requirements": new_requirements, "category": "operations"}
        )
        assert changed.status_code == 200, changed.text
        requirement_id = changed.json()["data"]["requirements"][0]["id"]
        assert requirement_id != job["requirements"][0]["id"]
        assert (await owner.patch(path, json={"enterpriseId": str(uuid4())})).status_code == 422
        assert (await owner.patch(path, json={"title": None})).status_code == 422
        assert (await owner.patch(path, json={"status": "invalid"})).status_code == 422
        async with factory() as session:
            task = AnalysisTask(
                created_by=UUID(user["id"]),
                task_type="job_match",
                status=TaskStatus.PENDING,
                input_snapshot={"jobId": job["id"]},
            )
            session.add(task)
            await session.commit()
            task_id = task.id
        conflict = await owner.patch(path, json={"requirements": []})
        assert conflict.status_code == 409, conflict.text
        assert (await owner.patch(path, json={"requirements": new_requirements})).status_code == 200
        assert (
            await owner.patch(path, json={"status": "closed", "title": "已关闭岗位"})
        ).status_code == 200
        assert (await owner.get("/api/v1/jobs")).json()["data"]["total"] == 0
        async with factory() as session:
            task = await session.get(AnalysisTask, task_id)
            task.input_snapshot = {}
            task.status = TaskStatus.COMPLETED
            session.add(
                MatchReport(
                    analysis_task_id=task_id,
                    job_id=UUID(job["id"]),
                    candidate_ref="test",
                    overall_score=30,
                    summary="historical report",
                )
            )
            await session.commit()
        assert (await owner.patch(path, json={"requirements": []})).status_code == 409
        async with factory() as session:
            assert await session.scalar(select(MatchReport.id))


def _draft_row(skill, quote):
    return dict(raw_text=quote, skill_name=skill, source_quote=quote, weight=3, is_required=True,
                evidence_request="提供一段项目原文。", verification_question="如何验证输出？",
                weight_reason="原文列为必要条件。")


@pytest.mark.parametrize(("source", "tool", "category"), [
    ("使用 pytest 为支付接口编写自动化测试，验证失败重试。", "pytest", "自动化测试"),
    ("采用 Jest 编写组件测试，区分按钮加载及失败状态。", "Jest", "组件测试"),
    ("运用 Pandas 完成数据清洗，去除重复商品编码。", "Pandas", "数据清洗"),
    ("必须使用 Tableau 进行数据可视化，展示每日增量。", "Tableau", "数据可视化"),
    ("具备 PostgreSQL 优化经验，能排查 Postgres 慢查询。", "Postgres", "PostgreSQL"),
])
def test_draft_detects_tool_task_and_alias_duplicates_in_both_orders(source, tool, category):
    for labels in [(tool, category), (category, tool)]:
        with pytest.raises(ValueError, match="duplicate requirements"):
            validate_draft({"requirements": [_draft_row(x, source) for x in labels]},
                           source, "test", None)


@pytest.mark.parametrize(("source", "names"), [
    ("使用 Python 和 FastAPI 编写查询接口，对接库存服务。", ["Python", "FastAPI"]),
    ("用 Kotlin 编写业务服务，同时负责自动化测试和容灾演练。", ["Kotlin", "自动化测试"]),
    ("用 SQL 完成订单检索，另需用图表软件进行数据可视化。", ["SQL", "数据可视化"]),
    ("具备 C++ 和 C# 实践经验，负责客户端可视化工作。", ["C++", "C#"]),
])
def test_independent_skills_in_a_shared_sentence_are_not_coalesced(source, names):
    draft = validate_draft({"requirements": [_draft_row(x, source) for x in names]},
                           source, "test", None)
    assert [r.skill_name for r in draft.requirements] == names


@pytest.mark.parametrize("second", ["merged", "still_repeated", "lost_skill", "bad_quote"])
async def test_duplicate_correction_is_bounded_and_each_request_accounted(
    jobs_db, monkeypatch, second,
):
    from app.services import job_drafting

    description = "使用 Playwright 为订单页编写端到端测试。用 SQL 检查写入结果。"
    rows = [_draft_row("Playwright", "使用 Playwright"),
            _draft_row("端到端测试", "编写端到端测试"),
            _draft_row("SQL", "用 SQL 检查写入结果")]
    calls = []

    async def handler(request):
        data = json.loads(json.loads(request.content)["messages"][1]["content"])
        calls.append(data)
        result = rows
        if len(calls) == 2:
            assert data["retainedSkills"] == ["Playwright", "SQL"]
            if second == "merged":
                result = [rows[0], rows[2]]
            elif second == "lost_skill":
                result = rows[:1]
            elif second == "bad_quote":
                result = [rows[0], _draft_row("SQL", "不存在的原文")]
        assert len(calls) <= 2
        return httpx.Response(200, json={
            "choices": [{"message": {"content": json.dumps({"requirements": result})}}],
            "usage": {"prompt_tokens": 43, "completion_tokens": 20},
        })

    monkeypatch.setattr(job_drafting, "get_ai_provider", lambda: DeepSeekProvider(
        api_key="synthetic-key", base_url="https://api.deepseek.com", model="deepseek-flash",
        timeout_seconds=5, transport=httpx.MockTransport(handler),
    ))
    app, factory = jobs_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as owner:
        await register(owner, "draft-dedup@example.com")
        await organization(owner)
        result = await owner.post("/api/v1/jobs/ai-draft", json={
            "description": description, "externalAiConsent": True,
        })
        assert len(calls) == 2
        if second == "merged":
            assert result.status_code == 200
            draft = result.json()["data"]
            assert [r["skillName"] for r in draft["requirements"]] == ["Playwright", "SQL"]
            assert [r["weight"] for r in draft["requirements"]] == [3, 3]
            assert draft["confirmed"] is False
        else:
            assert result.status_code == 503
        assert (await owner.get("/api/v1/jobs/mine")).json()["data"]["total"] == 0
    async with factory() as db:
        ledger = list(await db.scalars(select(AiUsageLog)))
        assert sorted(row.request_seq for row in ledger) == [1, 2]
        assert sum(row.input_tokens for row in ledger) == 86
