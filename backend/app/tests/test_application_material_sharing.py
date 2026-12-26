"""Exercise material authorization against isolated SQLite and synthetic reports."""

from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app.models.analysis import MatchItem, MatchReport
from app.models.recruitment import Application
from app.tests.submission_helpers import application_payload
from app.tests.test_applications_api import close, setup
from app.tests.test_interview_requests import _create_ok
from app.tests.test_recruitment_v3 import _hr_member

APPLICATIONS = "/api/v1/applications"
MARKER = "fixed-material-canary"


def _project(title):
    return {
        "id": str(uuid4()), "kind": "project", "materialRole": "portfolio",
        "title": title, "versionNumber": 1, "contentHash": uuid4().hex * 2,
    }


def _evidence(project, number, snippet):
    return {
        "citationId": f"R1-E{number}", "projectVersionId": project["id"],
        "filePath": f"{project['id']}/same-name.py", "projectFileId": str(uuid4()),
        "lineStart": 1, "lineEnd": 1, "snippet": snippet, "contentHash": uuid4().hex * 2,
        "skill": "Excel", "evidenceType": "code", "strength": "strong",
        "contextNote": MARKER, "explanation": MARKER,
    }


@pytest.fixture
async def sharing(jobs_db, tmp_path, monkeypatch):
    owner, student, outsider, job, rid, _, raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False
    )
    hr = await _hr_member(jobs_db[0], factory, job, "full-report-hr@example.com")
    try:
        public, private = _project("授权项目"), _project(MARKER)
        public_entry = _evidence(public, 1, "print('shared')")
        private_entry = _evidence(private, 2, MARKER)
        async with factory() as session:
            report = await session.get(MatchReport, rid)
            resume = report.materials_snapshot[0]
            report.materials_snapshot = [resume, private, public]
            report.job_snapshot = {
                **report.job_snapshot,
                "requirements": [{**job["requirements"][0], "extra": MARKER}],
            }
            report.summary = MARKER
            report.overall_score = 94.125
            report.gaps = report.claimed_only = [MARKER]
            report.analysis_metadata = {
                "model": MARKER, "provider": MARKER, "usage": {"hidden": MARKER},
                "modelToolCalls": [{"path": private_entry["filePath"]}],
            }
            item = await session.scalar(select(MatchItem).where(MatchItem.report_id == rid))
            item.verdict, item.explanation, item.formula_version = "supported", MARKER, MARKER
            item.final_score, item.rule_base_score, item.ai_confidence = 84.125, 0.84375, 0.93275
            item.evidence_snapshot = {
                **item.evidence_snapshot,
                "claimText": MARKER,
                "evidence": private_entry,
                "evidenceList": [
                    private_entry, public_entry,
                ],
                "ai": {
                    "status": "validated", "explanation": MARKER, "citationIds": ["R1-E2"],
                    "informationGap": MARKER, "suggestion": MARKER,
                    "fileSourceCoverage": [{"filePath": private_entry["filePath"]}],
                },
            }
            await session.commit()
        yield SimpleNamespace(
            owner=owner, student=student, outsider=outsider, job=job, rid=rid,
            payload=await application_payload(student, rid), factory=factory, raw=raw,
            resume=resume, public=public, private=private, app=jobs_db[0], hr=hr,
        )
    finally:
        await close(owner, student, outsider, hr)


async def _submit(case):
    response = await case.student.post(APPLICATIONS, json=case.payload)
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def test_stale_scope_never_falls_back_to_whole_report(sharing):
    c = sharing
    ids = [row["id"] for row in (c.resume, c.private, c.public)]
    for patch in ({}, {"sharedMaterialIds": ids[:1]}, {"sharedMaterialIds": ids}):
        removed = await c.student.post(APPLICATIONS + "/scoped", json={**c.payload, **patch})
        assert removed.status_code in (404, 405)
    invalid = [
        {**c.payload, field: val}
        for field in ("shareConsent", "includeHr")
        for val in (1, "true", False, None)
    ] + [
        {k: v for k, v in c.payload.items() if k != field}
        for field in ("shareConsent", "includeHr")
    ] + [
        {**c.payload, field: val}
        for field in ("sharedMaterialIds", "shared_material_ids", "sharedMaterialId")
        for val in (None, [], ids[:1], ids, [str(uuid4())])
    ]
    for body in invalid:
        rejected = await c.student.post(APPLICATIONS, json=body)
        assert rejected.status_code == 422, rejected.text
    async with c.factory() as session:
        assert await session.scalar(select(Application.id)) is None
    receipt = await _submit(c)
    stale = await c.student.post(
        APPLICATIONS, json={**c.payload, "sharedMaterialIds": ids[:1]}
    )
    assert stale.status_code == 422
    assert (await _submit(c))["id"] == receipt["id"]


