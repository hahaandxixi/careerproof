"""Paired packs and repeatable imports, verified without paid AI or a live server."""

import importlib.util
import json
from pathlib import Path
from zipfile import ZipFile

import httpx
import pytest

from evals.seed_role_materials import DESCRIPTION, seed

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location("role_packs", ROOT / "demo/build_role_packs.py")
packs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packs)

PUBLIC_ASSETS = ROOT / "jianli/public/demo-assets"
BANNED_ZIP_MARKERS = tuple(
    marker.encode("utf-8")
    for marker in (
        "合成演示", "合成验收", "离线合成", "演示学生", "演示企业", "合成静态测试作品",
        "（合成）", "(合成)", "合成", "测试同学", "虚构", "测试案例", "演示",
    )
)


def test_nine_packs_match_jobs_and_named_versions(tmp_path):
    cases = packs.build(tmp_path)
    public_assets = PUBLIC_ASSETS / "cases"
    assert len(cases) == 9
    assert json.loads((public_assets / "catalog.json").read_text("utf-8")) == cases
    for case in cases:
        resume = (tmp_path / case["resumeFilename"]).read_text("utf-8")
        steps = (tmp_path / case["scriptFilename"]).read_text("utf-8")
        assert "仅供练习" in resume and "不代表真实个人" in resume
        assert "样例简历" in case["resumeName"] and "样例项目" in case["projectName"]
        assert (public_assets / case["resumeFilename"]).read_text("utf-8") == resume
        for text in (resume, steps, case["boundary"]):
            assert not any(marker in text.encode("utf-8") for marker in BANNED_ZIP_MARKERS)
        assert case["caseId"] in resume and case["projectFilename"] in resume
        assert case["resumeName"] in steps and case["projectName"] in steps
        assert case["jobTitle"] in steps
        assert "选择云栈科技的同名岗位" in steps
        assert "合成演示" not in steps and "演示学生" not in steps
        assert (public_assets / case["scriptFilename"]).read_text("utf-8") == steps
        with ZipFile(tmp_path / case["projectFilename"]) as bundle:
            assert bundle.testzip() is None
            notes = bundle.read("案例说明.txt").decode("utf-8")
            assert case["resumeFilename"] in notes
            assert f"配套岗位：{case['jobTitle']}" in notes.splitlines()
            assert len(bundle.namelist()) >= 2
            if case["slug"] == "backend":
                assert {"app.py", "database.py", "test_app.py"} <= set(bundle.namelist())
            if case["slug"] == "frontend":
                assert "TaskList.tsx" in bundle.namelist()
            if case["slug"] == "qa":
                assert "test_tasks.py" in bundle.namelist()
            if case["slug"] == "data-engineering":
                assert "pipeline.py" in bundle.namelist()
            if case["slug"] in {"product", "operations"}:
                assert "作品说明.txt" in bundle.namelist()
    # Fixed archive metadata yields reproducible downloads.
    before = {
        case["projectFilename"]: (tmp_path / case["projectFilename"]).read_bytes() for case in cases
    }
    packs.build(tmp_path)
    assert all((tmp_path / name).read_bytes() == value for name, value in before.items())


def test_shipped_zip_members_use_clean_display_copy():
    cases = PUBLIC_ASSETS / "cases"
    catalog = json.loads((cases / "catalog.json").read_text("utf-8"))
    expected_titles = {case["projectFilename"]: case["jobTitle"] for case in catalog}
    expected_titles[packs.REDIS_FOLLOW_UP] = next(
        case["jobTitle"] for case in catalog if case["slug"] == "backend"
    )
    archives = sorted(PUBLIC_ASSETS.rglob("*.zip"))
    assert set(expected_titles) <= {archive.name for archive in archives if archive.parent == cases}
    for archive in archives:
        with ZipFile(archive) as bundle:
            for member in bundle.infolist():
                if member.is_dir():
                    continue
                content = bundle.read(member)
                assert not any(marker in content for marker in BANNED_ZIP_MARKERS), (
                    archive.name, member.filename
                )
            if archive.parent == cases and archive.name in expected_titles:
                notes = bundle.read("案例说明.txt").decode("utf-8")
                assert f"配套岗位：{expected_titles[archive.name]}" in notes.splitlines()


