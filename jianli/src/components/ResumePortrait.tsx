"use client";
import { useEffect, useState, type ReactNode } from "react";
import { api, errorMessage, type ApplicationView } from "@/lib/api/client";
import type { MatchReport } from "@/lib/api/domain";
import { InterviewChart } from "./RoundReport";
import { JobPortrait } from "./TechnicalEvidence";
import styles from "./TechnicalReview.module.css";

// Read only the resume text authorized for this application, never the current account profile.
function resumeProfile(text: string) {
  const fields = new Map<string, string>();
  const excerpt: string[] = [];
  for (const row of text.split("\n")) {
    if (/^姓名[：:]\s*\[已脱敏姓名\]$/.test(row.trim())) continue;
    const match = row.trim().match(/^(学校|毕业院校|院校|专业|所学专业|毕业时间|预计毕业时间|毕业年份)\s*[:：]\s*(.{1,60})$/);
    if (!match || /[|｜；;]/.test(row) || /^(?:无|未知|未填写|未提供|待定|[-—]+)$/.test(match[2])) {
      excerpt.push(row);
      continue;
    }
    const label = match[1].includes("专业") ? "专业" : /学校|院校/.test(match[1]) ? "学校" : match[1];
    if (!fields.has(label)) fields.set(label, match[2]);
    else excerpt.push(row);
  }
  return { education: Array.from(fields, ([key, value]) => key + "　" + value), excerpt: excerpt.join("\n").trim() };
}

