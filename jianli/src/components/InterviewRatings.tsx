"use client";

import { useEffect, useState } from "react";
import { actRequest, listRequests, type MeetingRequest, type RatingCard, type TeamRatings } from "@/lib/scheduling";
import { interviewName } from "@/lib/interview-rounds";
import { hrLabels, hrLevels, isHrLevel, scoreLabels, type HrLevel, type HrReview } from "@/lib/recruitment";
import styles from "./InterviewRatings.module.css";

const titles = { technical: "技术部", hr: "HR" } as const;
type Side = keyof TeamRatings;

const comments = {
  hr: [
    ["乐观", "面对困难时态度乐观。"],
    ["内向", "交流时偏内向。"],
    ["表达清晰", "能把自己的想法讲清楚。"],
    ["善于倾听", "能听取不同意见，再回应对方的顾虑。"],
    ["应变灵活", "面对追问，能及时调整思路。"],
    ["主动学习", "能主动说明自己如何学习新知识。"],
    ["有责任心", "能说清自己承担的工作和责任。"],
    ["需要引导", "需要进一步追问，才能说清具体经历。"],
  ],
  technical: [
    ["思路清晰", "能分步骤讲清解决问题的思路。"],
    ["熟悉实现", "能解释关键代码的作用和实现方式。"],
    ["能讲取舍", "能比较不同方案的成本和适用场景。"],
    ["考虑边界", "考虑到了边界条件和异常情况。"],
    ["定位问题", "能说明如何复现问题并定位原因。"],
    ["测试明确", "能给出测试用例和预期结果。"],
    ["原理待深入", "对底层原理的解释还不够具体。"],
    ["测试待补", "还需要补充测试用例和验证方法。"],
  ],
} as const;

export function RatingComment({ side, note, disabled, onChange }: {
  side: Side; note: string; disabled: boolean; onChange: (value: string) => void;
}) {
  // A chip only owns a complete, unchanged line. Edited text stays with the author.
  const lines = note.split("\n");
  return <div className={styles.comment}>
    <span>面试评语<span className={styles.optional}>（选填）</span></span>
    <div className={styles.tags} role="group" aria-label={titles[side] + "评语标签"}>
      {comments[side].map(([label, sentence]) => {
        const index = lines.indexOf(sentence);
        const selected = index >= 0;
        const next = selected ? lines.filter((_, i) => i !== index).join("\n")
          : note + (note && !note.endsWith("\n") ? "\n" : "") + sentence;
        const overLimit = next.length > 1000;
        return <button key={label} type="button" aria-pressed={selected}
          title={overLimit ? "剩余字数不足，请先精简评语" : sentence}
          disabled={disabled || overLimit} onClick={() => onChange(next)}>{label}</button>;
      })}
    </div>
    <textarea aria-label="面试评语（选填）" placeholder="点标签生成评语，也可以直接写。" value={note}
      rows={4} maxLength={1000} disabled={disabled} onChange={event => onChange(event.target.value)} />
  </div>;
}

export function HrRatingFields({ labels = hrLabels, group, values, disabled, onChange, oldScores, note, onNote }: {
  labels?: readonly string[]; group: string; values: (HrLevel | null)[]; disabled: boolean;
  onChange: (values: (HrLevel | null)[]) => void; oldScores?: (number | null)[] | null;
  note: string; onNote: (text: string) => void;
}) {
  return <div className={styles.hrFields}>
    <div className={styles.levelGrid}>
    <div className={styles.levelHead} aria-hidden="true">
      <span>评分项</span>{hrLevels.map(level => <span key={level}>{level}</span>)}
    </div>
    {labels.map((label, index) => (
      <div key={label} role="radiogroup" aria-label={label} aria-required="true" className={styles.levelRow}>
        <span>{label}{oldScores?.[index] != null && <small>旧草稿 {oldScores[index]} 分</small>}</span>
        {hrLevels.map(level => <label key={level}>
          <input type="radio" name={group + "-" + index} aria-label={level} value={level}
            checked={values[index] === level} disabled={disabled}
            onChange={() => onChange(values.map((value, i) => i === index ? level : value))} />
        </label>)}
      </div>
    ))}
    </div>
    <RatingComment side="hr" note={note} disabled={disabled} onChange={onNote} />
  </div>;
}

