"""Run the synthetic evidence benchmark from a fresh process. No site or DB needed."""

import argparse
import contextlib
import hashlib
import json
import os
import sys
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parents[1]
# Normalize CRLF to LF, including after checkout with core.autocrlf.
BLIND_SHA = "7e97238d8598d2abbfb594941742ed43a89e0b597f5c12fac01511b9956bcfdc"
STATES = {"supported", "partial", "claimed_only", "gap", "unsupported"}


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read(name):
    return json.loads((HERE / name).read_text(encoding="utf-8"))


def load_cases():
    if sha((HERE / "blind.json").read_text(encoding="utf-8")) != BLIND_SHA:
        raise ValueError("The original blind test inputs changed")
    original, expected, extra = read("blind.json"), read("expected.json"), read("additional.json")
    requirements = original["requirements"] | extra["requirements"]
    cases = original["cases"]
    if set(expected) != {c["case"] for c in cases}:
        raise ValueError("Missing or extra case annotations")
    for c in cases:
        c["expected"], c["reason"] = expected[c["case"]]
        c["group"] = "blind"
    for c in extra["samples"]:
        c.update(group="extra", keys=list(c["expected"]), role="portfolio", modality="text")
        c.setdefault("text", "课程项目")
        cases.append(c)
    if len({c["case"] for c in cases}) != len(cases):
        raise ValueError("Duplicate case")
    for c in cases:
        if (
            set(c["keys"]) != set(c["expected"])
            or len(c["keys"]) != len(c["expected"])
            or not set(c["keys"]) <= requirements.keys()
            or not set(c["expected"].values()) <= STATES | {"coverage"}
        ):
            raise ValueError(f"Incomplete rubric for {c['case']}")
    return requirements, cases


def analyze(case, requirements, base, index):
    from app.services.matching_materials import MatchMaterials, analyze_materials
    from app.tools.matcher import RequirementInput

    files = []
    version = str(UUID(int=910 if case["group"] == "blind" else 2000 + index))
    for i, (name, text) in enumerate(sorted(case["files"].items())):
        # Only generated storage keys reach the filesystem. Never import sample code.
        key = f"input-{index}-{i}"
        data = text.encode("utf-8")
        (base / key).write_bytes(data)
        files.append(
            dict(
                id=str(UUID(int=1000 + i)),
                versionId=version,
                versionNumber=case.get("version", 1),
                materialRole=case["role"],
                sourceModality=case["modality"],
                path=f"{version}/{name}",
                storageKey=key,
                hash=sha(text),
                size=len(data),
            )
        )
    requests = []
    for i, key in enumerate(case["keys"], 1):
        skill, title, weight = requirements[key]
        requests.append(RequirementInput(UUID(int=i), title, skill, weight))
    result = analyze_materials(
        requests, MatchMaterials(case["text"], files, []), base, enable_semantic=False
    )
    if result.grounding_error or [r.id for r in requests] != [
        i.requirement_id for i in result.items
    ]:
        raise ValueError(f"Unverifiable result for {case['case']}")
    rows = []
    for key, item in zip(case["keys"], result.items, strict=True):
        if item.verdict not in STATES:
            raise ValueError(f"Unknown verdict {item.verdict}")
        refs = []
        for e in item.evidence_list:
            source_id, name = e.file_path.split("/", 1)
            source = case["files"][name]
            lines = source.splitlines()
            start, end = e.line_start, e.line_end
            exact = (
                source_id == version
                and e.content_hash == sha(source)
                and e.provenance == case["role"]
                and 1 <= start <= end <= len(lines)
                and e.snippet == "\n".join(lines[start - 1 : end])
            )
            refs.append(
                dict(
                    exact=exact,
                    source_lines=len(lines),
                    file=name,
                    start=start,
                    end=end,
                    text=e.snippet,
                    role=e.provenance,
                    kind=e.evidence_type,
                    sha256=e.content_hash,
                )
            )
        rows.append(
            dict(
                case=case["case"],
                group=case["group"],
                key=key,
                title=item.requirement_title,
                version=case.get("version", 1),
                role=case["role"],
                rationale=case["reason"],
                expected=case["expected"][key],
                actual=item.verdict,
                score=item.final_score,
                rule=item.explanation,
                formula=item.formula_version,
                refs=refs,
            )
        )
    return rows


def guard(sample, requirements):
    from app.agents.contracts import (
        AIRating,
        AIRequirementAnalysis,
        CriterionDecision,
        EvidenceAnalysis,
        validate_grounded_analysis,
    )
    from app.agents.evidence_workflow import build_evidence_contexts, qualify_analysis
    from app.tools.code_analyzer import ProjectFileSnapshot
    from app.tools.evidence_context import enrich_evidence
    from app.tools.matcher import RequirementInput, match_candidate

    key, path = {"SQL": ("sql", "pets.sql"), "pytest": ("test", "test_math.py")}[sample["skill"]]
    skill, title, _ = requirements[key]
    req = RequirementInput(UUID(int=1), title, skill, 4)
    files = [ProjectFileSnapshot(path, sample["context"])]
    result = enrich_evidence(match_candidate([req], [], files), files)
    contexts = build_evidence_contexts(result)
    (ctx,) = contexts
    if not ctx.evidence or ctx.evidence[0].snippet != sample["context"]:
        raise ValueError(f"Guard control R1-E1 unavailable: {path}")
    cite = sample["citation"]
    checks = [
        CriterionDecision(
            criterion=name,
            supported=i == 0,
            citation_ids=[cite] if i == 0 else [],
            reason="存在相关语法。" if i == 0 else "现有片段不足以确认。",
        )
        for i, name in enumerate(("relevance", "operation", "task"))
    ]
    item = AIRequirementAnalysis(
        requirement_id=ctx.requirement_id,
        explanation=sample["explanation"],
        citation_ids=[cite],
        confidence=0.8,
        information_gap="仍需核对实际运行情况。",
        suggestion="补充具体运行日志。",
        rating=AIRating(level=1, reason="存在相关语法。", criteria=checks),
    )
    analysis = EvidenceAnalysis(summary="需要人工核对。", items=[item], model="offline-handwritten")
    try:
        qualified = qualify_analysis(analysis, result, contexts)
        validate_grounded_analysis(contexts, qualified, enforce_plan_completeness=True)
    except ValueError as exc:
        return dict(**sample, actual="reject", detail=str(exc))
    return dict(**sample, actual="accept", detail=qualified.items[0].explanation)


