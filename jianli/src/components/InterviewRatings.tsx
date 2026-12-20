"use client";

import { useEffect, useState } from "react";
import { actRequest, listRequests, type MeetingRequest, type RatingCard, type TeamRatings } from "@/lib/scheduling";
import { interviewName } from "@/lib/interview-rounds";
import { scoreLabels } from "@/lib/recruitment";
import styles from "./InterviewRatings.module.css";

const titles = { technical: "技术部", hr: "HR" } as const;
type Side = keyof TeamRatings;

export function useMeetings(applicationId: string, version: number | undefined) {
  const [data, setData] = useState<{ id: string; rows: MeetingRequest[] } | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    let active = true;
    setError("");
    listRequests(applicationId).then(rows => {
      if (!active) return;
      setData({ id: applicationId, rows: rows.filter(row => row.applicationId === applicationId)
        .sort((a, b) => a.roundNumber - b.roundNumber || Date.parse(a.createdAt) - Date.parse(b.createdAt)) });
    }, () => {
      if (!active) return;
      setData(null);
      setError("面试记录暂时无法读取，请刷新或核对授权。");
    });
    return () => { active = false; };
  }, [applicationId, version, revision]);
  const rows = data?.id === applicationId ? data.rows : null;
  const current = rows?.find(row => !["revoked", "cancelled", "completed"].includes(row.status));
  const completed = rows?.filter(row => row.status === "completed") ?? [];
  return { rows, error, refresh, current, completed };
}

export function useStarted(startsAt?: string | null) {
  const [, tick] = useState(0);
  const start = startsAt ? Date.parse(startsAt) : NaN;
  const started = start <= Date.now();
  useEffect(() => {
    if (started || !Number.isFinite(start)) return;
    const timer = window.setTimeout(() => tick(value => value + 1), Math.min(start - Date.now() + 100, 2147483647));
    return () => window.clearTimeout(timer);
  }, [start, started]);
  return started;
}

export function RatingResults({ ratings, compact = false, previous }: {
  ratings: TeamRatings; compact?: boolean; previous?: TeamRatings | null;
}) {
  return <div className={styles.pair} data-compact={compact}>
    {(["technical", "hr"] as const).map(role => {
      const card = ratings[role];
      const earlier = previous?.[role];
      return <section key={role} aria-label={titles[role] + "评分"}>
        <div className={styles.heading}><strong>{titles[role]} · {role === "technical" ? "岗位要求" : "软性能力"}</strong>
          {card.status === "submitted" && <span>{earlier ? "上轮 → 本轮" : "面试分 / 100"}</span>}
        </div>
        {card.status !== "submitted" ? <p>待提交</p> : <>
          <dl>{card.axes.map((axis, i) => {
            const value = card.scores?.[i];
            return <div key={axis.requirementId ?? axis.label} className={styles.resultLine}>
              <dt title={axis.title}>{axis.label}</dt>
              <dd>{earlier && <span>{earlier.scores?.[i] ?? "—"} → </span>}<b>{value ?? "—"}</b></dd>
            </div>;
          })}</dl>
          {card.note && !compact && <p className={styles.note}>{card.note}</p>}
        </>}
      </section>;
    })}
  </div>;
}

// Keep one unsaved form in the authorized page, never in web storage. Its
// matching request and own server card must be unchanged after a peer update.
export type RatingEdit = { applicationId: string; source: string; values: string[]; note: string };
export type RatingBuffer = [RatingEdit | null, (value: RatingEdit | null) => void];

type EditorProps = {
  buffer: RatingBuffer;
  meeting: MeetingRequest;
  side: Side;
  busy?: boolean;
  onSaved: () => void;
  onEvidence?: (id: string) => void;
};

