"""Exercise material authorization against isolated SQLite and synthetic reports."""

import json
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app.models.analysis import AnalysisTask, MatchItem, MatchReport
from app.models.recruitment import Application
from app.tests.submission_helpers import application_payload
from app.tests.test_applications_api import close, setup
from app.tests.test_recruitment_v3 import _handoff, _hr_member

APPLICATIONS = "/api/v1/applications"
HIDDEN = "unshared-material-canary"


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
        "contextNote": HIDDEN, "explanation": HIDDEN,
    }


@pytest.fixture
async def sharing(jobs_db, tmp_path, monkeypatch):
    owner, student, outsider, job, rid, _, raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        public, private = _project("授权项目"), _project(HIDDEN)
        public_entry = _evidence(public, 1, "print('shared')")
        private_entry = _evidence(private, 2, HIDDEN)
        async with factory() as session:
            report = await session.get(MatchReport, rid)
            resume = report.materials_snapshot[0]
            report.materials_snapshot = [resume, private, public]
            report.job_snapshot = {
                **report.job_snapshot,
                "requirements": [{**job["requirements"][0], "extra": HIDDEN}],
            }
            report.summary = HIDDEN
            report.overall_score = 94.125
            report.gaps = report.claimed_only = [HIDDEN]
            report.analysis_metadata = {
                "model": HIDDEN, "provider": HIDDEN, "usage": {"hidden": HIDDEN},
                "modelToolCalls": [{"path": private_entry["filePath"]}],
            }
            item = await session.scalar(select(MatchItem).where(MatchItem.report_id == rid))
            item.verdict, item.explanation, item.formula_version = "supported", HIDDEN, HIDDEN
            item.final_score, item.rule_base_score, item.ai_confidence = 84.125, 0.84375, 0.93275
            item.evidence_snapshot = {
                **item.evidence_snapshot,
                "claimText": HIDDEN,
                "evidence": private_entry,
                "evidenceList": [
                    private_entry, public_entry,
                    # Neither a path alone nor a conflicting version prefix is sufficient.
                    {**_evidence(public, 3, HIDDEN), "projectVersionId": None},
                    {**_evidence(private, 4, HIDDEN), "projectVersionId": public["id"]},
                ],
                "ai": {
                    "status": "validated", "explanation": HIDDEN, "citationIds": ["R1-E2"],
                    "informationGap": HIDDEN, "suggestion": HIDDEN,
                    "fileSourceCoverage": [{"filePath": private_entry["filePath"]}],
                },
            }
            await session.commit()
        yield SimpleNamespace(
            owner=owner, student=student, outsider=outsider, job=job, rid=rid,
            payload=await application_payload(student, rid), factory=factory, raw=raw,
            resume=resume, public=public, private=private, app=jobs_db[0],
        )
    finally:
        await close(owner, student, outsider)


async def _submit(case, *materials):
    payload = dict(case.payload)
    if materials:
        payload["sharedMaterialIds"] = [m["id"] for m in materials]
    response = await case.student.post(APPLICATIONS, json=payload)
    assert response.status_code == 201, response.text
    return response.json()["data"]


def _no_hidden_data(data, *materials):
    serialized = json.dumps(data, ensure_ascii=False)
    for forbidden in (HIDDEN, "94.125", "84.125", "0.84375", "0.93275", "R1-E2"):
        assert forbidden not in serialized
    for material in materials:
        for key in ("id", "title", "contentHash"):
            assert material[key] not in serialized


async def test_scoped_entry_never_falls_back_to_whole_report(sharing):
    c = sharing
    route = APPLICATIONS + "/scoped"
    pid = c.public["id"]
    valid = {**c.payload, "sharedMaterialIds": [pid]}
    for invalid in (
        c.payload,
        {**c.payload, "sharedMaterialId": [pid]},
        {**valid, "sharedMaterialIds": []},
        {**valid, "sharedMaterialIds": [pid, pid]},
        {**valid, "shareConsent": 1},
        {**valid, "shareConsent": "true"},
        {**valid, "shareConsent": False},
    ):
        assert (await c.student.post(route, json=invalid)).status_code == 422
    response = await c.student.post(route, json=valid)
    assert response.status_code == 201, response.text
    saved = response.json()["data"]
    assert saved["sharedMaterialIds"] == [pid]
    assert saved["partialShare"] and not saved["canDownloadResume"]
    assert (await c.student.post(APPLICATIONS, json=c.payload)).status_code == 409