export default function ResumePortrait({ application, report, state, children, selected, onSelect }: {
  application: ApplicationView; report: MatchReport; state: string; children?: ReactNode;
  selected?: string; onSelect?: (id: string) => void;
}) {
  const [updated, setUpdated] = useState<ApplicationView>();
  const [retrying, setRetrying] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  if (updated?.id === application.id && updated.report && report.analysisState !== "completed") {
    report = updated.report;
    application = updated;
  }
  const pending = retrying || ["pending", "running"].includes(report.analysisState ?? "");
  useEffect(() => {
    if (!pending) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const fresh = await api.openApplication(application.id);
        if (active) { setUpdated(fresh); setRetrying(false); }
      } catch { if (active) setUnavailable(true); }
    }, 3500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [application.id, pending, updated]);
  const axes = application.technicalAxes ?? [];
  const [chosen, setChosen] = useState("");
  const [selectedRound, setRound] = useState(0);
  const rounds = application.interviewRounds ?? [];
  const round = rounds.find(r=>r.number===selectedRound) ?? rounds.at(-1);
  const [hover, setHover] = useState("");
  const [error, setError] = useState("");
  const id = hover || selected || chosen || axes[0]?.requirementId;
  const finding = report.items.find(row => row.requirementId === id);
  const axis = axes.find(row => row.requirementId === id);
  const resume = report.materials.find(m => m.kind === "resume");
  const projects = report.materials.filter(m => m.kind === "project");
  const { education, excerpt } = resumeProfile(report.resumeText ?? "");
  const ready = report.analysisState === "completed";
  const select = (key: string) => { setChosen(key); onSelect?.(key); };
  async function download() {
    try {
      setError("");
      const { blob, filename } = await api.downloadApplicationResume(application.id);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (reason) { setError(errorMessage(reason)); }
  }
  if (unavailable) return <p role="alert">无法读取授权材料，请返回名单重新核对。</p>;
  return <div className={`${styles.profile} ${styles.portrait}`} aria-label="候选人画像">
    <section className={styles.panel}>
      <div className={styles.header}><h2>个人档案</h2>{children}</div>
      <div className={styles.person}>
        <div className={styles.avatar} data-avatar aria-hidden="true"><span>{application.candidateName.slice(0,1)}</span></div>
        <div className={styles.identity}><h2 className={styles.candidateName}>{application.candidateName}</h2><p>{application.jobTitle}</p></div>
      </div>
      {education.length > 0 && <div className="mt-3 space-y-1 break-words text-sm">
        {education.map(line => <p key={line}>{line}</p>)}
      </div>}
      {excerpt && <div className="my-4 max-h-40 overflow-auto whitespace-pre-wrap break-words text-sm leading-7">{excerpt}</div>}
      {application.canDownloadResume && <button className="action-link" type="button" onClick={download}>下载简历 · 第 {resume?.versionNumber} 版</button>}
      {error && <p role="alert">{error}</p>}
    </section>
    <section className={styles.panel}>
      <div className={styles.header}><h2>岗位对照</h2>
        <span>{ready ? application.overallScore == null ? "AI 分析 · 待核对" : "AI 分析 · 材料覆盖 " + application.overallScore + "%" :
          report.analysisState === "manual" ? "人工核对" : report.analysisState === "failed" ? "AI 分析失败 · 可人工核对" : "分析中 · 可先人工核对"}</span>
      </div>
      {report.analysisState === "failed" && !application.finalResult && !application.reviewDecision &&
        <button type="button" disabled={retrying} className="action-link" onClick={async () => {
          try { setError(""); await api.retryResumeAnalysis(application.id); setRetrying(true); }
          catch (reason) { setError(errorMessage(reason)); }
        }}>{retrying ? "正在重新分析…" : "重试分析"}</button>}
      {ready && <JobPortrait axes={axes} selectedId={id} onChoose={select} onHover={setHover} embedded />}
      <div className="my-3 grid grid-cols-2 gap-2">
        {axes.map(a => <button type="button" key={a.requirementId} aria-pressed={a.requirementId === id}
          className={a.requirementId === id ? "btn btn-compact" : "btn-secondary btn-compact"}
          onMouseEnter={() => setHover(a.requirementId)} onMouseLeave={() => setHover("")}
          onClick={() => select(a.requirementId)}>{a.label} · {a.base == null ? "待核对" : `材料相关度 ${a.base}`}</button>)}
      </div>
      <div className="space-y-1 break-words text-sm leading-6">
        <strong>{axis?.title}</strong>
        {axis?.base != null && <p className="text-sm text-slate-600">分值反映材料与要求的相关程度，实际能力待面试核实。</p>}
        {finding?.quote && <blockquote className="border-l-2 border-brand-line pl-3 text-slate-600">“{finding.quote}”</blockquote>}
        {finding && <>{!finding.quote && <p>简历中尚无可核对的依据。</p>}<p>待核实　{finding.check?.replace(/^(?:需|待)?核实[：，、 ]?/, "")}</p></>}
      </div>
    </section>
    <section className={styles.panel}>
      <div className={styles.header}><h2>面试评价</h2>
        {round && (rounds.length > 1 ? <select aria-label="面试轮次" value={round.number} onChange={e=>setRound(Number(e.target.value))}>
          {rounds.map(r=><option key={r.number} value={r.number}>第 {r.number} 轮</option>)}
        </select> : <span>第 {round.number} 轮</span>)}
      </div>
      {round ? <InterviewChart compact ratings={round.ratings} /> : <p className="mt-2 text-sm">{application.screening === "pending" ? "待初筛" : application.screening === "declined" ? "初筛未通过" : state || "待评分"}</p>}
    </section>
    <section className={styles.panel}>
      <div className={styles.header}><h2>作品材料</h2></div>
      {!projects.length && <p className="mt-2 text-sm text-slate-600">未附作品</p>}
      {projects.map(m => {
        const sample = report.previews?.[m.id];
        return <details key={m.id}><summary>{m.title} · 第 {m.versionNumber} 版{m.materialRole === "reference" && " · 参考资料"}</summary>
          {sample ? <><p>{sample.file}</p><pre className="max-h-60 overflow-auto whitespace-pre-wrap">{sample.excerpt}</pre></> : <p>暂无文字预览</p>}
        </details>;
      })}
    </section>
  </div>;
}
