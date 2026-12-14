"""Source anchors for condition-level checks on static project files."""

import hashlib

from app.tools.code_analyzer import CodeEvidence, ProjectFileSnapshot


def anchor(
    file: ProjectFileSnapshot,
    skill: str,
    kind: str,
    start: int,
    end: int,
    strength: str,
    explanation: str,
) -> CodeEvidence:
    """Use the original line coordinate system expected by retrieve_context."""
    lines = file.content.splitlines()
    if not 1 <= start <= end <= len(lines):
        raise ValueError("Condition evidence range is outside the original file")
    return CodeEvidence(
        skill=skill,
        evidence_type=kind,
        file_path=file.path.replace("\\", "/"),
        line_start=start,
        line_end=end,
        snippet="\n".join(lines[start - 1 : end]).strip()[:240],
        strength=strength,
        explanation=explanation,
        content_hash=hashlib.sha256(file.content.encode("utf-8")).hexdigest(),
    )
