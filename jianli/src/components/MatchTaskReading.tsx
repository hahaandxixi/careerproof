"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import type { MatchReport } from "@/lib/api/domain";
import { buildTaskStages } from "@/lib/task-pipeline";
import { demoCaseNames, displayFixtureText, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { firstReadingItem, readingFromReport, verifiedMatchFinding, type MatchTask } from "@/lib/match-task-preview";
import { sourceRelativePath, sourceLocationId } from "@/lib/source-label";
import { materialReportContext } from "@/lib/material-report-link";
import { VERDICT_LABELS } from "@/lib/verdict-display.js";
import EvidenceSnippet from "./EvidenceSnippet";
import { ErrorNotice } from "./AccessGate";
import { useAuth } from "./AuthProvider";

function resumeReadingText(text: string | null) {
  if (!text?.trim()) return "简历里没有找到对应说明。";
  const heading = /^测试案例\s*[：:]\s*(CP\d+)\s+([^；;\r\n]+?)\s*[；;]\s*简历版本\s*[：:]\s*v\d+$/iu.exec(text.trim());
  if (heading && demoCaseNames.some(entry => entry.caseId === heading[1].toUpperCase() && entry.resume === heading[2].trim())) {
    return "这条简历记录未提供具体工作内容。";
  }
  return text;
}

export default function MatchTaskReading({ task }: { task: MatchTask }) {
  const { user } = useAuth();
  const query = useSearchParams();
  const [report, setReport] = useState<MatchReport | null>(null);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const reportId = task.reportId;
  useEffect(() => {
    if (!reportId) return;
    let current = true;
    setLoadError("");
    api.getReport(reportId).then(value => {
      if (current && value.taskId === task.id) setReport(value);
    }).catch(reason => { if (current) setLoadError(errorMessage(reason)); });
    return () => { current = false; };
  }, [reportId, task.id, revision]);
  const finished = task.status === "completed";
  const stopped = task.status === "failed" || task.status === "cancelled";
  const saved = report && report.id === reportId && report.taskId === task.id ? readingFromReport(report) : null;
  const reading = saved ?? (finished && loadError ? null : task.matchPreview);
  const jobTitle = reading?.jobTitle ?? task.matchPreview?.jobTitle;
  const findings = reading ? reading.items.flatMap(i => {
    const finding = verifiedMatchFinding(reading, i);
    return finding ? [{ item: i, ...finding }] : [];
  }) : [];
  const finding = findings[0];
  const materials = reading?.materials ?? [];
  const items = reading?.items ?? [];
  const item = items.find(i => i.requirementId === query.get("item")) ?? finding?.item ?? firstReadingItem(items);
  const sources = item?.evidenceList ?? [];
  const firstCited = sources.find(s => s.citationId && item?.aiCitationIds.includes(s.citationId));
  const source = sources.find((s, i) => item && sourceLocationId(item.requirementId, s, i) === query.get("citation")) ?? firstCited ?? sources[0];
  const project = source && materials.find(m => m.kind === "project" && m.id === source.projectVersionId);
  const sourceKey = source && item ? sourceLocationId(item.requirementId, source, sources.indexOf(source)) : "";
  function select(requirementId: string, citation?: string) {
    const url = new URL(window.location.href);
    url.searchParams.set("item", requirementId);
    if (citation) url.searchParams.set("citation", citation);
    else url.searchParams.delete("citation");
    window.history.replaceState(null, "", url);
  }
  const fileParams = reportId && item ? materialReportContext(reportId, item.requirementId, sourceKey, "all") : new URLSearchParams();
  if (source?.projectFileId) {
    fileParams.set("fileId", source.projectFileId);
    fileParams.set("lineStart", String(source.lineStart));
    fileParams.set("lineEnd", String(source.lineEnd));
  }
  const readable = source && (!source.projectVersionId || !!project) && source.snippet?.trim() && source.lineStart > 0 && source.lineEnd >= source.lineStart;
  const fileHref = readable && user?.role === "student" && source.projectFileId && project ? `/materials/project/${encodeURIComponent(project.id)}?${fileParams}` : null;
  const explanation = findings.find(value => value.item === item)?.text;
  const firstRuleSource = items.flatMap(i => i.evidenceList).find(s => s.snippet?.trim() && s.lineStart > 0 && s.lineEnd >= s.lineStart
    && materials.some(m => m.kind === "project" && m.id === s.projectVersionId));
  const location = finding?.source ?? firstRuleSource;
  const stages = buildTaskStages(task);
  const failedExplanation = task.status === "failed" && task.explanationSourceReportId;
  const title = failedExplanation ? "AI 解读未完成" : finished ? "匹配报告已生成" : task.status === "failed" ? "匹配分析未完成" : task.status === "cancelled" ? "匹配分析已取消" : "正在分析岗位匹配";
  let message: string;
  if (failedExplanation) message = "可返回原报告查看结果，或重新确认发送范围后再试。";
  else if (stopped && task.matchExternalAiConsent !== false) message = "本次匹配已停止。请返回岗位核对材料，如需 AI 核对请重新勾选同意。";
  else if (stopped) message = task.status === "failed" ? "分析已中断，可以用相同版本重试。" : "本次任务已取消。";
  else if (finding) message = finding.text.match(/^[^。！？\n]+[。！？]?/u)?.[0] || finding.text;
  else if (finished && !saved) message = loadError ? "本次报告暂时无法读取。" : "正在读取已保存报告中的核对结果。";
  else if (finished && !finding) message = "岗位要求已核对，完整报告保留了本次材料与判断依据。";
  else if (reading?.fallbackUsed) message = "本次按站内规则核对，正在整理报告。";
  else if (task.currentStep === "正在调用模型分析证据与评级判据") message = "AI 正在对照材料，核对岗位要求。";
  else if (firstRuleSource) message = "已经找到与岗位要求有关的原文，正在核对这段材料能说明什么。";
  else if (task.status === "pending") message = "任务已提交，等待开始读取所选材料。";
  else if (task.progress >= 85) message = "本轮证据已核对，正在整理报告。";
  else if (task.progress >= 25) message = "正在从所选项目中查找与岗位要求有关的原文。";
  else message = "正在读取本次选定的简历和项目版本。";
  const expanded = !!saved && (query.get("details") === "1" || !!query.get("item"));
  function toggleEvidence() {
    const url = new URL(window.location.href);
    if (expanded) {
      url.searchParams.delete("details"); url.searchParams.delete("item"); url.searchParams.delete("citation");
    } else url.searchParams.set("details", "1");
    window.history.replaceState(null, "", url);
  }
  const stageLabels = ["读取材料", "查找依据", finding ? `${finding.provider} 核对` : reading?.fallbackUsed ? "规则核对" : "核对证据", "生成报告"];
  return <>
    <section className="match-progress-sheet" id="match-task-progress">
      <header><h1>{title}</h1>{jobTitle && <p className="match-job-title">{displayFixtureText(jobTitle)}</p>}</header>
      <ol className="match-progress" aria-label="岗位匹配阶段">{stages.map((stage, index) =>
        <li key={stage.key} data-state={stage.state} aria-current={stage.state === "current" ? "step" : undefined}>
          <span aria-hidden="true">{stage.state === "done" ? "✓" : ""}</span>{stageLabels[index]}
          <small className="sr-only">{({ done: "已完成", current: "当前阶段", pending: "未开始", failed: "已中断" })[stage.state]}</small>
        </li>)}</ol>
      <div className="match-progress-finding">
        <p role="status" data-match-progress-message data-match-ai-finding={(!stopped && finding) ? true : undefined}>
          {!stopped && finding && <strong>{finding.provider} 发现，</strong>}{message}
        </p>
        {location && !stopped && <span data-match-progress-source>{sourceRelativePath(location)} · 第 {location.lineStart}–{location.lineEnd} 行</span>}
      </div>
    </section>
    {loadError && <ErrorNotice message={loadError} retry={() => setRevision(v => v + 1)} />}
    {saved && <button className="match-evidence-toggle" type="button" aria-controls="match-task-reading" aria-expanded={expanded} onClick={toggleEvidence}>{expanded ? "收起本次依据" : "查看本次依据"}</button>}
    {expanded && reading && <div id="match-task-reading" className="match-reading-sheet">
    <aside><h2>本次使用的材料</h2>
      {["resume", "project"].map(kind => {
        const group = materials.filter(m => m.kind === kind);
        if (!group.length) return null;
        return <section key={kind}><h3>{kind === "resume" ? "简历" : "项目"}</h3><ul>{group.map(m =>
          <li key={m.id} data-source={m.id === project?.id || undefined}>{displayMaterialTitle(m.title, m.id)} <small>v{m.versionNumber}</small></li>
        )}</ul></section>;
      })}
      {!materials.length && <p>{stopped ? "暂无已记录的材料版本。" : "正在读取本次选定的材料版本…"}</p>}
    </aside>
    <section className="match-reading-main" aria-label="岗位要求核对">
      {!item && <div className="match-waiting"><h2>{stopped ? "本次核对已中断" : finished ? "读取本次匹配结果" : "正在查找岗位要求的依据"}</h2>
        <p>{stopped ? "已记录的处理状态见上方。" : finished && report ? "这份报告没有记录逐项要求。" : "找到依据后，这里会列出引用文件、行号和对应原文。"}</p></div>}
      {item && <>
        {items.length > 1 && <label className="match-switch">岗位要求 <select aria-label="选择岗位要求" value={item.requirementId} onChange={e => select(e.target.value)}>{items.map(i => <option key={i.requirementId} value={i.requirementId}>{i.requirementTitle}</option>)}</select></label>}
        <h2>{item.requirementTitle}</h2>
        <p className="match-resume-line"><span>简历记录</span>{resumeReadingText(item.claimText)}</p>
        <div className="match-source-head"><h3>项目原文</h3>{fileHref && <Link className="action-link" href={fileHref}>查看原文件 ↗</Link>}</div>
        {source ? <>
          {sources.length > 1 && <label className="match-switch">引用 <select aria-label="选择引用原文" value={sourceKey} onChange={e => select(item.requirementId, e.target.value)}>{sources.map((s, index) => {
            const key = sourceLocationId(item.requirementId, s, index);
            return <option key={key} value={key}>{sourceRelativePath(s)} · 第 {s.lineStart}–{s.lineEnd} 行</option>;
          })}</select></label>}
          <p className="match-source-meta">{project && <>{displayMaterialTitle(project.title, project.id)} v{project.versionNumber}　/　</>}{sourceRelativePath(source)} · 第 {source.lineStart}–{source.lineEnd} 行</p>
          {readable ? <EvidenceSnippet key={sourceKey} evidence={source} materials={materials} theme="dark" showContextNote={false} /> : <p>这条引用缺少可核对的原文或材料版本。</p>}
        </> : <p>尚未找到可引用的项目原文。</p>}
        <div className="match-explanation"><h3>{explanation ? "AI 对这条要求的解释" : "这条要求的核对情况"} {explanation && <small>{reading?.provider?.toLowerCase() === "deepseek" ? "DeepSeek" : reading?.provider}</small>}</h3>
          {explanation ? <p data-match-ai-explanation>{explanation}</p> : <p>{item.aiStatus === "pending" && !finished && !stopped ? "证据已列出，正在等待本次解释结果。" : "这条要求没有采用 AI 解释，下面显示站内规则的判断。"}</p>}
          <span className="match-verdict" data-verdict={item.verdict}>{VERDICT_LABELS[item.verdict] ?? "待核对"}</span>
        </div>
      </>}
    </section>
  </div>}
  </>;
}
