"""Optional, local semantic recall over bounded project documentation.

The ONNX model never sees material outside the isolated analysis worker. Its
hits are source-exact, low-strength candidates; they cannot change rule scores.
"""

from __future__ import annotations

import hashlib
import logging
import math
from collections.abc import Iterable
from functools import lru_cache
from pathlib import Path, PurePosixPath
from typing import Protocol
from uuid import UUID

from app.tools.code_analyzer import CodeEvidence, ProjectFileSnapshot
from app.tools.hybrid_retrieval import lexical_terms, retrieval_caveat
from app.tools.matcher import RequirementInput, RuleEvidence, check_requirement

logger = logging.getLogger(__name__)

_MODEL_STATS = {"hits": 0, "misses": 0}


def local_model_stats() -> dict:
    """Read-only hit/miss counters for the verified local model session.

    The ONNX session still lives only inside the isolated analysis worker; this
    is observability for the existing process-wide cache, not a resident
    process or a new lifetime.
    """
    info = _verified_local_model.cache_info()
    return {
        "hits": _MODEL_STATS["hits"],
        "misses": _MODEL_STATS["misses"],
        "cacheHits": info.hits,
        "cacheMisses": info.misses,
        "cacheSize": info.currsize,
        "cacheLimit": info.maxsize,
    }


def reset_local_model_stats() -> None:
    """Clear the observability counters without dropping the cached session."""
    for key in _MODEL_STATS:
        _MODEL_STATS[key] = 0

MODEL_NAME = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
MODEL_REPOSITORY = "qdrant/paraphrase-multilingual-MiniLM-L12-v2-onnx-Q"
MODEL_REVISION = "faf4aa4225822f3bc6376869cb1164e8e3feedd0"
MODEL_SHA256 = "634d0f66c29dc934c8fa72b8a4fe91dd4d420a22f1d82a241058d4316e659a99"
VERSION = "multilingual-minilm-docs-v1"
MAX_DOCUMENT_FILES = 64
MAX_WINDOWS_PER_FILE = 24
MAX_WINDOWS = 128
MAX_REQUIREMENTS = 8
MAX_HITS_PER_REQUIREMENT = 2
MIN_SIMILARITY = 0.33
DOCUMENT_SUFFIXES = {".md", ".txt", ".rst"}


class Embedder(Protocol):
    def embed(self, documents: list[str]) -> Iterable: ...


def model_directory(cache_dir: Path) -> Path:
    return (
        cache_dir
        / "models--qdrant--paraphrase-multilingual-MiniLM-L12-v2-onnx-Q"
        / "snapshots"
        / MODEL_REVISION
    )


def model_available(cache_dir: Path) -> bool:
    return (model_directory(cache_dir) / "model_optimized.onnx").is_file()


REQUIRED_MODEL_FILES = (
    "model_optimized.onnx",
    "tokenizer.json",
    "tokenizer_config.json",
    "config.json",
    "special_tokens_map.json",
)


def _model_fingerprint(location: Path) -> tuple[tuple[str, int, int], ...]:
    """Identity of the pinned files: a re-written or replaced file changes it."""
    fingerprint = []
    for name in REQUIRED_MODEL_FILES:
        path = location / name
        try:
            stat = path.stat()
        except OSError as exc:
            raise FileNotFoundError("Local semantic model is not installed") from exc
        if not path.is_file():
            raise FileNotFoundError("Local semantic model is not installed")
        fingerprint.append((name, stat.st_size, stat.st_mtime_ns))
    return tuple(fingerprint)


