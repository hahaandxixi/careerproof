"use client";

import { useEffect, useState } from "react";
import { interviewName } from "@/lib/interview-rounds";
import type { MeetingRequest } from "@/lib/scheduling";

export type CandidateReply =
  | { action: "confirm" | "decline"; version: number }
  | { action: "reschedule"; version: number; preferredSlots: [string] };

export type ReplyHandler = (request: MeetingRequest, payload: CandidateReply) => void;

// The invitation card explicitly uses Beijing time, including on other time zones.
export function suggestedStart(input: string, current: string | null, now = Date.now()) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(input)) return null;
  const date = new Date(input + ":00+08:00");
  if (!Number.isFinite(date.getTime()) || date.getTime() <= now
    || (current && date.getTime() === Date.parse(current))) return null;
  const beijing = new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 16);
  return input === beijing ? date.toISOString() : null;
}

export default function CandidateMeetingReply({ row, busy, onReply }: {
  row: MeetingRequest; busy: boolean; onReply: ReplyHandler;
}) {
  const starts = Date.parse(row.startsAt ?? "");
  const [expired, setExpired] = useState(() => starts <= Date.now());
  const [panel, setPanel] = useState<"reschedule" | "decline" | null>(null);
  const [proposed, setProposed] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!Number.isFinite(starts) || expired) return;
    let timer: number;
    function check() {
      const wait = starts - Date.now();
      if (wait <= 0) setExpired(true);
      else timer = window.setTimeout(check, Math.min(wait, 2147483647));
    }
    check();
    return () => window.clearTimeout(timer);
  }, [starts, expired]);

  if (!Number.isFinite(starts)) return null;
  if (expired) return <p className="text-brand-secondary">已到面试时间，回执已截止。</p>;
  const version = row.version;
  const back = <button type="button" className="btn-ghost btn-compact" disabled={busy}
    onClick={() => { setError(""); setPanel(null); }}>返回</button>;

  if (panel === "reschedule") return <form className="mt-3 space-y-2" aria-label="申请面试改期" onSubmit={event => {
    event.preventDefault();
    const next = suggestedStart(proposed, row.startsAt);
    if (!next) {
      setError("请另选一个晚于现在的时间。");
      return;
    }
    onReply(row, { version, action: "reschedule", preferredSlots: [next] });
  }}>
    <label className="block text-brand-ink">建议面试时间（北京时间）
      <input className="field mt-1 block max-w-full" required type="datetime-local" value={proposed}
        disabled={busy} onChange={event => { setProposed(event.target.value); setError(""); }} />
    </label>
    <p className="text-brand-secondary">提交后原时间暂停。请等 HR 重新发出邀请，再按新时间参加。</p>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <button className="btn btn-compact" type="submit" disabled={busy}>{busy ? "正在提交…" : "提交改期申请"}</button>
      {back}
    </div>
  </form>;

  if (panel === "decline") return <div role="group" aria-label="确认放弃面试" className="mt-3 space-y-2">
    <p className="text-brand-ink">确定放弃「{row.jobTitle}」的{interviewName(row.roundNumber)}吗？</p>
    <p className="text-brand-secondary">本轮将取消并通知企业。投递和材料授权仍然保留。</p>
    <div className="flex flex-wrap gap-2">
      {back}
      <button type="button" disabled={busy} className="btn-secondary btn-compact"
        onClick={() => onReply(row, { version, action: "decline" })}>{busy ? "正在提交…" : "确认放弃本轮"}</button>
    </div>
  </div>;

  return <div className="space-y-2 pt-2">
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={interviewName(row.roundNumber) + "回执"}>
      {row.status === "invited" && <button type="button" className="btn btn-compact" disabled={busy}
        onClick={() => onReply(row, { version, action: "confirm" })}>{busy ? "正在提交…" : "确认参加"}</button>}
      <button type="button" className="btn-secondary btn-compact" disabled={busy} onClick={() => setPanel("reschedule")}>申请改期</button>
      <button type="button" className="btn-ghost btn-compact" disabled={busy} onClick={() => setPanel("decline")}>放弃面试</button>
    </div>
    {row.status === "invited" && <p className="text-brand-secondary">未回复也可按原时间参加。</p>}
  </div>;
}