async def test_full_report_is_fixed_and_requires_authorized_reader(sharing):
    c = sharing
    hr = c.hr
    receipt = await _submit(c)
    path = f"{APPLICATIONS}/{receipt['id']}"
    ids = [row["id"] for row in (c.resume, c.private, c.public)]
    assert receipt["sharedMaterialIds"] == ids and receipt["canDownloadResume"]
    assert "partialShare" not in receipt
    assert (await c.outsider.post(path + "/view")).status_code == 403
    async with c.factory() as session:
        report = await session.get(MatchReport, c.rid)
        report.summary = "this change is outside the signed report"
        await session.commit()
    assert (await _submit(c))["id"] == receipt["id"]
    assert (await hr.post(path + "/view")).status_code == 404
    assert (await hr.post(path + "/resume-download")).status_code == 404
    opened = (await c.owner.post(path + "/view")).json()["data"]
    await _create_ok(c.owner, receipt["id"], opened["workflowVersion"])
    for viewer in (c.owner, hr):
        response = await viewer.post(path + "/view")
        assert response.status_code == 200, response.text
        data = response.json()["data"]
        assert data["sharedMaterialIds"] == ids and data["overallScore"] == 94.125
        snapshot = data["report"]
        assert snapshot["summary"] == MARKER and "partialShare" not in snapshot
        assert snapshot["items"][0]["aiExplanation"] == MARKER
        assert [m["id"] for m in snapshot["materials"]] == ids
        evidence = snapshot["items"][0]["evidenceList"]
        assert {e["projectVersionId"] for e in evidence} == set(ids[1:])
        assert (await viewer.get(f"/api/v1/match-reports/{c.rid}")).status_code == 404
        assert (await viewer.post(path + "/resume-download")).content == c.raw
    assert (await c.student.post(path + "/withdraw")).status_code == 200
    for viewer in (c.owner, hr):
        assert (await viewer.post(path + "/view")).status_code == 404
        assert (await viewer.post(path + "/resume-download")).status_code == 404
    assert (await _submit(c))["id"] != receipt["id"]


async def test_obsolete_receipt_requires_withdrawal_before_fresh_consent(sharing):
    c = sharing
    receipt = await _submit(c)
    path = f"{APPLICATIONS}/{receipt['id']}"
    async with c.factory() as session:
        item = await session.get(Application, UUID(receipt["id"]))
        item.report_snapshot = {
            **item.report_snapshot, "partialShare": True, "materials": [c.public]
        }
        await session.commit()
    assert (await c.student.post(APPLICATIONS, json=c.payload)).status_code == 409
    assert (await c.owner.post(path + "/view")).status_code == 404
    assert (await c.owner.post(path + "/resume-download")).status_code == 404
    assert (await c.owner.get(path + "/verification")).status_code == 404
    roster = await c.owner.get(f"/api/v1/jobs/{c.job['id']}/applications")
    assert roster.json()["data"]["total"] == 0
    assert (await c.owner.get("/api/v1/workspace/reviews")).json()["data"] == []
    assert (await c.student.post(path + "/withdraw")).status_code == 200
    fresh = await _submit(c)
    assert fresh["id"] != receipt["id"] and fresh["canDownloadResume"]
    assert len(fresh["sharedMaterialIds"]) == 3


async def test_reference_role_preserved_and_reply_requires_real_citation(sharing):
    case = sharing
    async with case.factory() as session:
        report = await session.get(MatchReport, case.rid)
        report.materials_snapshot = [
            case.resume, case.private, {**case.public, "materialRole": "reference"}
        ]
        await session.commit()
    case.payload = await application_payload(case.student, case.rid)
    created = await _submit(case)
    path = f"{APPLICATIONS}/{created['id']}"
    opened = (await case.owner.post(f"{path}/view")).json()["data"]
    item = opened["report"]["items"][0]
    assert item["evidenceList"][1]["provenance"] == "reference"
    for citation, expected in (("R1-E9", 422), ("R1-E1", 200)):
        reply = await case.owner.post(f"{path}/reply", json={
            "kind": "continue",
            "text": f"【第1项：{item['requirementTitle']}】\n请说明本人的贡献。引用编号 {citation}",
            "references": [{"requirementId": item["requirementId"], "citationIds": [citation]}],
        })
        assert reply.status_code == expected, reply.text