@lru_cache(maxsize=4)
def _verified_local_model(
    location_key: str, fingerprint: tuple[tuple[str, int, int], ...]
) -> Embedder:
    # Called only after the caller stat-ed the pinned files. The fingerprint is
    # part of the key, so a replaced or rewritten model is hashed again before
    # it is ever loaded; a cached session is only reused for identical bytes.
    del fingerprint
    location = Path(location_key)
    digest = hashlib.sha256()
    with (location / "model_optimized.onnx").open("rb") as model_file:
        for block in iter(lambda: model_file.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != MODEL_SHA256:
        raise ValueError("Local semantic model checksum mismatch")
    from fastembed import TextEmbedding

    return TextEmbedding(
        model_name=MODEL_NAME,
        specific_model_path=str(location),
        local_files_only=True,
        threads=2,
    )


def load_local_model(cache_dir: Path) -> Embedder:
    """Load a pinned, checksum-verified model without any runtime download.

    The verified ONNX session is reused process-wide for the same resolved
    cache directory and model file fingerprint, so repeated reports no longer
    re-hash hundreds of MB. Any missing, truncated or re-written file changes
    the fingerprint and is validated again before use.
    """
    location = model_directory(cache_dir)
    fingerprint = _model_fingerprint(location)
    try:
        location_key = str(location.resolve(strict=False))
    except OSError:
        location_key = str(location)
    before = _verified_local_model.cache_info()
    model = _verified_local_model(location_key, fingerprint)
    after = _verified_local_model.cache_info()
    if after.hits > before.hits:
        _MODEL_STATS["hits"] += 1
        logger.debug("semantic model cache hit: %s", location.name)
    else:
        _MODEL_STATS["misses"] += 1
        logger.debug("semantic model cache miss (verified load): %s", location.name)
    return model


def clear_local_model_cache() -> None:
    """Drop cached sessions; tests use this to force a fresh verification."""
    _verified_local_model.cache_clear()


def _windows(files: list[ProjectFileSnapshot]) -> list[tuple[ProjectFileSnapshot, int, str]]:
    windows: list[tuple[ProjectFileSnapshot, int, str]] = []
    accepted_files = 0
    for file in files:
        path = PurePosixPath(file.path.replace("\\", "/"))
        if path.suffix.lower() not in DOCUMENT_SUFFIXES:
            continue
        if path.name.lower() in {"license.txt", "license.md", "requirements.txt"}:
            continue
        accepted_files += 1
        if accepted_files > MAX_DOCUMENT_FILES:
            break
        lines = file.content.splitlines()
        per_file = 0
        for offset in range(0, len(lines), 2):
            if per_file >= MAX_WINDOWS_PER_FILE or len(windows) >= MAX_WINDOWS:
                break
            slice_lines = lines[offset : offset + 3]
            first = next((index for index, line in enumerate(slice_lines) if line.strip()), None)
            if first is None:
                continue
            anchor = offset + first + 1
            content = "\n".join(slice_lines[first:]).strip()
            if len(content) < 20 or len(content) > 1000:
                continue
            windows.append((file, anchor, content))
            per_file += 1
        if len(windows) >= MAX_WINDOWS:
            break
    return windows


def document_windows(
    files: list[ProjectFileSnapshot],
) -> list[tuple[ProjectFileSnapshot, int, str]]:
    """Bounded documentation windows; computed once and shared with retrieval."""
    return _windows(files)


def has_document_windows(files: list[ProjectFileSnapshot]) -> bool:
    return bool(document_windows(files))


def _cosine(left, right) -> float:
    dot = sum(float(a) * float(b) for a, b in zip(left, right, strict=True))
    left_norm = math.sqrt(sum(float(a) * float(a) for a in left))
    right_norm = math.sqrt(sum(float(b) * float(b) for b in right))
    return dot / (left_norm * right_norm) if left_norm and right_norm else 0.0


def semantic_requirements(
    requirements: list[RequirementInput],
    files: list[ProjectFileSnapshot],
    checked: dict[UUID, RuleEvidence] | None = None,
) -> list[RequirementInput]:
    """Search gaps first, then partial findings. Keep the input order on ties."""
    if len(requirements) <= MAX_REQUIREMENTS:
        return requirements

    def priority(req):
        facts = checked[req.id] if checked is not None else check_requirement(req, files)
        if not facts.direct:
            return 0
        return 2 if facts.direct[0].strength == "high" else 1

    return sorted(requirements, key=priority)[:MAX_REQUIREMENTS]


def _line_offset(content: str, query: set[str]) -> int:
    """Locate a sentence inside the matched three-line window, skipping short headings."""
    lines = content.splitlines()
    if len(lines) < 2:
        return 0

    def rank(index):
        line = lines[index].strip()
        return (
            bool(retrieval_caveat(line)), len(line) >= 12 and not line.startswith("#"),
            len(query & lexical_terms(line)), len(line),
        )

    return max(range(len(lines)), key=rank)


def retrieve_semantic_candidates(
    requirements: list[RequirementInput],
    files: list[ProjectFileSnapshot],
    model: Embedder,
    *,
    windows: list[tuple[ProjectFileSnapshot, int, str]] | None = None,
) -> tuple[dict[UUID, list[CodeEvidence]], int]:
    """Find paraphrased documentation candidates; never infer implementation.

    ``windows`` lets a caller reuse the already-sliced list so one report does
    not split the same bounded documents twice.
    """
    windows = _windows(files) if windows is None else windows
    if not windows:
        return {}, 0
    selected_requirements = semantic_requirements(requirements, files)
    if not selected_requirements:
        return {}, len(windows)
    queries = [f"{item.skill}：{item.title}" for item in selected_requirements]
    texts = [*queries, *(content for _, _, content in windows)]
    vectors = []
    for start in range(0, len(texts), 32):
        vectors.extend(model.embed(texts[start : start + 32]))
    if len(vectors) != len(queries) + len(windows):
        raise ValueError("Semantic model returned an incomplete batch")
    dimensions = len(vectors[0])
    if not dimensions or any(
        len(vector) != dimensions
        or any(not math.isfinite(float(value)) for value in vector)
        for vector in vectors
    ):
        raise ValueError("Semantic model returned invalid vectors")
    found: dict[UUID, list[CodeEvidence]] = {}
    document_vectors = vectors[len(queries) :]
    lines_by_path: dict[str, list[str]] = {}
    warnings = [retrieval_caveat(content) for _, _, content in windows]
    for requirement, query_vector in zip(selected_requirements, vectors, strict=False):
        ranked = sorted(
            (
                (_cosine(query_vector, vector), index)
                for index, vector in enumerate(document_vectors)
            ),
            reverse=True,
        )
        # Promote the best non-caveated match, retaining the highest-similarity
        # counterexample in the other slot when it originally ranked first.
        eligible = [i for similarity, i in ranked if similarity >= MIN_SIMILARITY]
        first = next((i for i in eligible if not warnings[i]), None)
        if first is not None:
            eligible.remove(first)
            eligible.insert(0, first)
        query_terms = lexical_terms(requirement.title)
        hits: list[CodeEvidence] = []
        seen_anchors: set[tuple[str, int]] = set()
        for index in eligible:
            file, anchor, content = windows[index]
            anchor += _line_offset(content, query_terms)
            path = file.path.replace("\\", "/")
            if (path, anchor) in seen_anchors:
                continue
            seen_anchors.add((path, anchor))
            file_lines = lines_by_path.get(path)
            if file_lines is None:
                file_lines = file.content.splitlines()
                lines_by_path[path] = file_lines
            line = file_lines[anchor - 1]
            hits.append(
                CodeEvidence(
                    skill=requirement.skill,
                    evidence_type="semantic_document_candidate",
                    file_path=path,
                    line_start=anchor,
                    line_end=anchor,
                    snippet=line.strip()[:240],
                    strength="low",
                    explanation=warnings[index] or (
                        "本地语义检索找到相关文档，仍需核实功能实现、运行结果和本人贡献。"
                    ),
                    content_hash=hashlib.sha256(file.content.encode("utf-8")).hexdigest(),
                )
            )
            if len(hits) >= MAX_HITS_PER_REQUIREMENT:
                break
        if hits:
            found[requirement.id] = hits
    return found, len(windows)
