"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { actRequest, draftRatingComment, listRequests, type MeetingRequest, type RatingCard, type TeamRatings } from "@/lib/scheduling";
import { interviewLocked, interviewName } from "@/lib/interview-rounds";
import { hrLabels, hrLevels, isHrLevel, scoreLabels, type HrLevel, type HrReview } from "@/lib/recruitment";
import styles from "./InterviewRatings.module.css";

const titles = { technical: "用人部门", hr: "HR" } as const;
function ratingTitles(departmentName?: string | null) {
  return { technical: departmentName || titles.technical, hr: titles.hr };
}
type Side = keyof TeamRatings;

const comments = {
  hr: ["乐观", "内向", "表达清晰", "善于倾听", "应变灵活", "主动学习", "有责任心", "需要引导"],
  technical: ["思路清晰", "熟悉实现", "能讲取舍", "考虑边界", "定位问题", "测试明确", "原理待深入", "测试待补"],
} as const;

type CommentTarget = Pick<MeetingRequest, "applicationId" | "roundNumber" | "version">;

export function RatingComment({ side, note, disabled, onChange, target }: {
  side: Side; note: string; disabled: boolean; onChange: (value: string) => void; target: CommentTarget;
}) {
  const [tags, setTags] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState("");
  const [generated, setGenerated] = useState("");
  const latest = useRef({ note, disabled, onChange });
  latest.current = { note, disabled, onChange };
  const requestId = useRef(0);
  useEffect(() => () => { requestId.current++; }, []);
  const combined = note + (note && !note.endsWith("\n") ? "\n" : "") + preview;

  async function generate() {
    if (disabled || pending || !tags.length) return;
    const id = ++requestId.current;
    setPending(true);
    setPreview("");
    setError("");
    try {
      const result = await draftRatingComment(target.applicationId, target.roundNumber, {
        version: target.version, side, tags, externalAiConsent: true,
      });
      if (id !== requestId.current || latest.current.disabled) return;
      const current = latest.current.note;
      if (!current || (current === generated && current === note)) {
        latest.current.onChange(result.comment);
        setGenerated(result.comment);
      } else {
        setPreview(result.comment);
      }
    } catch (reason) {
      if (id === requestId.current) setError(reason instanceof Error && "status" in reason
        ? reason.message : "AI 生成失败，可重试或手写评语。");
    } finally {
      if (id === requestId.current) setPending(false);
    }
  }

  return <div className={styles.comment}>
    <span>面试评语<span className={styles.optional}>（选填）</span></span>
    <div className={styles.tags} role="group" aria-label={titles[side] + "评语标签"}>
      {comments[side].map(label => {
        const selected = tags.includes(label);
        return <button key={label} type="button" aria-pressed={selected}
          disabled={disabled || pending} onClick={() => {
            setTags(selected ? tags.filter(t => t !== label) : [...tags, label]);
            setPreview(""); setError("");
          }}>{label}</button>;
      })}
    </div>
    {tags.length > 0 && <div className={styles.actions}>
      <button type="button" className="action-link" disabled={pending || disabled} onClick={generate}>
        {pending ? "生成中…" : generated || preview ? "AI 重新生成" : "AI 生成评语"}
      </button>
      <span className={styles.optional}>仅将所选标签发送给模型</span>
    </div>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {preview && <div className={styles.conflict}>
      <strong>AI 草稿</strong><p>{preview}</p>
      {combined.length > 1000 && <p>追加后将超过 1000 字，请先精简评语。</p>}
      <div className={styles.actions}>
        <button type="button" className="action-link" disabled={disabled || combined.length > 1000}
          onClick={() => { onChange(combined); setGenerated(preview); setPreview(""); }}>追加到评语</button>
        <button type="button" className="action-link" onClick={() => setPreview("")}>放弃草稿</button>
      </div>
    </div>}
    <textarea aria-label="面试评语（选填）" placeholder="选择标签生成评语，或直接填写" value={note}
      rows={4} maxLength={1000} disabled={disabled} onChange={event => onChange(event.target.value)} />
  </div>;
}

export function HrRatingFields({ labels = hrLabels, group, values, disabled, onChange, oldScores, note, onNote, target }: {
  target: CommentTarget;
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
    <RatingComment key={target.version} target={target} side="hr" note={note} disabled={disabled} onChange={onNote} />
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

function accessLost(reason: unknown) {
  return [401, 403, 404, 410].includes((reason as { status?: number })?.status ?? 0);
}

export function useMeetings(applicationId: string, version: number | undefined, enabled = true, buffer?: RatingBuffer) {
  const [data, setData] = useState<{ id: string; rows: MeetingRequest[] } | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const setDraft = buffer?.[1], viewer = buffer?.[2];
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    let active = true;
    setError("");
    if (!enabled) return;
    listRequests(applicationId).then(rows => {
      if (!active) return;
      setDraft?.(draft => {
        if (!draft || draft.applicationId !== applicationId) return draft;
        const row = rows.find(item => item.id === draft.meetingId && item.applicationId === applicationId);
        if (!row || !mayRate(row, draft.side, viewer)) return null;
        const card = ownCard(row, draft.side);
        if (card.status === "submitted" || draft.source !== ratingSource(row, draft.side, viewer, card)) return null;
        if (draft.state === "saving") return draft;
        if (!draft.submit && card.status === "draft" && matchesInput(card, draft)) return null;
        return draft.state === "checking" ? { ...draft, state: "retry" } : draft;
      });
      setData({ id: applicationId, rows: rows.filter(row => row.applicationId === applicationId)
        .sort((a, b) => a.roundNumber - b.roundNumber || Date.parse(a.createdAt) - Date.parse(b.createdAt)) });
    }, reason => {
      if (!active) return;
      if (accessLost(reason)) setDraft?.(draft => draft?.applicationId === applicationId ? null : draft);
      setData(null);
      setError(accessLost(reason) ? "当前账号已无法查看本轮面试，请核对授权。" : "面试记录暂时无法读取，请重新读取后核对。");
    });
    return () => { active = false; };
  }, [applicationId, version, revision, enabled, setDraft, viewer]);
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

// Only the current assignee can remind the other interviewer. Read the
// active request on click so an old roster cannot target a different round.
export function ScoreReminder({ applicationId, roundNumber, side, viewer, availableAt, busy, departmentName }: {
  departmentName?: string | null;
  applicationId: string; roundNumber: number; side: Side; viewer: string;
  availableAt?: string | null; busy?: boolean;
}) {
  const [receipt, setReceipt] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const until = receipt || availableAt;
  const canSendAgain = useStarted(until);
  const other = side === "hr" ? "technical" : "hr";
  const label = other === "hr" ? " HR " : ratingTitles(departmentName).technical;
  if (until && !canSendAgain) return <span role="status">已提醒{label.trimEnd()}</span>;

  async function remind() {
    if (busy || pending.current) return;
    pending.current = true;
    setSending(true);
    setError("");
    try {
      const rows = await listRequests(applicationId);
      if (!active.current) return;
      const row = rows.find(r => r.applicationId === applicationId && r.roundNumber === roundNumber && mayRate(r, side, viewer));
      if (row?.ratings?.[side].status !== "submitted" || row.ratings[other].status === "submitted") {
        setError("本轮已无需提醒，请刷新查看。");
        return;
      }
      const next = row.reminderAvailableAt ?? row.ratings[side].reminderAvailableAt;
      if (next && Date.parse(next) > Date.now()) {
        setReceipt(next);
        return;
      }
      const updated = await actRequest(row.id, { action: "remind_score", version: row.version });
      const at = updated?.reminderAvailableAt ?? updated?.ratings?.[side].reminderAvailableAt;
      if (updated?.id === row.id && at) setReceipt(at);
      else setError("未能确认提醒是否送达，请刷新核对。");
    } catch (reason) {
      setError(accessLost(reason) ? "已无法提醒，请刷新查看。" :
        (reason as { status?: number })?.status === 409 ? "本轮有更新，请刷新后核对。" : "未能确认提醒是否送达，请刷新核对。");
    } finally {
      pending.current = false;
      setSending(false);
    }
  }
  return <>
    <button className="action-link" type="button" disabled={busy || sending} onClick={() => void remind()}>
      {sending ? "正在提醒…" : `提醒${label}评分`}
    </button>
    {error && <span role="alert">{error}</span>}
  </>;
}

export function RatingResults({ ratings, compact = false, previous, departmentName }: {
  departmentName?: string | null;
  ratings: TeamRatings; compact?: boolean; previous?: TeamRatings | null;
}) {
  if (ratings.technical.status !== "submitted" || ratings.hr.status !== "submitted") return null;
  const titles = ratingTitles(departmentName);
  const compare = previous?.technical.status === "submitted" && previous.hr.status === "submitted";
  return <div className={styles.pair} data-compact={compact}>
    {(["technical", "hr"] as const).map(role => {
      const card = ratings[role];
      const earlier = compare ? previous[role] : null;
      return <section key={role} aria-label={titles[role] + "评分"}>
        <div className={styles.heading}><strong>{titles[role]} · {role === "technical" ? "岗位要求" : "软性能力"}</strong>
          <span>{earlier ? "上轮 → 本轮" :
            role === "technical" ? "面试分 / 100" : card.levels ? "面试评价" : "历史评分 / 100"}</span>
        </div>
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
      </section>;
    })}
  </div>;
}

// One page-local edit survives a roster refresh. The shared workflow version
// can advance independently of this person's card.
export type RatingEdit = {
  applicationId: string; meetingId: string; side: Side; source: string; base: string; version: number;
  values: string[]; note: string; submit?: boolean; state?: "saving" | "checking" | "retry";
};
export type RatingBuffer = [RatingEdit | null, Dispatch<SetStateAction<RatingEdit | null>>, viewer?: string];

function mayRate(row: MeetingRequest, side: Side, viewer?: string) {
  const owner = side === "hr" ? row.assigneeHrId : row.interviewerId;
  return !!viewer && owner === viewer && (row.status === "invited" || row.status === "confirmed")
    && !!(row.ratings?.[side] || (side === "technical" && row.scores));
}

function ownCard(row: MeetingRequest, side: Side): RatingCard {
  // Only a pre-upgrade technical draft has scores but no two-party cards.
  return row.ratings?.[side] ?? {
    status: "draft", scores: row.scores!, note: "", axes: scoreLabels.map(label => ({ label, base: null })),
  };
}

function ratingSource(row: MeetingRequest, side: Side, viewer: string | undefined, card: RatingCard) {
  return JSON.stringify([row.applicationId, row.jobId, row.id, row.roundNumber, row.startsAt, side, viewer,
    row.interviewerId, row.assigneeHrId, card.axes.map(axis => [axis.requirementId, axis.label])]);
}

function cardSnapshot(card: RatingCard) {
  return JSON.stringify([card.status, card.scores, card.levels, card.note]);
}

function matchesInput(card: RatingCard, draft: RatingEdit) {
  const values = draft.side === "hr" ? card.levels : card.scores;
  return card.note === draft.note.trim() && values?.length === draft.values.length
    && values.every((value, index) => String(value ?? "") === draft.values[index]);
}

type EditorProps = {
  buffer: RatingBuffer;
  meeting: MeetingRequest;
  side: Side;
  busy?: boolean;
  onSaved: () => void;
  onRecheck: (lostAccess: boolean) => void;
  onEvidence?: (id: string) => void;
};

export default function InterviewRatings({ meeting, side, busy, onSaved, onEvidence, onRecheck, buffer }: EditorProps) {
  const titles = ratingTitles(meeting.departmentName);
  const historical = !meeting.ratings;
  const card = ownCard(meeting, side);
  const peer = side === "hr" ? "technical" : "hr";
  const [draft, setDraft, viewer] = buffer;
  const source = ratingSource(meeting, side, viewer, card);
  const base = cardSnapshot(card);
  const [denied, setDenied] = useState(false);
  const allowed = !denied && mayRate(meeting, side, viewer);
  const edit = allowed && card.status !== "submitted" && draft?.source === source ? draft : null;
  const hr = side === "hr";
  const values = edit?.values ?? card.axes.map((_, i) =>
    hr ? card.levels?.[i] ?? "" : String(card.scores?.[i] ?? ""));
  const levels = hr ? values.map(value => isHrLevel(value) ? value : null) : null;
  const scores = hr ? [] : values.map(value => value === "" ? null : Number(value));
  const missing = (levels ?? scores).filter(value => value === null).length;
  const invalid = scores.findIndex(score => score !== null && (!Number.isInteger(score) || score < 0 || score > 100));
  const note = edit?.note ?? card.note;
  const [confirmVersion, setConfirmVersion] = useState<number | null>(null);
  const confirming = confirmVersion !== null && confirmVersion === meeting.version;
  const writing = useRef(false);
  const [finishing, setFinishing] = useState(false);
  const [finishProblem, setFinishProblem] = useState("");
  const saving = edit?.state === "saving";
  const checking = edit?.state === "checking";
  const conflict = edit && !saving && !checking && edit.base !== base;
  const retry = edit && !saving && !checking && (edit.state === "retry" || edit.version !== meeting.version);
  const saved = card.status === "draft" && (!edit || (edit.submit && matchesInput(card, edit)));
  const started = useStarted(meeting.startsAt);
  const dirty = !!edit && !saved;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  if (!allowed) return <p role="alert">本轮已结束或负责人已变更，请返回任务列表核对。</p>;
  if (card.status === "submitted") return <div className={styles.editor}>
    <strong>{titles[side]}已提交{interviewName(meeting.roundNumber)}评分</strong>
    {meeting.ratings![peer].status === "submitted" ? <RatingResults departmentName={meeting.departmentName} ratings={meeting.ratings!} />
      : <p>等待{peer === "hr" ? " HR " : titles.technical}评分。双方提交后可互看评分和评语。{" "}
          <ScoreReminder departmentName={meeting.departmentName} applicationId={meeting.applicationId} roundNumber={meeting.roundNumber}
            side={side} viewer={viewer!} busy={busy} availableAt={card.reminderAvailableAt ?? meeting.reminderAvailableAt} />
        </p>}
  </div>;
  if (!started) return <p className={styles.muted}>面试尚未开始。</p>;
  if (!historical && !interviewLocked(meeting.ratings)) {
    async function finish() {
      if (busy || finishing || writing.current) return;
      writing.current = true;
      setFinishing(true);
      setFinishProblem("");
      try {
        const updated = await actRequest(meeting.id, { action: "finish_interview", version: meeting.version });
        if (updated?.ratings?.[side].interviewFinished && updated.ratings[peer].interviewFinished && updated.version > meeting.version &&
            mayRate(updated, side, viewer) && ratingSource(updated, side, viewer, updated.ratings[side]) === source) {
          onSaved();
          return;
        }
        setFinishProblem("未能确认面试状态，请核对最新记录后再操作。");
        onRecheck(false);
      } catch (reason) {
        const lost = accessLost(reason);
        if (lost) setDenied(true);
        setFinishProblem("暂未确认面试已完成，请核对最新记录后再操作。");
        onRecheck(lost);
      } finally {
        writing.current = false;
        setFinishing(false);
      }
    }
    return <section className={styles.editor} aria-label={titles[side] + "确认面试结束"}>
      <h3>{interviewName(meeting.roundNumber)}结束了吗？</h3>
      <p>确认后双方可独立评分{card.status === "draft" ? "，可继续编辑已保存的草稿" : ""}。</p>
      <p className={styles.muted}>完成后无法改期、取消或标记未出席。</p>
      {finishProblem && <p role="alert" className={styles.error}>{finishProblem}</p>}
      <div className={styles.actions}>
        <button type="button" className="btn" disabled={busy || finishing}
          onClick={() => void finish()}>{finishing ? "正在确认…" : "确认结束"}</button>
      </div>
    </section>;
  }
  const locked = !!(busy || saving || checking || conflict);
  const canSubmit = (hr ? values.length === hrLabels.length : values.length > 0) && !missing && invalid < 0;
  function change(next: { values: string[]; note: string }) {
    setConfirmVersion(null);
    setDraft({ applicationId: meeting.applicationId, meetingId: meeting.id, side, source, base, version: meeting.version, ...next });
  }
  async function save(submit: boolean) {
    if (writing.current || locked || invalid >= 0 || (submit && !canSubmit)) return;
    if (submit && !confirming) { setConfirmVersion(meeting.version); return; }
    writing.current = true;
    setConfirmVersion(null);
    const attempt: RatingEdit = { applicationId: meeting.applicationId, meetingId: meeting.id, source, side, base,
      version: meeting.version, values, note, submit, state: "saving" };
    setDraft(attempt);
    function recheck(lostAccess: boolean) {
      if (lostAccess) setDenied(true);
      setDraft(prev => prev !== attempt ? prev : lostAccess ? null : { ...attempt, state: "checking" });
      onRecheck(lostAccess);
    }
    try {
      const updated = await actRequest(meeting.id, {
        action: "score", version: meeting.version, ...(levels ? { levels } : { scores }),
        ratingNote: note.trim(), submit,
      });
      if (!updated || updated.id !== meeting.id || updated.applicationId !== meeting.applicationId) return recheck(true);
      const result = ownCard(updated, side);
      if (updated.version <= meeting.version || ratingSource(updated, side, viewer, result) !== source ||
          !matchesInput(result, attempt) || (historical ? !updated.scores :
            result.status !== (submit ? "submitted" : "draft"))) return recheck(false);
      setDraft(prev => prev === attempt ? { ...attempt, state: "checking" } : prev);
      onSaved();
    } catch (reason) {
      recheck(accessLost(reason));
    } finally { writing.current = false; }
  }
  const progress = <span aria-live="polite" className={styles.count}>{invalid >= 0 ? "请检查分数" :
    missing ? `${hr ? "待选" : "待填"} ${missing} 项` : hr ? "已选齐" : "已填齐"}</span>;
  return <section className={styles.editor} data-side={side} aria-label={titles[side] + "面试评分"}>
    <div className={styles.heading}>
      <div className={styles.roundTitle}>
        <h3>{side === "hr" ? "HR 评分" : titles.technical + "评分"}{(hr || !onEvidence) && ` · ${interviewName(meeting.roundNumber)}`}</h3>
        {side === "hr" && progress}
      </div>
      {edit && <span role="status">{saving ? (edit.submit ? "正在提交…" : "正在保存…") :
        checking ? "正在核对…" : saved ? "尚未提交" : "尚未保存"}</span>}
    </div>
    {historical && <p className={styles.muted}>本轮沿用已保存的四项评分草稿。</p>}
    {levels ? <HrRatingFields target={meeting} group={"hr-" + meeting.id} labels={card.axes.map(axis => axis.label)}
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
    {!hr && !historical && <RatingComment key={meeting.version} target={meeting} side={side} note={note} disabled={locked}
      onChange={next => change({ values, note: next })} />}
    {invalid >= 0 && <p role="alert" className={styles.error}>「{card.axes[invalid].label}」请填 0 到 100 的整数。</p>}
    {checking && <p role="status">保存结果待核对，已保留本页输入。<button type="button" className="action-link"
      onClick={() => onRecheck(false)}>重新读取</button></p>}
    {conflict && <div className={styles.conflict} role="alert">
      <strong>本人草稿已在其他页面修改。本页输入已保留。</strong>
      <p>最新草稿 · {card.axes.map((axis, i) => axis.label + " " + (card.levels?.[i] ?? card.scores?.[i] ?? "待填")).join("，")}</p>
      {card.note && <p>{card.note}</p>}
      <p>采用最新草稿会替换上方内容。保留本页输入后，需再点一次保存。</p>
      <div className={styles.actions}>
        <button className="btn-secondary" type="button" disabled={busy} onClick={() => setDraft(null)}>采用最新草稿</button>
        <button className="btn-secondary" type="button" disabled={busy} onClick={() => change({ values, note })}>保留本页输入</button>
      </div>
    </div>}
    {retry && !conflict && !confirming && <p role="alert" className={styles.error}>
      {edit.submit ? "评分未提交，已重新读取本轮。请核对后再次提交。" :
        <>{edit.state === "retry" ? "评分未保存，已重新读取本轮。" : "本轮有更新。"}本页输入已保留，请核对后再保存或提交。</>}
    </p>}
    {confirming && <p role="status">提交后不能修改。双方提交后才能互看评分和评语，求职者不可见。</p>}
    <div className={styles.actions}>
      {side === "technical" && progress}
      {saved && <span role="status" className={styles.saved}>草稿已保存</span>}
      {confirming ? <button type="button" className="btn-secondary" disabled={locked} onClick={() => setConfirmVersion(null)}>再检查</button>
        : <button type="button" className="btn-secondary" disabled={locked || invalid >= 0 || (saved && !historical)}
            onClick={() => void save(false)}>{retry && !conflict && !saved ? "重新保存草稿" : "保存草稿"}</button>}
      <button type="button" className="btn" disabled={locked || !canSubmit} onClick={() => void save(true)}>
        {confirming ? "确认提交评分" : "提交评分"}
      </button>
    </div>
  </section>;
}