@pytest.mark.parametrize("source", ["report", "resume"])
@pytest.mark.parametrize("action", ["reject", "advance"])
async def test_explicit_versions_and_screening(sharing, source, action):
    from app.models.portfolio import Project, ProjectVersion, Resume, ResumeVersion
    from app.tests.submission_helpers import resume_payload
    from app.tests.test_team_consent import _job_counts, _recruitment_items

    c = sharing
    async with c.factory() as db:
        resume_version = await db.get(ResumeVersion, UUID(c.resume["id"]))
        resume = await db.get(Resume, resume_version.resume_id)
        ids = []
        for name in ("历史项目", "练习项目", "明确选择的项目"):
            project = Project(student_id=resume.student_id, name=name)
            db.add(project)
            await db.flush()
            version = ProjectVersion(project_id=project.id, version_number=1,
                                     archive_storage_key="unused", content_hash=uuid4().hex * 2,
                                     analysis_status="completed")
            db.add(version)
            await db.flush()
            ids.append(str(version.id))
        report = await db.get(MatchReport, c.rid)
        report.materials_snapshot = [
            c.resume,
            *[
                {**_project(name), "id": key}
                for name, key in zip(("历史项目", "练习项目", "明确选择的项目"), ids, strict=True)
            ],
        ]
        item = await db.scalar(select(MatchItem).where(MatchItem.report_id == c.rid))
        citation = _evidence(report.materials_snapshot[-1], 1, "引用片段")
        item.evidence_snapshot = {
            **item.evidence_snapshot,
            "evidence": citation,
            "evidenceList": [citation],
        }
        await db.commit()

    url = APPLICATIONS
    expected = [c.resume["id"], ids[-1]]
    if source == "resume":
        url += "/resume"
        payload = await resume_payload(c.student, c.rid, c.job, c.factory)
        if action == "advance":
            payload["projectVersionIds"] = ids[-1:]
        else:
            expected = expected[:1]
    else:
        payload = await application_payload(c.student, c.rid)
    payload["confirmedMaterialIds"] = expected
    for wrong in (None, [], expected[:-1], expected * 2, [*expected, ids[0]],
                  [*expected[:-1], ids[1]], [str(uuid4()), *expected[1:]]):
        changed = {**payload, "confirmedMaterialIds": wrong}
        if wrong is None:
            changed.pop("confirmedMaterialIds")
        denied = await c.student.post(url, json=changed)
        assert denied.status_code in (409, 422), denied.text
    assert (await c.student.get(APPLICATIONS + "/mine")).json()["data"]["total"] == 0
    receipt = await c.student.post(url, json=payload)
    assert receipt.status_code == 201, receipt.text
    value = receipt.json()["data"]
    assert value["sharedMaterialIds"] == expected
    path = APPLICATIONS + "/" + value["id"]
    async with c.factory() as db:
        saved = await db.get(Application, UUID(value["id"]))
        assert saved.report_snapshot["screening"] == "pending" and saved.assigned_reviewer_id
        assert [row["id"] for row in saved.report_snapshot["materials"]] == expected
        assert all(key not in str(saved.report_snapshot) for key in ids[:2])
        assert len((await db.get(MatchReport, c.rid)).materials_snapshot) == 4
    assert await _job_counts(c.hr, c.job["id"]) == (0, 0, 0)
    assert await _recruitment_items(c.hr) == []
    assert (await c.hr.get("/api/v1/notifications")).json()["data"]["items"] == []
    assert (await c.hr.get(path)).status_code == 404
    assert (await c.hr.post(path + "/view")).status_code == 404
    assert (await c.hr.post(path + "/resume-download")).status_code == 404
    opened = (await c.owner.post(path + "/view")).json()["data"]
    assert opened["screening"] == "pending" and opened["sharedMaterialIds"] == expected
    if action == "reject":
        done = await c.owner.post(
            path + "/review-decision",
            json={
                "version": opened["workflowVersion"],
                "kind": "closed_without_interview",
                "confirmed": True,
            },
        )
        assert done.status_code == 200, done.text
        assert done.json()["data"]["screening"] == "declined"
        assert (await c.student.get(path)).json()["data"]["finalResult"][
            "kind"
        ] == "closed_without_interview"
        assert await _recruitment_items(c.hr) == []
        assert await _job_counts(c.hr, c.job["id"]) == (0, 0, 0)
        assert (await c.hr.post(path + "/view")).status_code == 404
    else:
        await _create_ok(c.owner, value["id"], opened["workflowVersion"])
        assert (await _recruitment_items(c.hr))[0]["applicationId"] == value["id"]
        hr = (await c.hr.post(path + "/view")).json()["data"]
        assert hr["screening"] == "passed" and hr["sharedMaterialIds"] == expected
        assert (await c.student.post(path + "/withdraw")).status_code == 200
        assert (await c.hr.post(path + "/view")).status_code == 404
        assert (await c.owner.post(path + "/view")).status_code == 404