export default function InterviewRatings({ meeting, side, busy, onSaved, onEvidence, buffer }: EditorProps) {
  // Only a pre-upgrade technical draft has scores but no two-party cards.
  const historical = !meeting.ratings;
  const card: RatingCard = meeting.ratings?.[side] ?? {
    status: "draft", scores: meeting.scores!, note: "", axes: scoreLabels.map(label => ({ label, base: null })),
  };
  const peer = side === "hr" ? "technical" : "hr";
  const [draft, setDraft] = buffer;
  const source = JSON.stringify([meeting.id, side, meeting.startsAt, meeting.interviewerId, meeting.assigneeHrId,
    card.status, card.scores, card.note]);
  const edit = draft?.applicationId === meeting.applicationId && draft.source === source ? draft : null;
  // Only an explicit edit or this interviewer's saved score can fill an input.
  const values = edit?.values ?? card.axes.map((_, i) => String(card.scores?.[i] ?? ""));
  const scores = values.map(value => value === "" ? null : Number(value));
  const missing = scores.filter(score => score === null).length;
  const invalid = scores.findIndex(score => score !== null && (!Number.isInteger(score) || score < 0 || score > 100));
  const note = edit?.note ?? card.note;
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const saved = card.status === "draft" && !edit;
  const [error, setError] = useState("");
  const started = useStarted(meeting.startsAt);
  if (card.status === "submitted") return <div className={styles.editor}>
    <strong>{titles[side]}已提交{interviewName(meeting.roundNumber)}评分</strong>
    {meeting.ratings![peer].status !== "submitted" && <p>等待{titles[peer]}评分</p>}
    <RatingResults ratings={meeting.ratings!} />
  </div>;
  if (!started) return <p className={styles.muted}>面试后可填写{titles[side]}评分。</p>;
  const locked = busy || saving;
  const canSubmit = scores.length > 0 && !missing && invalid < 0;
  function change(next: { values: string[]; note: string }) {
    setConfirming(false);
    setError("");
    setDraft({ applicationId: meeting.applicationId, source, ...next });
  }
  async function save(submit: boolean) {
    if (locked || invalid >= 0 || (submit && !canSubmit)) return;
    if (submit && !confirming) { setConfirming(true); setError(""); return; }
    setSaving(true);
    setError("");
    try {
      const updated = await actRequest(meeting.id, {
        action: "score", version: meeting.version, scores, ratingNote: note.trim(), submit,
      });
      if (!updated || !historical && !updated.ratings || updated.applicationId !== meeting.applicationId) {
        setError("请刷新核对本轮评分和权限。");
        onSaved();
        return;
      }
      setDraft(null);
      setConfirming(false);
      onSaved();
    } catch (reason) {
      setConfirming(false);
      setError(reason instanceof Error ? reason.message : "评分未保存，请刷新后核对。");
    } finally { setSaving(false); }
  }
  const progress = <span aria-live="polite" className={styles.count}>{invalid >= 0 ? "请检查分数" : missing ? `待填 ${missing} 项` : "已填齐"}</span>;
  return <section className={styles.editor} data-side={side} aria-label={titles[side] + "面试评分"}>
    <div className={styles.heading}>
      <div className={styles.roundTitle}>
        <h3>{side === "hr" ? "HR 评分" : "技术部评分"} · {interviewName(meeting.roundNumber)}</h3>
        {side === "hr" && progress}
      </div>
      {saved ? <span role="status">草稿已保存</span> : edit && <span role="status">尚未保存</span>}
    </div>
    {historical && <p className={styles.muted}>本轮沿用已保存的四项评分草稿。</p>}
    <div className={styles.grid}>
      <div className={styles.columns}><span>评分项</span><span>面试分 / 100</span></div>
      {card.axes.map((axis, i) => <div className={styles.columns} key={axis.requirementId ?? axis.label}>
        {axis.requirementId && onEvidence
          ? <button type="button" className={styles.evidence} title={axis.title}
              onClick={() => onEvidence(axis.requirementId!)}>{axis.label}</button>
          : <span>{axis.label}</span>}
        <input aria-label={axis.label + "面试分"} type="number" min="0" max="100" step="1"
          autoComplete="off" aria-required="true" aria-invalid={invalid === i}
          disabled={locked} value={values[i]} placeholder="待填"
          onChange={event => change({ values: values.map((v, j) => i === j ? event.target.value : v), note })} />
      </div>)}
    </div>
    {!historical && <label className={styles.comment}>面试意见（选填）
      <textarea value={note} rows={2} maxLength={1000} disabled={locked}
        onChange={event => change({ values, note: event.target.value })} />
    </label>}
    {invalid >= 0 && <p role="alert" className={styles.error}>「{card.axes[invalid].label}」请填 0 到 100 的整数。</p>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {confirming && <p role="status">提交后本方分数将锁定，另一方可查看。求职者看不到评分。</p>}
    <div className={styles.actions}>
      {side === "technical" && progress}
      {confirming ? <button type="button" className="btn-secondary" disabled={locked} onClick={() => setConfirming(false)}>再检查</button>
        : <button type="button" className="btn-secondary" disabled={locked || invalid >= 0} onClick={() => void save(false)}>保存草稿</button>}
      <button type="button" className="btn" disabled={locked || !canSubmit} onClick={() => void save(true)}>
        {confirming ? "确认提交评分" : "提交评分"}
      </button>
    </div>
  </section>;
}