async def test_reject_invalid_scope_before_writing_or_replaying(sharing):
    case = sharing
    pid = case.public["id"]
    for invalid in (None, [], False, pid, {}, [None], [1], [True], ["bad-id"],
                    [pid, pid.upper()], [pid, str(uuid4())]):
        response = await case.student.post(
            APPLICATIONS, json={**case.payload, "sharedMaterialIds": invalid}
        )
        assert response.status_code == 422, response.text
    duplicate_alias = {
        **case.payload, "sharedMaterialIds": [pid], "shared_material_ids": [case.private["id"]],
    }
    assert (await case.student.post(APPLICATIONS, json=duplicate_alias)).status_code == 422
    async with case.factory() as session:
        report = await session.get(MatchReport, case.rid)
        report.materials_snapshot = [*report.materials_snapshot, {**case.private, "id": pid}]
        await session.commit()
    response = await case.student.post(
        APPLICATIONS, json={**case.payload, "sharedMaterialIds": [pid]}
    )
    assert response.status_code == 422
    async with case.factory() as session:
        assert await session.scalar(select(Application.id)) is None


async def test_project_only_freezes_filtered_snapshot_and_hr_inherits_scope(sharing):
    case = sharing
    created = await _submit(case, case.public)
    aid = created["id"]
    path = f"{APPLICATIONS}/{aid}"
    hr = await _hr_member(case.app, case.factory, case.job, "shared-hr@example.com")
    try:
        assert (await hr.post(f"{path}/view")).status_code == 404
        opened = (await case.owner.post(f"{path}/view")).json()["data"]
        snapshot = opened["report"]
        assert [row["id"] for row in snapshot["materials"]] == [case.public["id"]]
        row = snapshot["items"][0]
        assert [entry["snippet"] for entry in row["evidenceList"]] == ["print('shared')"]
        assert row.get("claimText") is None
        assert row.get("ruleBaseScore") is row.get("finalScore") is row.get("aiConfidence") is None
        assert row.get("evidenceLevel") is None and row.get("verdict") != "supported"
        async with case.factory() as session:
            saved = await session.get(Application, UUID(aid))
            assert saved.report_snapshot == snapshot
            source = await session.get(MatchReport, case.rid)
            assert source.summary == HIDDEN and len(source.materials_snapshot) == 3
            source.summary = "后续修改"
            await session.commit()
        handed = await _handoff(case.owner, aid, opened["workflowVersion"], True)
        hr_opened = (await hr.post(f"{path}/view")).json()["data"]
        assert hr_opened["report"] == snapshot
        listing = f"/api/v1/jobs/{case.job['id']}/applications"
        for params in ({"q": HIDDEN}, {"verdict": "supported"}):
            filtered = (await case.owner.get(listing, params=params)).json()["data"]
            assert filtered["total"] == 0
        counts = (await case.owner.get(f"{listing}/evidence-counts")).json()["data"]
        assert counts["requirements"][0]["buckets"]["unrecorded"] == [aid]
        for data in (
            created, opened, handed, hr_opened, (await case.student.get(path)).json()["data"],
            (await case.owner.get(listing)).json()["data"]["items"][0],
        ):
            _no_hidden_data(data, case.private, case.resume)
            assert data["partialShare"] is True and data["canDownloadResume"] is False
            assert data["sharedMaterialIds"] == [case.public["id"]]
            assert data["overallScore"] is None
            assert all(
                d["score"] is None and d["evidenceLevel"] is None for d in data["dimensions"]
            )
        for viewer in (case.owner, hr):
            assert (await viewer.post(f"{path}/resume-download")).status_code == 404
            assert (await viewer.get(f"/api/v1/match-reports/{case.rid}")).status_code == 404
            assert (await viewer.get(f"{path}/verification")).status_code == 409
            denied = await viewer.post(f"{path}/verification", json={"externalAiConsent": True})
            assert denied.status_code == 409 and "部分" in denied.text
        async with case.factory() as session:
            assert await session.scalar(
                select(AnalysisTask.id).where(AnalysisTask.task_type == "application_verification")
            ) is None
        assert (await case.student.post(f"{path}/withdraw")).status_code == 200
        assert (await hr.post(f"{path}/view")).status_code == 404
    finally:
        await hr.aclose()