@pytest.mark.parametrize("first", ["list", "portrait"])
async def test_timeout_is_persisted_and_retryable_only_while_authorized(
    sharing, monkeypatch, first
):
    from app.models.analysis import AnalysisTask
    from app.models.enums import TaskStatus
    from app.models.identity import StudentProfile
    from app.tests.submission_helpers import resume_payload

    async def no_worker(*args):
        pass

    monkeypatch.setattr("app.api.v1.applications.analyze_resume", no_worker)
    c = sharing
    payload = await resume_payload(c.student, c.rid, c.job, c.factory)
    payload["confirmedMaterialIds"] = [payload["resumeVersionId"]]
    receipt = await c.student.post(
        APPLICATIONS + "/resume", json={**payload, "externalAiConsent": True}
    )
    assert receipt.status_code == 201
    aid = receipt.json()["data"]["id"]
    path = APPLICATIONS + "/" + aid
    async with c.factory() as db:
        item = await db.get(Application, UUID(aid))
        student = await db.get(StudentProfile, item.student_id)
        task = AnalysisTask(created_by=student.user_id, task_type="resume_screening",
                            status=TaskStatus.RUNNING, progress=10, current_step="核对简历",
                            input_snapshot={"applicationId": aid})
        db.add(task)
        await db.flush()
        task_id = task.id
        item.report_snapshot = {**item.report_snapshot, "analysisAt": "2000-01-01T00:00:00",
                                "analysisState": "running", "taskId": str(task_id)}
        await db.commit()

    async def read(surface):
        if surface == "list":
            rows = (await c.owner.get("/api/v1/workspace/reviews")).json()["data"]
            row = next(row for row in rows if row["applicationId"] == aid)
            assert "coverage" not in row
            return row["analysisState"]
        return (await c.owner.post(path + "/view")).json()["data"]["report"]["analysisState"]

    assert await read(first) == "failed"
    async with c.factory() as db:
        assert (await db.get(Application, UUID(aid))).report_snapshot["analysisState"] == "failed"
        assert (await db.get(AnalysisTask, task_id)).status == TaskStatus.FAILED
    assert await read("portrait" if first == "list" else "list") == "failed"
    assert (await c.hr.post(path + "/resume-analysis")).status_code == 404
    assert (await c.owner.post(path + "/resume-analysis")).status_code == 202
    assert await read("list") == await read("portrait") == "pending"
    assert (await c.owner.post(path + "/resume-analysis")).status_code == 409
    assert (await c.student.post(path + "/withdraw")).status_code == 200
    assert (await c.owner.post(path + "/resume-analysis")).status_code == 404


async def test_ambiguous_manifest_cannot_create_a_receipt(sharing):
    c = sharing
    for materials in (
        [], [c.resume, c.resume], [c.resume, {**c.resume, "id": str(uuid4())}],
        [{**c.public, "contentHash": ""}], [{**c.public, "versionNumber": 0}],
        [{**c.public, "kind": "other"}],
    ):
        async with c.factory() as session:
            report = await session.get(MatchReport, c.rid)
            report.materials_snapshot = materials
            await session.commit()
        payload = await application_payload(c.student, c.rid)
        response = await c.student.post(APPLICATIONS, json=payload)
        assert response.status_code == (409 if payload["confirmedMaterialIds"] else 422)
    async with c.factory() as session:
        assert await session.scalar(select(Application.id)) is None