export function HrReviewResult({ review, compact }: { review: HrReview; compact?: boolean }) {
  return <div className={styles.pair} data-compact={compact}>
    <section aria-label="HR 评分">
      <strong>HR · 软性能力</strong>
      <dl>{hrLabels.map((label, i) => <div className={styles.resultLine} key={label}>
        <dt>{label}</dt><dd><b>{review.levels[i]}</b></dd>
      </div>)}</dl>
      {!compact && review.note && <p className={styles.note}>{review.note}</p>}
    </section>
  </div>;
}

export function useMeetings(applicationId: string, version: number | undefined, enabled = true) {
  const [data, setData] = useState<{ id: string; rows: MeetingRequest[] } | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    let active = true;
    setError("");
    if (!enabled) return;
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
  }, [applicationId, version, revision, enabled]);
  const rows = !enabled ? [] : data?.id === applicationId ? data.rows : null;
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
          {card.status === "submitted" && <span>{earlier ? "上轮 → 本轮" :
            role === "technical" ? "面试分 / 100" : card.levels ? "面试评价" : "历史评分 / 100"}</span>}
        </div>
        {card.status !== "submitted" ? <p>待提交</p> : <>
          <dl>{card.axes.map((axis, i) => {
            const value = card.levels?.[i] ?? card.scores?.[i];
            const before = earlier?.levels?.[i] ?? earlier?.scores?.[i];
            return <div key={axis.requirementId ?? axis.label} className={styles.resultLine}>
              <dt title={axis.title}>{axis.label}</dt>
              <dd>{earlier && <span>{before ?? "—"}{role === "hr" && typeof before === "number" ? " 分" : ""} → </span>}
                <b>{value ?? "—"}</b></dd>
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
    card.status, card.scores, card.levels, card.note]);
  const edit = draft?.applicationId === meeting.applicationId && draft.source === source ? draft : null;
  const hr = side === "hr";
  const values = edit?.values ?? card.axes.map((_, i) =>
    hr ? card.levels?.[i] ?? "" : String(card.scores?.[i] ?? ""));
  const levels = hr ? values.map(value => isHrLevel(value) ? value : null) : null;
  const scores = hr ? [] : values.map(value => value === "" ? null : Number(value));
  const missing = (levels ?? scores).filter(value => value === null).length;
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
  const canSubmit = (hr ? values.length === hrLabels.length : values.length > 0) && !missing && invalid < 0;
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
        action: "score", version: meeting.version, ...(levels ? { levels } : { scores }),
        ratingNote: note.trim(), submit,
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
  const progress = <span aria-live="polite" className={styles.count}>{invalid >= 0 ? "请检查分数" :
    missing ? `${hr ? "待选" : "待填"} ${missing} 项` : hr ? "已选齐" : "已填齐"}</span>;
  return <section className={styles.editor} data-side={side} aria-label={titles[side] + "面试评分"}>
    <div className={styles.heading}>
      <div className={styles.roundTitle}>
        <h3>{side === "hr" ? "HR 评分" : "技术部评分"} · {interviewName(meeting.roundNumber)}</h3>
        {side === "hr" && progress}
      </div>
      {saved ? <span role="status">草稿已保存</span> : edit && <span role="status">尚未保存</span>}
    </div>
    {historical && <p className={styles.muted}>本轮沿用已保存的四项评分草稿。</p>}
    {levels ? <HrRatingFields group={"hr-" + meeting.id} labels={card.axes.map(axis => axis.label)}
      oldScores={card.scores} values={levels} disabled={locked}
      note={note} onNote={next => change({ values, note: next })}
      onChange={next => change({ values: next.map(value => value ?? ""), note })} />
    : <div className={styles.grid}>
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
    </div>}
    {!hr && !historical && <RatingComment side={side} note={note} disabled={locked}
      onChange={next => change({ values, note: next })} />}
    {invalid >= 0 && <p role="alert" className={styles.error}>「{card.axes[invalid].label}」请填 0 到 100 的整数。</p>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {confirming && <p role="status">提交后不能修改。另一方可以查看，求职者看不到评分和评语。</p>}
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