def stats(rows):
    judged = [r for r in rows if r["expected"] != "coverage"]
    return dict(
        total=len(rows),
        judged=len(judged),
        coverage_only=len(rows) - len(judged),
        coverage_green=sum(
            r["expected"] == "coverage" and r["actual"] == "supported" for r in rows
        ),
        exact=sum(r["actual"] == r["expected"] for r in judged),
        true_green=sum(r["actual"] == r["expected"] == "supported" for r in judged),
        expected_green=sum(r["expected"] == "supported" for r in judged),
        actual_green=sum(r["actual"] == "supported" for r in judged),
        false_green=sum(
            r["actual"] == "supported" and r["expected"] != "supported" for r in judged
        ),
        missed_green=sum(
            r["actual"] != "supported" and r["expected"] == "supported" for r in judged
        ),
        unassessed=sum(r["actual"] == "unsupported" for r in rows),
        references=sum(len(r["refs"]) for r in rows),
        bad_refs=sum(not ref["exact"] for r in rows for ref in r["refs"]),
        unbacked=sum(
            r["actual"] in {"supported", "partial"}
            and not any(ref["exact"] and ref["role"] == "portfolio" for ref in r["refs"])
            for r in rows
        ),
        matrix=dict(Counter(f"{r['expected']} -> {r['actual']}" for r in rows)),
    )


def compare(rows):
    index = {(r["case"], r["key"]): r for r in rows}
    checks = []
    for a, b, keys in [
        ("B01_group_oneline", "B02_group_multiline", ["agg"]),
        ("B06_plan", "B07_plan_one_line", ["ops"]),
        ("A01_related", "A15_alias", ["api", "py"]),
        ("C03_signup_v1", "C04_signup_v2", ["py", "api", "sql", "test", "write", "reopen", "run"]),
    ]:
        for key in keys:
            pair = (index[a, key], index[b, key])
            checks.append(
                dict(
                    before=a,
                    after=b,
                    key=key,
                    expected=[r["expected"] for r in pair],
                    actual=[r["actual"] for r in pair],
                )
            )
    return checks


def evaluate(base):
    requirements, cases = load_cases()
    rows = [row for i, case in enumerate(cases) for row in analyze(case, requirements, base, i)]
    statements = [guard(sample, requirements) for sample in read("statements.json")]
    return dict(
        cases=len(cases),
        rows=rows,
        guards=statements,
        comparisons=compare(rows),
        groups={g: stats([r for r in rows if r["group"] == g]) for g in ("blind", "extra")},
    )


def offline(event, args):
    if event in {"socket.connect", "socket.bind", "socket.getaddrinfo", "sqlite3.connect"}:
        raise RuntimeError(f"Offline benchmark: {event} forbidden")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="New output directory; never overwrites a run")
    parser.add_argument("--strict", action="store_true", help="Exit 1 on quality failures")
    args = parser.parse_args()
    target = args.output.resolve() if args.output else None
    if target and target.exists():
        parser.error("Choose a new output directory")
    sys.path.insert(0, str(BACKEND))
    # Process-local isolation. Do not load the site's .env from the caller's cwd.
    for key in list(os.environ):
        if key.upper() not in {"SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "SYSTEMDRIVE"}:
            del os.environ[key]
    os.environ.update(
        APP_ENV="test",
        AI_EXTERNAL_ENABLED="false",
        AI_PROVIDER="mock",
        SEMANTIC_RETRIEVAL_ENABLED="false",
        DATABASE_URL="sqlite+aiosqlite:///:memory:",
    )
    sys.addaudithook(offline)
    with TemporaryDirectory(prefix="cp-eval-") as temp, contextlib.chdir(temp):
        result = evaluate(Path(temp))
        if result != evaluate(Path(temp)):
            raise ValueError("Two runs disagree")
    result["repeat_equal"] = True
    result["python"] = sys.version.split()[0]
    paths = [*HERE.glob("*.json"), *HERE.glob("*.py"), *(BACKEND / "app").rglob("*.py")]
    result["sha256"] = {
        p.relative_to(BACKEND).as_posix(): sha(p.read_text(encoding="utf-8"))
        for p in sorted(paths)
        if "tests" not in p.parts
    }
    ok = all(
        v["exact"] == v["judged"] and not (v["coverage_green"] or v["bad_refs"] or v["unbacked"])
        for v in result["groups"].values()
    )
    ok &= all(x["expected"] == x["actual"] for x in result["guards"] + result["comparisons"])
    result["quality_passed"] = ok
    if target:
        from evals.v25.report import render

        target.mkdir(parents=True, exist_ok=False)
        (target / "result.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        (target / "report.md").write_text(render(result), encoding="utf-8")
    for name, summary in result["groups"].items():
        print(name, summary)
    print(
        "guard checks",
        sum(x["actual"] == x["expected"] for x in result["guards"]),
        "/",
        len(result["guards"]),
        "repeat_equal=True",
        f"quality_passed={ok}",
    )
    return int(args.strict and not ok)


if __name__ == "__main__":
    sys.exit(main())
