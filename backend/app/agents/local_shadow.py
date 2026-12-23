"""Optional local shadow check for validated EvidenceWorkflowOutcome objects.

Copy as app/agents/local_shadow.py. The report path calls schedule_shadow(outcome)
and ignores the return value. There are no changes to the outcome or report.
"""

from __future__ import annotations

import atexit
import json
import logging
import os
import subprocess
from collections import deque
from contextlib import suppress
from pathlib import Path, PureWindowsPath
from threading import Event, Lock, Thread, Timer

_LOG = logging.getLogger(__name__)
_ENV = "CAREERPROOF_EVIDENCE_V3"
_TIMEOUT = 180
_MAX_PENDING = 2
_VERDICTS = ("supported", "contradicted", "insufficient_evidence")
_ACTIONS = ("invalid_review", "needs_review", "shared_support", "check_scope", "local_only")
_PENDING = deque()
_LOCK = Lock()
_RUNNING = False
_STOP = Event()
_ACTIVE = None
_PROCESS_LOCK = Lock()


def _blocks(ctx, cited: set[str]) -> list[dict]:
    blocks = []
    for source in ctx.evidence:
        if source.provenance != "portfolio" or source.truncated_lines != 0:
            continue
        # In gap/claimed_only, the upstream validator permits only certain
        # candidate types. A validated citation proves that eligibility without
        # importing the backend's mutable type registry into this module.
        if ctx.verdict not in {"supported", "partial"} and not (
            ctx.verdict in {"claimed_only", "gap"} and source.citation_id in cited
        ):
            continue
        lines = source.snippet.splitlines()
        filename = PureWindowsPath(source.file_path).name
        if not filename or filename == ".." or not source.snippet.strip():
            continue
        if source.line_start < 1 or source.line_end - source.line_start + 1 != len(lines):
            continue
        blocks.append(
            {
                "id": source.citation_id,
                "file": filename,
                "start": source.line_start,
                "end": source.line_end,
                "lines": lines,
                "complete_scope": source.context_complete,
            }
        )
    return blocks


def build_requests(workflow) -> list[dict]:
    """Snapshot only validated analysis items, including retained partial results."""
    if workflow.analysis is None:
        return []
    contexts = {ctx.requirement_id: ctx for ctx in workflow.contexts}
    items = workflow.analysis.items
    if len(contexts) != len(workflow.contexts) or len({i.requirement_id for i in items}) != len(
        items
    ):
        return []
    requests = []
    for item in items:
        ctx = contexts.get(item.requirement_id)
        if ctx is None or not (ctx.claim_text and ctx.claim_text.strip()):
            continue
        blocks = _blocks(ctx, set(item.citation_ids))
        kept = {block["id"] for block in blocks}
        if not blocks or len(kept) != len(blocks):
            continue
        task_supported = None
        review_refs = [key for key in item.citation_ids if key in kept]
        if item.rating is not None:
            task = next((c for c in item.rating.criteria if c.criterion == "task"), None)
            if task is not None and set(task.citation_ids) <= set(review_refs):
                task_supported = task.supported
                # A relevance-only citation must not count as a shared task reference.
                review_refs = list(task.citation_ids)
        requests.append(
            {
                "claim": ctx.claim_text.strip(),
                "evidence": blocks,
                "review": {
                    "citation_ids": review_refs,
                    "task_supported": task_supported,
                },
            }
        )
    return requests


def _local_root(root: Path) -> bool:
    # No UNC paths, network shares or paths relative to the backend's cwd.
    return root.is_absolute() and not str(root).startswith(("\\\\", "//"))


def _child_environment() -> dict[str, str]:
    # Do not forward database settings, provider credentials or WSLENV.
    keep = {
        "SYSTEMROOT",
        "WINDIR",
        "PATH",
        "PATHEXT",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "LOCALAPPDATA",
        "APPDATA",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PSMODULEPATH",
        "COMSPEC",
        "PROCESSOR_ARCHITECTURE",
    }
    return {
        **{k: v for k, v in os.environ.items() if k.upper() in keep},
        "PYTHONUTF8": "1",
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
    }


