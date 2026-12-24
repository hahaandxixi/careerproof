"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { api, errorMessage, request } from "@/lib/api/client";
import { hrLevels, validTeamRatings, type InterviewRound, type RecruitmentEntry } from "@/lib/recruitment";
import type { TeamRatings } from "@/lib/scheduling";
import styles from "./RoundReport.module.css";

function PortraitNote({ note }: { note: string }) {
  const [expanded, setExpanded] = useState(false);
  const text = Array.from(note.trim().replace(/\s+/g, " "));
  if (!text.length) return null;
  if (text.length <= 72) return <p>{text.join("")}</p>;
  return <p>
    {expanded ? note : text.slice(0, 72).join("") + "…"}{" "}
    <button type="button" className="action-link" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "收起评语" : "展开评语"}</button>
  </p>;
}

export function InterviewChart({ ratings, compact = false }: { ratings: TeamRatings; compact?: boolean }) {
  if (ratings.technical.status !== "submitted" || ratings.hr.status !== "submitted") return null;
  return <div className={styles.charts} data-compact={compact} aria-label="本轮面试表现">
    {(["technical", "hr"] as const).map(role => {
      const card = ratings[role];
      return <div key={role}>
        <strong>{role === "hr" ? "HR · 综合素质" : "用人部门 · 专业能力"}</strong>
        {card.axes.map((a,i) => {
          const value = card.levels?.[i] ?? card.scores?.[i];
          if (value == null) return null;
          return <div className={styles.line} key={a.requirementId ?? a.label}>
            <span title={a.title}>{a.label}</span>
            {typeof value === "number" ? <span aria-hidden="true" className={styles.bar}><i style={{width:value+"%"}} /></span>
              : <span aria-hidden="true" className={styles.levels}>{hrLevels.map((level,n) =>
                <i key={level} data-active={n <= hrLevels.indexOf(value)} />)}</span>}
            <b>{value}</b>
          </div>;
        })}
        {card.note && (compact ? <PortraitNote key={card.note} note={card.note} /> : <p>{card.note}</p>)}
      </div>;
    })}
  </div>;
}

type Props = {entry: RecruitmentEntry; busy: boolean; onUpdated?: () => void};
export default function RoundReport({entry,busy,onUpdated}: Props) {
  const rounds = entry.rounds.filter(validTeamRatings);
  const [number,setNumber] = useState(0);
  const missing = rounds.find(r => !r.interviewReport?.confirmedAt);
  const round = rounds.find(r => r.roundNumber === number) ?? missing ?? rounds.at(-1);
  if (!round || entry.managedByAnotherHr || entry.awaitingHrClaim) return null;
  return <section className={styles.panel} aria-label="面试报告">
    <div className={styles.row}><h3>面试报告</h3>
      {rounds.length > 1 ? <select className="field" aria-label="报告轮次" value={round.roundNumber}
        onChange={e => setNumber(Number(e.target.value))}>
        {rounds.map(r=><option key={r.roundNumber} value={r.roundNumber}>第 {r.roundNumber} 轮{r.interviewReport?.confirmedAt && " · 已归档"}</option>)}
      </select> : <span>第 {round.roundNumber} 轮</span>}
    </div>
    <Editor key={entry.applicationId+":"+round.roundNumber+":"+entry.version}
      entry={entry} round={round} busy={busy} onUpdated={onUpdated} />
    {missing && !entry.finalResult && !entry.archived && <button type="button" className="action-link"
      disabled={busy} onClick={event => {
        const panel = event.currentTarget.closest("section");
        setNumber(missing.roundNumber);
        requestAnimationFrame(() => {
          panel?.scrollIntoView({block:"center"});
          panel?.querySelector("textarea")?.focus({preventScroll:true});
        });
      }}>去确认面试报告 · 第 {missing.roundNumber} 轮</button>}
  </section>;
}

function Editor({entry,round,busy,onUpdated}: Props & {round: InterviewRound}) {
  const report = round.interviewReport;
  const locked = !!report?.confirmedAt;
  const [text,setText] = useState(report?.comment ?? "");
  const [pending,setPending] = useState("");
  const [error,setError] = useState("");
  const [preview,setPreview] = useState(false);
  const [printing,setPrinting] = useState(false);
  const ratings = report?.ratings ?? round.ratings!;
  const disabled = busy || !!pending;
  const date = new Date(report?.startsAt ?? round.startsAt).toLocaleString("zh-CN");
  async function save(action:"confirm"|"draft") {
    if (disabled) return;
    if (action === "draft" && !window.confirm("将本轮评分项、分数、等级和脱敏评语发送给 DeepSeek？脱敏可能遗漏个人信息。草稿会替换当前评语。")) return;
    setPending(action); setError("");
    try {
      await request(`/applications/${entry.applicationId}/rounds/${round.roundNumber}/report`, {
        method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({version:entry.version,action,...(action==="draft"
          ? {externalAiConsent:true} : {comment:text.trim(),confirmed:true})}),
      });
      onUpdated?.();
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setPending(""); }
  }
  async function printReport() {
    setError(""); setPending("print");
    try {
      const current = await api.applicationDetail(entry.applicationId);
      if (current.id !== entry.applicationId || current.status === "withdrawn") throw new Error("授权已失效");
      setPrinting(true);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        window.print();
        setPrinting(false);
      }));
    } catch(reason) { setError(errorMessage(reason)); }
    finally { setPending(""); }
  }
  const content = <>
    <div className={styles.row}><strong>{report?.candidate ?? entry.name} · {report?.job ?? entry.jobTitle}</strong><span>{date}</span></div>
    <InterviewChart ratings={ratings} />
    <div className={styles.row}><strong>综合评语</strong>{report?.model && <span>{locked ? "AI 辅助 · HR 已审核" : "AI 草稿 · 待审核"}</span>}</div>
    {(preview || locked) && <p className={styles.comment}>{locked ? report!.comment : text.trim()}</p>}
    {locked && <p className={styles.source}>{report!.reviewer} 已确认 · {new Date(report!.confirmedAt!).toLocaleString("zh-CN")} · 本轮资料已归档</p>}
  </>;
  return <>
    {content}
    {locked ? <>
      <button className="btn-secondary" disabled={disabled} onClick={printReport}>打印报告</button>
      {printing && createPortal(<article className={styles.print}>
        <p className={styles.row}><span>{report!.company}</span><span>智能捷聘</span></p><h1>面试报告 · 第 {round.roundNumber} 轮</h1>{content}
      </article>,document.body)}
    </> : entry.archived || entry.finalResult ? <p>本轮未确认报告</p> : preview ?
      <><p>确认后保存本轮安排、双方评价和报告。招聘结果需单独发送。</p>
        <div className={styles.row}>
          <button className="btn-secondary" disabled={disabled} onClick={()=>setPreview(false)}>返回修改</button>
          <button className="btn" disabled={disabled} onClick={()=>save("confirm")}>确认报告并归档本轮</button>
        </div></> :
      <><textarea className="field" rows={5} maxLength={1800} aria-label="综合评语"
          value={text} disabled={!!pending} onChange={e=>setText(e.target.value)} placeholder="填写优势、依据和待核实事项" />
        <div className={styles.row}>
          <button className="btn-secondary" disabled={disabled} onClick={()=>save("draft")}>{pending==="draft" ? "正在分析…" : "AI 草拟评语"}</button>
          <button className="btn" disabled={disabled || !text.trim()} onClick={()=>setPreview(true)}>预览报告</button>
        </div></>}
    {error && <p role="alert" className="text-rose-800">{error}</p>}
  </>;
}