def case_fixture():
    return packs.load_cases()[0][0]


def test_completed_named_pair_reused_without_upload_or_model_calls(tmp_path):
    case = case_fixture()
    calls = []

    def handler(request):
        assert request.method == "GET"
        calls.append(request.url.path)
        if request.url.path.endswith("/resumes"):
            payload = [
                {
                    "title": case["resumeName"],
                    "versions": [
                        {
                            "id": "resume-v1",
                            "originalFilename": case["resumeFilename"],
                            "status": "completed",
                        }
                    ],
                }
            ]
        else:
            assert request.url.path.endswith("/projects")
            payload = [
                {
                    "id": "project",
                    "name": case["projectName"],
                    "description": DESCRIPTION,
                    "versions": [
                        {
                            "id": "project-v1",
                            "originalFilename": case["projectFilename"],
                            "status": "completed",
                        }
                    ],
                }
            ]
        return httpx.Response(200, json={"data": payload})

    records = []
    with httpx.Client(
        base_url="http://localhost/api/v1", transport=httpx.MockTransport(handler)
    ) as client:
        seed(client, [case], tmp_path, records)
    assert records[0]["resumeReused"] and records[0]["projectReused"]
    assert records[0]["stage"] == "completed" and calls == ["/api/v1/resumes", "/api/v1/projects"]


@pytest.mark.parametrize("fault", ["duplicate", "failed", "wrong_filename"])
def test_import_refuses_ambiguous_or_broken_existing_resume_without_upload(fault, tmp_path):
    case = case_fixture()
    resume = {
        "title": case["resumeName"],
        "versions": [
            {
                "id": "v1",
                "originalFilename": case["resumeFilename"],
                "status": "completed",
            }
        ],
    }
    if fault == "failed":
        resume["versions"][0]["status"] = "failed"
    if fault == "wrong_filename":
        resume["versions"][0]["originalFilename"] = "other.txt"

    def handler(request):
        assert request.method == "GET"
        payload = (
            ([resume, resume] if fault == "duplicate" else [resume])
            if request.url.path.endswith("/resumes")
            else []
        )
        return httpx.Response(200, json={"data": payload})

    with (
        httpx.Client(
            base_url="http://localhost/api/v1", transport=httpx.MockTransport(handler)
        ) as client,
        pytest.raises(ValueError),
    ):
        seed(client, [case], tmp_path, [])


def test_new_pair_uploads_with_named_files_to_correct_endpoints(monkeypatch, tmp_path):
    case = case_fixture()
    packs.build(tmp_path)
    requests = []

    def handler(request):
        requests.append(request)
        path = request.url.path
        if request.method == "GET":
            payload = []
        elif path.endswith("/resumes"):
            payload = {"versionId": "resume-v1", "taskId": "resume-task"}
        elif path.endswith("/projects"):
            created = json.loads(request.content)
            assert created["name"] == case["projectName"]
            assert created["description"] == DESCRIPTION
            payload = {"id": "project", **created}
        else:
            payload = {"versionId": "project-v1", "taskId": "project-task"}
        return httpx.Response(200, json={"data": payload})

    completed = []
    monkeypatch.setattr(
        "evals.seed_role_materials.wait", lambda _c, task, timeout: completed.append(task)
    )
    records = []
    with httpx.Client(
        base_url="http://localhost/api/v1", transport=httpx.MockTransport(handler)
    ) as client:
        seed(client, [case], tmp_path, records)
    uploads = [
        r
        for r in requests
        if r.method == "POST" and "multipart/form-data" in r.headers.get("content-type", "")
    ]
    assert len(uploads) == 2
    assert case["resumeFilename"].encode() in uploads[0].content
    assert case["projectFilename"].encode() in uploads[1].content
    assert completed == ["resume-task", "project-task"]
    assert records[0]["resumeVersionId"] == "resume-v1"
    assert records[0]["projectVersionId"] == "project-v1"
