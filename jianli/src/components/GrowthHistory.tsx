"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import type { GrowthTask, PrivateAnswerDraft } from "@/lib/api/domain";
import { displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { applicantGuidance } from "@/lib/applicant-guidance";
import { useAuth } from "./AuthProvider";
import ListPagination from "./ListPagination";
import GrowthComparison from "./GrowthComparison";

// Compatibility for saved task URLs. This surface only reads existing records.
export default function GrowthHistory({ id }: { id?: string }) {
  const { user } = useAuth();
  return <History key={`${user?.id}:${id}`} id={id} />;
}

function History({ id }: { id?: string }) {
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [draftQuery, setDraftQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.listGrowthTasks>> | null>(null);
  const [task, setTask] = useState<GrowthTask | null>(null);
  const [draft, setDraft] = useState<PrivateAnswerDraft | null>(null);
  const [error, setError] = useState("");
  const [draftError, setDraftError] = useState("");
  const [busy, setBusy] = useState(true);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    let generation = 0;
    const read = () => {
      const ticket = ++generation;
      setTask(null); setResult(null); setDraft(null); setError(""); setDraftError("");
      const isHidden = document.visibilityState === "hidden";
      setHidden(isHidden); setBusy(!isHidden);
      if (isHidden) return;
      const operation = id ? api.growthTask(id).then(value => setTaskIfCurrent(value)) : api.listGrowthTasks(page, 20, query).then(value => { if (ticket === generation) setResult(value); });
      function setTaskIfCurrent(value: GrowthTask) {
        if (ticket !== generation) return;
        setTask(value);
        void api.getAnswerDraft(value.id).then(value => { if (ticket === generation) setDraft(value); }).catch(reason => { if (ticket === generation) setDraftError(errorMessage(reason)); });
      }
      void operation.catch(reason => { if (ticket === generation) setError(errorMessage(reason)); }).finally(() => { if (ticket === generation) setBusy(false); });
    };
    read(); document.addEventListener("visibilitychange", read);
    return () => { ++generation; document.removeEventListener("visibilitychange", read); };
  }, [id, page, query, revision]);
  if (hidden) return null;
  const guidance = task ? new Set([task.gap, task.originalAction].map(applicantGuidance).filter(Boolean)) : [];
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <Link className="text-sm text-brand-hover" href={id ? "/reports?tab=supplements" : "/reports"}>← {id ? "补充历史" : "我的报告"}</Link>
        <h1 className="page-title">{id ? "补充记录" : "补充历史"}</h1>
      </div>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => setRevision(value => value + 1)}>刷新</button>
    </div>
    {!id && (query || (result && result.total > 0)) && <form className="report-searchbar" onSubmit={event => {
      event.preventDefault();
      setPage(1);
      setQuery(draftQuery.trim());
    }}>
      <input className="field min-w-0 flex-1" type="search" aria-label="按岗位查找补充历史" placeholder="按岗位名称查找补充历史"
        maxLength={200} value={draftQuery} onChange={event => setDraftQuery(event.target.value)} />
      <button className="btn" type="submit">查找</button>
      {query && <button type="button" className="btn-ghost" onClick={() => { setDraftQuery(""); setQuery(""); setPage(1); }}>清除筛选</button>}
    </form>}
    {busy && <p role="status">正在读取…</p>}{error && <p role="alert" className="text-rose-700">{error}</p>}
    {result && <><ul className="space-y-3">{result.items.map(value => <li className="panel" key={value.id}><Link className="font-medium text-brand-hover" href={`/growth/${value.id}`}>{value.requirementTitle}</Link><p className="mt-1 text-sm text-slate-600">{displayJobTitle(value.jobTitle, value.jobId)} · {new Date(value.createdAt).toLocaleString("zh-CN")}</p></li>)}</ul>{result.total === 0 && (query ? <p>没找到这个岗位的补充记录。</p> : <p>还没有补充记录。<Link href="/reports" className="text-brand-hover underline">从报告补充材料</Link></p>)}{result.unavailableCount > 0 && <p role="status" className="text-amber-800">本页 {result.unavailableCount} 条记录暂不可读，可刷新重试。</p>}<ListPagination label="材料完善分页" value={result} busy={busy} onPage={setPage} /></>}
    {task && <>
      <section className="panel space-y-3"><h2 className="text-lg font-semibold">{task.requirementTitle}</h2><p className="text-sm text-slate-600">{displayJobTitle(task.jobTitle, task.jobId)}</p>
        {Array.from(guidance, line => <p key={line} className="whitespace-pre-wrap">{line}</p>)}
        <Link className="btn-secondary" href={`/reports/${task.baseReportId}#requirement-${task.requirementId}`}>原报告</Link>{task.targetReportId && <Link className="btn-secondary ml-3" href={`/reports/${task.targetReportId}`}>后续报告</Link>}
        {task.actionNeedsRecheck && <p role="alert" className="text-amber-800">原建议需重新核对。{task.taskPlanWarning}</p>}
        <details><summary className="cursor-pointer py-2">保存的计划与材料</summary><p>{task.plan.deliverable}</p><ol className="list-decimal pl-5">{task.plan.steps.map((step, i) => <li key={i}>{step}</li>)}</ol><ul className="mt-2 list-disc pl-5">{task.plan.acceptanceChecks.map((check, i) => <li key={i}>{check}</li>)}</ul>
          <ul className="mt-3 space-y-2">{task.materials.map(material => {
            const name = `${displayMaterialTitle(material.title, material.id)} · 第 ${material.versionNumber} 版`;
            return <li key={material.id}>{material.kind === "project"
              ? <Link className="text-brand-hover" href={`/materials/project/${material.id}`}>{name}</Link>
              : name
            }</li>;
          })}</ul>
        </details>
      </section>
      {task.comparison && <GrowthComparison task={task} />}
      {draft && <details className="panel"><summary className="cursor-pointer">已保存的私人草稿</summary><p className="mt-3 whitespace-pre-wrap">{draft.text}</p></details>}
      {draftError && <p role="alert" className="text-rose-700">私人草稿暂不可读：{draftError}</p>}
      {task.analysisError && <p role="alert" className="text-rose-700">当时分析未完成：{task.analysisError}</p>}
    </>}
  </div>;
}