async def test_resume_only_then_withdraw_and_resubmit_different_scope(sharing):
    case = sharing
    created = await _submit(case, case.resume)
    path = f"{APPLICATIONS}/{created['id']}"
    assert created["partialShare"] and created["canDownloadResume"]
    assert (await _submit(case, case.resume))["id"] == created["id"]
    assert (await case.student.post(APPLICATIONS, json=case.payload)).status_code == 409
    for ids in ([], [str(uuid4())], [case.public["id"]], [case.resume["id"], case.public["id"]]):
        response = await case.student.post(
            APPLICATIONS, json={**case.payload, "sharedMaterialIds": ids}
        )
        assert response.status_code == (409 if case.public["id"] in ids else 422)
    opened = (await case.owner.post(f"{path}/view")).json()["data"]
    _no_hidden_data(opened, case.private, case.public)
    assert opened["report"]["items"] == []
    assert (await case.owner.post(f"{path}/resume-download")).content == case.raw
    withdrawn = (await case.student.post(f"{path}/withdraw")).json()["data"]
    assert withdrawn["canDownloadResume"] is False
    assert (await case.owner.post(f"{path}/resume-download")).status_code == 404
    new = await _submit(case, case.public, case.private)
    assert new["id"] != created["id"] and not new["canDownloadResume"]
    assert (await _submit(case, case.private, case.public))["id"] == new["id"]


async def test_reference_role_preserved_and_reply_cannot_link_hidden_citations(sharing):
    case = sharing
    async with case.factory() as session:
        report = await session.get(MatchReport, case.rid)
        report.materials_snapshot = [
            case.resume, case.private, {**case.public, "materialRole": "reference"}
        ]
        await session.commit()
    case.payload = await application_payload(case.student, case.rid)
    created = await _submit(case, case.public, case.resume)
    path = f"{APPLICATIONS}/{created['id']}"
    opened = (await case.owner.post(f"{path}/view")).json()["data"]
    _no_hidden_data(opened, case.private)
    assert opened["canDownloadResume"] and opened["partialShare"]
    item = opened["report"]["items"][0]
    assert item["evidenceList"][0]["provenance"] == "reference"
    for citation, expected in (("R1-E2", 422), ("R1-E1", 200)):
        reply = await case.owner.post(f"{path}/reply", json={
            "kind": "continue",
            "text": f"【第1项：{item['requirementTitle']}】\n请说明本人的贡献。引用编号 {citation}",
            "references": [{"requirementId": item["requirementId"], "citationIds": [citation]}],
        })
        assert reply.status_code == expected, reply.text


@pytest.mark.parametrize("explicit", [True, False])
async def test_full_scope_and_legacy_omission_remain_compatible(sharing, explicit):
    case = sharing
    all_materials = (case.public, case.resume, case.private)
    created = await _submit(case, *(all_materials if explicit else ()))
    assert not created["partialShare"] and created["canDownloadResume"]
    assert set(created["sharedMaterialIds"]) == {row["id"] for row in all_materials}
    assert (await _submit(case, *all_materials))["id"] == (await _submit(case))["id"]
    conflict = await case.student.post(
        APPLICATIONS, json={**case.payload, "sharedMaterialIds": [case.resume["id"]]}
    )
    assert conflict.status_code == 409
    opened = (await case.owner.post(f"{APPLICATIONS}/{created['id']}/view")).json()["data"]
    assert opened["report"]["summary"] == HIDDEN and opened["overallScore"] == 94.125
    assert opened["report"]["items"][0]["aiExplanation"] == HIDDEN
