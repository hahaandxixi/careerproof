"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { reportUploadHref } from "@/lib/report-follow-up";

function CopyPagesIcon() {
  return <svg aria-hidden="true" viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 2h9a2 2 0 0 1 2 2v9" />
    <rect x="2" y="5" width="11" height="11" rx="2" />
  </svg>;
}

function CopiedCheckIcon() {
  return <svg aria-hidden="true" viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="m3.75 9.25 3.4 3.4 7.1-7.4" />
  </svg>;
}

export function CopySupplementAdvice({ text, scope, subject = "补证建议", variant = "text" }: {
  text: string; scope: string; subject?: string; variant?: "text" | "icon";
}) {
  const [status, setStatus] = useState<"idle" | "copying" | "copied" | "manual">("idle");
  const generation = useRef(0);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    generation.current += 1;
    if (resetTimer.current) { clearTimeout(resetTimer.current); resetTimer.current = null; }
    setStatus("idle");
    return () => {
      generation.current += 1;
      if (resetTimer.current) { clearTimeout(resetTimer.current); resetTimer.current = null; }
    };
  }, [scope, text]);
  async function copy() {
    const ticket = ++generation.current;
    if (resetTimer.current) { clearTimeout(resetTimer.current); resetTimer.current = null; }
    setStatus("copying");
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(text);
      if (ticket !== generation.current) return;
      setStatus("copied");
      if (variant === "icon") {
        resetTimer.current = setTimeout(() => {
          if (ticket === generation.current) { resetTimer.current = null; setStatus("idle"); }
        }, 1800);
      }
    } catch {
      if (ticket === generation.current) setStatus("manual");
    }
  }
  if (variant === "icon") {
    const copied = status === "copied";
    return <>
      <button type="button" className="supplement-copy-button" disabled={status === "copying"}
        aria-label={`复制${subject}`} aria-busy={status === "copying" || undefined} data-state={status} onClick={() => void copy()}>
        {copied ? <CopiedCheckIcon /> : <CopyPagesIcon />}
      </button>
      <span role="status" aria-live="polite" className="supplement-copy-status" data-state={status}>
        {copied ? "已复制" : status === "manual" ? "浏览器未能复制，请在下方手动复制。" : ""}
      </span>
      {status === "manual" && <label className="supplement-copy-manual block basis-full text-sm text-slate-700">{`可手动复制的${subject}`}<textarea readOnly className="field mt-2 min-h-48" value={text} onFocus={event => event.currentTarget.select()} /></label>}
    </>;
  }
  return <>
    <button type="button" className="btn-quiet min-h-11" disabled={status === "copying"} onClick={() => void copy()}>{status === "copying" ? "正在复制…" : `复制${subject}`}</button>
    <p role="status" className={status === "idle" ? "sr-only" : "text-sm leading-6 text-brand-ink"}>{status === "copied" ? `已复制${subject}。` : status === "manual" ? "浏览器未能复制，请在下方手动复制。" : status === "copying" ? "正在复制…" : ""}</p>
    {status === "manual" && <label className="block basis-full text-sm text-slate-700">{`可手动复制的${subject}`}<textarea readOnly className="field mt-2 min-h-48" value={text} onFocus={event => event.currentTarget.select()} /></label>}
  </>;
}

export default function ReportFollowUpActions({ reportId, requirementId, text, projectVersionId, showCopy = true }: {
  reportId: string; requirementId: string; text: string | null; projectVersionId?: string; showCopy?: boolean;
}) {
  return <div role="group" className="flex flex-wrap items-center gap-3" aria-label="在自己的开发环境补证">
    {showCopy && text && <CopySupplementAdvice variant="icon" scope={`${reportId}:${requirementId}`} text={text} />}
    <Link className="btn inline-flex min-h-11 items-center" href={reportUploadHref(reportId, requirementId, projectVersionId)}
      title="上传后返回本报告核对；原报告、材料旧版本与已投递快照保持不变。">{projectVersionId ? "上传新版材料" : "添加项目材料"}</Link>
  </div>;
}
