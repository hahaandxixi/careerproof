"""Process-level memoization: verified ONNX session, document windows, AST.

These tests pin the two properties the caches must never trade away:
unchanged sources are not re-verified or re-parsed, and a changed, deleted or
re-written file is always detected before a cached result is reused.
"""

from __future__ import annotations

import hashlib
import sys
import types
from uuid import uuid4

import pytest

from app.tools import code_analyzer, semantic_retrieval
from app.tools.code_analyzer import ProjectFileSnapshot, find_evidence
from app.tools.matcher import RequirementInput
from app.tools.semantic_retrieval import (
    REQUIRED_MODEL_FILES,
    clear_local_model_cache,
    document_windows,
    load_local_model,
    model_directory,
    retrieve_semantic_candidates,
)

MODEL_BYTES = b"pinned-onnx-payload"


class FakeTextEmbedding:
    """Stand-in for fastembed.TextEmbedding; records construction only."""

    instances: list[FakeTextEmbedding] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        FakeTextEmbedding.instances.append(self)

    def embed(self, documents):
        for _ in documents:
            yield [1.0, 0.0]


class FakeEmbedder:
    def embed(self, documents):
        for _ in documents:
            yield [1.0, 0.0]


@pytest.fixture(autouse=True)
def isolated_model_cache(monkeypatch):
    FakeTextEmbedding.instances.clear()
    monkeypatch.setitem(
        sys.modules, "fastembed", types.SimpleNamespace(TextEmbedding=FakeTextEmbedding)
    )
    clear_local_model_cache()
    yield
    clear_local_model_cache()


def install_model(tmp_path, payload: bytes = MODEL_BYTES):
    location = model_directory(tmp_path)
    location.mkdir(parents=True, exist_ok=True)
    for name in REQUIRED_MODEL_FILES:
        data = payload if name == "model_optimized.onnx" else b"{}"
        (location / name).write_bytes(data)
    return location


def pin_checksum(monkeypatch, payload: bytes) -> None:
    monkeypatch.setattr(
        semantic_retrieval, "MODEL_SHA256", hashlib.sha256(payload).hexdigest()
    )


def test_unchanged_pinned_model_is_loaded_once(monkeypatch, tmp_path):
    install_model(tmp_path)
    pin_checksum(monkeypatch, MODEL_BYTES)

    first = load_local_model(tmp_path)
    second = load_local_model(tmp_path)

    assert first is second
    assert len(FakeTextEmbedding.instances) == 1
    assert FakeTextEmbedding.instances[0].kwargs["local_files_only"] is True
    assert FakeTextEmbedding.instances[0].kwargs["specific_model_path"] == str(
        model_directory(tmp_path)
    )


def test_rewritten_model_file_is_verified_again(monkeypatch, tmp_path):
    location = install_model(tmp_path)
    pin_checksum(monkeypatch, MODEL_BYTES)
    first = load_local_model(tmp_path)

    tampered = b"replaced-onnx-payload-with-other-bytes"
    (location / "model_optimized.onnx").write_bytes(tampered)
    with pytest.raises(ValueError, match="checksum mismatch"):
        load_local_model(tmp_path)
    assert FakeTextEmbedding.instances == [first]

    pin_checksum(monkeypatch, tampered)
    rebuilt = load_local_model(tmp_path)
    assert rebuilt is not first
    assert len(FakeTextEmbedding.instances) == 2


def test_deleted_model_file_is_not_masked_by_the_cache(monkeypatch, tmp_path):
    location = install_model(tmp_path)
    pin_checksum(monkeypatch, MODEL_BYTES)
    load_local_model(tmp_path)

    (location / "tokenizer.json").unlink()
    with pytest.raises(FileNotFoundError, match="not installed"):
        load_local_model(tmp_path)
    assert len(FakeTextEmbedding.instances) == 1


def test_model_cache_is_cleared_explicitly(monkeypatch, tmp_path):
    install_model(tmp_path)
    pin_checksum(monkeypatch, MODEL_BYTES)

    first = load_local_model(tmp_path)
    clear_local_model_cache()
    second = load_local_model(tmp_path)

    assert second is not first
    assert len(FakeTextEmbedding.instances) == 2


def test_semantic_retrieval_reuses_supplied_windows(monkeypatch):
    files = [
        ProjectFileSnapshot(
            "project/README.md",
            "订单写入失败时撤销库存扣减，两个变更要么一起成功，要么都不生效。\n",
        )
    ]
    requirement = RequirementInput(uuid4(), "保证事务一致性", "事务一致性", 5)
    windows = document_windows(files)
    assert len(windows) == 1

    def explosive(_files):
        raise AssertionError("documents must not be split twice in one report")

    monkeypatch.setattr(semantic_retrieval, "_windows", explosive)
    found, window_count = retrieve_semantic_candidates(
        [requirement], files, FakeEmbedder(), windows=windows
    )

    assert window_count == 1
    assert found[requirement.id][0].file_path == "project/README.md"
    assert "撤销库存扣减" in found[requirement.id][0].snippet


def test_code_analyzer_parses_each_source_once(monkeypatch):
    code_analyzer._parsed_python.cache_clear()
    code_analyzer._analysis_text_cached.cache_clear()
    parsed: list[int] = []
    original = code_analyzer.ast.parse

    def counting_parse(*args, **kwargs):
        parsed.append(1)
        return original(*args, **kwargs)

    monkeypatch.setattr(code_analyzer.ast, "parse", counting_parse)
    source = (
        "from fastapi import FastAPI\n"
        "app = FastAPI()\n\n"
        "def handler(payload):\n"
        '    """Docstring mentions Redis and SELECT."""\n'
        "    return {'ok': payload is not None}\n\n"
        "@app.get('/health')\n"
        "def health():\n"
        "    return {'ok': True}\n"
    )
    files = [ProjectFileSnapshot(f"app/module_{index}.py", source) for index in range(3)]

    first = [
        find_evidence(files, skill, title)
        for skill, title in (("Python", "实现接口"), ("FastAPI", "开发接口"), ("pytest", "测试"))
    ]
    again = [
        find_evidence(files, skill, title)
        for skill, title in (("Python", "实现接口"), ("FastAPI", "开发接口"), ("pytest", "测试"))
    ]

    # One parse for one distinct source, no matter how many skills scan it.
    assert len(parsed) == 1
    assert first == again
    assert any(item.evidence_type == "fastapi_route" for item in first[1])