def _terminate(proc):
    if proc.poll() is not None:
        return
    if os.name == "nt":
        with suppress(OSError, subprocess.TimeoutExpired):
            subprocess.run(
                ["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"],
                timeout=5,
                check=False,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
    if proc.poll() is None:
        with suppress(ProcessLookupError):
            proc.kill()


def _shutdown():
    _STOP.set()
    with _LOCK:
        _PENDING.clear()
    with _PROCESS_LOCK:
        if _ACTIVE is not None:
            _terminate(_ACTIVE)


atexit.register(_shutdown)


def worker_command(*, bounded: bool = True) -> list[str]:
    # Direct argv. Only a trusted engine root is executable.
    exe = Path(os.environ.get("SYSTEMROOT", r"C:\Windows")) / "System32" / "wsl.exe"
    deadline = ["/usr/bin/timeout", "--kill-after=3s", "165s"] if bounded else []
    home = "/home/developer/resume-evidence-ml"
    return [
        str(exe),
        "-d",
        "Ubuntu-24.04",
        "--exec",
        *deadline,
        "/usr/bin/env",
        f"QWEN_MODEL_DIR={home}/models/Qwen3-1.7B",
        "HF_HUB_OFFLINE=1",
        "TRANSFORMERS_OFFLINE=1",
        "HF_HUB_DISABLE_PROGRESS_BARS=1",
        "TOKENIZERS_PARALLELISM=false",
        f"{home}/.venv/bin/python",
        "-B",
        "-u",
        "-m",
        "engine.serve",
    ]


def _exchange(root: Path, requests: list[dict]) -> bytes:
    global _ACTIVE
    script = root / "engine/serve.py"
    if not _local_root(root) or not script.is_file() or not (root / "engine/resident.py").is_file():
        raise ValueError("Invalid local engine directory")
    payload = b"".join(
        (json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        for row in requests
    )
    with _PROCESS_LOCK:
        if _STOP.is_set() or _ACTIVE is not None:
            raise RuntimeError("Unavailable")
        proc = _ACTIVE = subprocess.Popen(
            worker_command(),
            cwd=root,
            env=_child_environment(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    expired = Event()

    def deadline():
        expired.set()
        _terminate(proc)

    # Windows communicate(timeout=...) can first block writing a large stdin
    # pipe. This deadline also covers a stalled reader during Qwen startup.
    timer = Timer(_TIMEOUT, deadline)
    timer.daemon = True
    try:
        timer.start()
        try:
            output, _ = proc.communicate(input=payload, timeout=_TIMEOUT)
        except OSError:
            if expired.is_set():
                raise subprocess.TimeoutExpired("shadow", _TIMEOUT) from None
            raise
        if expired.is_set():
            raise subprocess.TimeoutExpired("shadow", _TIMEOUT)
        if proc.returncode:
            raise RuntimeError("Local runner failed")
        return output
    finally:
        timer.cancel()
        if timer.is_alive():
            timer.join()
        try:
            if proc.poll() is None:
                _terminate(proc)
                proc.wait(timeout=5)
        finally:
            with _PROCESS_LOCK:
                _ACTIVE = None


def _statistics(count: int) -> dict[str, int]:
    return dict(
        submitted=count,
        processed=0,
        errors=count,
        timed_out=0,
        needs_review=0,
        **dict.fromkeys(_VERDICTS, 0),
        **{f"action_{key}": 0 for key in _ACTIONS},
    )


def _collect(stats, output: bytes, requests: list[dict]):
    lines = [line for line in output.split(b"\n") if line.strip()]
    if len(lines) != len(requests):
        return  # Without request IDs a shifted stream cannot be aligned safely.
    for line, request in zip(lines, requests, strict=True):
        try:
            result = json.loads(line.decode("utf-8-sig"))
            if "error" in result:
                continue
            answer = result["answer"]
            verdict, action = answer["verdict"], result["review"]["action"]
            if (
                verdict not in _VERDICTS
                or action not in _ACTIONS
                or type(answer["needs_review"]) is not bool
            ):
                continue
            allowed = {block["id"] for block in request["evidence"]}
            if not isinstance(answer["citations"], list) or any(
                cite["evidence_id"] not in allowed for cite in answer["citations"]
            ):
                continue
        except (KeyError, TypeError, ValueError):
            continue
        stats["processed"] += 1
        stats["errors"] -= 1
        stats[verdict] += 1
        stats["needs_review"] += int(answer["needs_review"])
        stats[f"action_{action}"] += 1


def _run(requests: list[dict], root: Path) -> dict[str, int]:
    stats = _statistics(len(requests))
    if not requests:
        return stats
    try:
        _collect(stats, _exchange(root, requests), requests)
    except subprocess.TimeoutExpired:
        stats["timed_out"] = 1
    except Exception:
        # A subprocess exception may include input, output, credentials or paths.
        # Failed rows remain in errors. Never log its message or traceback.
        pass
    _LOG.info("evidence.shadow %s", stats)
    return stats


def run_shadow(workflow, root: Path) -> dict[str, int]:
    """Synchronous local acceptance probe. Use schedule_shadow in the backend."""
    return _run(build_requests(workflow), root)


def _drain():
    global _RUNNING
    while True:
        with _LOCK:
            if not _PENDING or _STOP.is_set():
                _RUNNING = False
                return
            root, requests = _PENDING.popleft()
        _run(requests, root)


def schedule_shadow(workflow) -> bool:
    """Non-blocking best effort. False means disabled, skipped or not queued."""
    global _RUNNING
    try:
        value = os.environ.get(_ENV)
        if not value or not _local_root(root := Path(value)):
            return False
        requests = build_requests(workflow)
        if not requests:
            return False
        with _LOCK:
            if _STOP.is_set() or len(_PENDING) >= _MAX_PENDING:
                return False
            _PENDING.append((root, requests))
            if not _RUNNING:
                try:
                    Thread(target=_drain, daemon=True, name="evidence-shadow").start()
                except Exception:
                    _PENDING.pop()
                    return False
                _RUNNING = True
        return True
    except Exception:
        return False
