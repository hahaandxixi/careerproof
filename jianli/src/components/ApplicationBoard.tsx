"use client";
import { displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import IdentityName from "./IdentityName";
import ApplicationReply from "./ApplicationReply";
import type { RatingEdit } from "./InterviewRatings";
import TechnicalReview, { ReviewerWorkspace } from "./TechnicalReview";
import ApplicationHandoff from "./ApplicationHandoff";
import type { ReviewInterviewStore } from "./ReviewInterview";
import { updateApplicationHandoff } from "@/lib/application-handoff";
import ApplicationFixedReport, { CompleteFixedRequirements, frozenReport, SelectedRequirementEvidence } from "./ApplicationFixedReport";
import { identityLabel } from "@/lib/demo-display-identity.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import dynamic from "next/dynamic";
import Link from "next/link";
import ListPagination from "./ListPagination";
import CandidatePairComparison, { type PairReadingMode } from "./CandidatePairComparison";
import CandidateOverview, { SingleReadingSwitch, type EvidenceDrawer, type ScreeningSelection } from "./CandidateOverview";
import { otherEvidenceBuckets, primaryEvidenceBuckets, type ApplicationEvidenceCounts, type EvidenceCandidate } from "@/lib/application-evidence-counts";
import { api, ApiError, errorMessage, request } from "@/lib/api/client";
import type { ApplicationView } from "@/lib/api/client";
import ReviewQueue from "./ReviewQueue";
import type { Enterprise } from "@/lib/api/domain";
import { enterpriseAccess } from "@/lib/site-navigation";
import { applicationAnchorId, clearApplicationAnchor, includeApplicationTarget } from "@/lib/notification-session";
import { createApplicationAnchorRevealer } from "@/lib/application-anchor";
import AccessGate from "./AccessGate";
import { useAuth } from "./AuthProvider";
// 雷达图只在打开对照详情时渲染，按需加载，减小首屏包体。
const ResumePortrait = dynamic(() => import("./ResumePortrait"));
const SkillRadar = dynamic(() => import("./SkillRadar"), {
  ssr: false,
  loading: () => <div className="h-56 w-56 animate-pulse rounded-full bg-slate-100" role="status" aria-label="正在加载雷达图" />,
});
import { comparableApplicationGroup, comparableRadarAxes, comparisonCandidateIds } from "@/lib/application-comparison";
import { createApplicationBoardSession, initialApplicationBoardState, type ApplicationReplyResult } from "@/lib/application-board-session";
import { createRefreshGate } from "@/lib/refresh-gate";
import { boardAccess, recruitmentAccessPage, watchRecruitmentAccess } from "@/lib/recruitment-api";
import { trackReadRetryFocus } from "@/lib/read-retry-focus";
import { applicationBoardHistoryState, readApplicationBoardHistory, type ApplicationBoardFilters } from "@/lib/application-board-history";
import ApplicationVerification from "./ApplicationVerification";
import VerificationPrintSheet, { verificationSnapshot } from "./VerificationPrintSheet";
import { activeVerificationReplyReferences, appendVerificationReplyQuestion, type VerificationReplyQuestion } from "@/lib/verification-reply-draft";

import { REVIEW_STATUS as RADAR_STATUS, radarRequirementLabels } from "@/lib/skill-radar";
import { APPLICATION_STATUS_LABELS as STATUS, EVIDENCE_FILTERS } from "@/lib/verdict-display.js";

type PairReportReturn = PairReadingMode & {
  pairKey: string;
  requirementId: string;
  triggerId: string;
  scrollY: number;
};

type SingleReportReturn = { id: string; requirementId: string; trigger: "source" | "candidate" | "action" | "requirement" };

function frozenRequirement(application: ApplicationView, requirementId: string) {
  return frozenReport(application)?.items.find(item => item.requirementId === requirementId);
}

function evidenceTrigger(workspace: HTMLElement | null, drawer: EvidenceDrawer | null) {
  if (!drawer) return;
  return Array.from(workspace?.querySelectorAll<HTMLButtonElement>("[data-evidence-bucket]") ?? [])
    .find(button => button.dataset.evidenceRow === drawer.key && button.dataset.evidenceBucket === drawer.bucket);
}

function hasUnconfirmedBasis(app: ApplicationView) {
  return app.fixedRequirementBasisComplete!==true||!app.comparisonBasis;
}

function pairComparisonHint(comparison: ApplicationView[], pairNeedsSelection: boolean, pair: ApplicationView[]) {
  return comparison.length === 0 ? "勾选两位候选人后开始对照。"
    : comparison.length === 1 ? "再选择一位候选人。"
    : pairNeedsSelection ? ""
    : pair.some(candidate=>candidate.fixedRequirementBasisComplete!==true)
      ? "报告缺少投递时的岗位要求，无法对照。"
    : pair.some(hasUnconfirmedBasis)
      ? "两份报告的比较依据尚未确认，请逐份核对。"
      : "两份报告的比较依据不同，请换一位候选人。";
}

function pairReturnFocusTarget(workspace: HTMLElement | null, valid: boolean, triggerId: string) {
  const trigger = valid
    ? Array.from(workspace?.querySelectorAll?.<HTMLButtonElement>("[data-pair-report]") ?? [])
      .find(button => button.dataset.pairReport === triggerId && button.getClientRects().length)
    : null;
  // A report opened in wide mode can return after its source column has collapsed.
  const activeSourceTab = valid
    ? workspace?.querySelector?.<HTMLButtonElement>('.pair-source-tabs button[aria-pressed="true"]')
    : null;
  return trigger ?? activeSourceTab;
}

function singleReportTrigger(workspace: HTMLElement | null, entry: SingleReportReturn) {
  return entry.trigger === "source"
    ? workspace?.querySelector<HTMLButtonElement>("[data-single-report]")
    : entry.trigger === "action"
    ? workspace?.querySelector<HTMLButtonElement>("[data-overview-action]")
    : entry.trigger === "requirement"
    ? Array.from(workspace?.querySelectorAll<HTMLButtonElement>("[data-overview-requirement]") ?? [])
      .find(button => button.dataset.overviewRequirement === entry.requirementId)
    : Array.from(workspace?.querySelectorAll<HTMLButtonElement>("[data-overview-report]") ?? [])
      .find(button => button.dataset.overviewReport === entry.id);
}

function renderBoardFilterControls({ query, busy, status, focus, focusLabel, verdict, dimensions, onQueryChange, onReset, onStatusChange, onRequirementChange, onVerdictChange }: {
  query: string; busy: boolean; status: string; focus: string; focusLabel: string; verdict: string; dimensions: RequirementOption[];
  onQueryChange: (value: string) => void; onReset: () => void; onStatusChange: (value: string) => void;
  onRequirementChange: (id: string, label: string) => void; onVerdictChange: (value: string) => void;
}) {
  return <>
      <div className="overview-search flex flex-wrap items-end gap-2"><label className="min-w-0 flex-1 basis-full text-sm">查找候选人<input type="search" className="field mt-1" placeholder="姓名或报告内容" maxLength={200} value={query} onChange={e=>onQueryChange(e.target.value)}/></label><button type="submit" className="btn" disabled={busy}>搜索</button><button className="btn-ghost" type="button" disabled={busy} onClick={onReset}>重置</button></div>
      <fieldset aria-label="投递状态" className="board-filter-options min-w-0 border-t border-slate-200 pt-3">{[["","全部状态"],["submitted","已投递"],["viewed","企业已查看"],["downloaded","简历下载已交付"],["replied","企业已回复"]].map(([value,label])=><button key={value} type="button" className="selection-toggle" aria-pressed={status===value} disabled={busy} onClick={()=>onStatusChange(value)}>{label}</button>)}</fieldset>
      <details className="border-t border-slate-100 pt-1"><summary className="disclosure">要求与证据筛选</summary><div className="grid min-w-0 gap-3 py-2"><RequirementFocusSelect dimensions={dimensions} value={focus} selectedLabel={focusLabel} onChange={onRequirementChange}/><fieldset className="min-w-0"><legend className="mb-2 text-sm">证据状态</legend><div className="flex flex-wrap gap-2">{[["","全部"], ...EVIDENCE_FILTERS].map(([value,label])=><button key={value} type="button" className="selection-toggle" aria-pressed={verdict===value} disabled={busy} onClick={()=>onVerdictChange(value)}>{label}</button>)}</div></fieldset></div></details>
  </>;
}

function renderBoardShortlist({ comparison, busy, mode, compact, pairComparable, pairIds, pairNeedsSelection, onChooseMore, onClear, onRemove, onChoosePair }: {
  comparison: ApplicationView[]; busy: boolean; mode: "matrix"|"radar"|"compare"; compact: boolean;
  pairComparable: boolean; pairIds: string[]; pairNeedsSelection: boolean;
  onChooseMore: () => void; onClear: () => void; onRemove: (id: string) => void; onChoosePair: (index: number, id: string) => void;
}) {
  return <section className="enterprise-shortlist" aria-label="跨页对照名单" data-compact={compact ? "true" : undefined}>
      <div className="enterprise-shortlist-head">
        <h2>对照名单 · {comparison.length}/4 位</h2>
        <div className="enterprise-shortlist-actions">
          {mode==="compare"&&comparison.length<4&&<button type="button" disabled={busy} className="btn-secondary" onClick={onChooseMore}>加入候选人</button>}
          <button type="button" disabled={busy} className="btn-ghost" onClick={onClear}>清空对照</button>
        </div>
      </div>
      <ul className="enterprise-shortlist-members">{comparison.map(candidate=>{
        const index = pairComparable ? pairIds.indexOf(candidate.id) : -1;
        const side = index < 0 ? undefined : index === 0 ? "A" : "B";
        return <li key={candidate.id}>
          {side&&<span className="pair-candidate-letter" data-side={side}>{side}</span>}
          <span className="break-words"><IdentityName name={candidate.candidateName} identityId={candidate.candidateId}/></span>
          <button type="button" disabled={busy} className="btn-ghost enterprise-shortlist-remove" aria-label={`移出对照：${identityLabel(candidate.candidateName,candidate.candidateId)}`} onClick={()=>onRemove(candidate.id)}>移除</button>
        </li>;
      })}</ul>
      {comparison.length===4&&<p className="text-sm text-slate-600">已达4位上限，请先移除一位再加入。</p>}
      {(comparison.length>2||(comparison.length===2&&pairNeedsSelection))&&<div className="flex flex-wrap gap-3">{[0,1].map(index=><label key={index} className="min-w-0 text-sm">候选人 {index===0?"A":"B"}<select className="field mt-1" value={pairIds[index]??""} onChange={event=>onChoosePair(index,event.target.value)}>
        {!pairIds[index]&&<option value="" disabled>—</option>}
        {comparison.map(c=><option key={c.id} value={c.id} disabled={pairIds[1-index]===c.id}>{identityLabel(c.candidateName,c.candidateId)}</option>)}
      </select></label>)}</div>}
    </section>;
}

function renderAnchorFilterNotice({ busy, onClearFilters, onOpenTarget, onDismiss }: {
  busy: boolean; onClearFilters: () => void; onOpenTarget: () => void; onDismiss: () => void;
}) {
  return <div role="status" className="panel space-y-2 text-amber-800"><p>通知指向的投递在当前筛选结果之外，未自动滚动。可以清除筛选后定位，或直接打开该投递报告。</p><div className="flex flex-wrap gap-x-4 gap-y-1"><button type="button" className="btn-secondary" onClick={onClearFilters}>清除筛选并定位</button><button type="button" className="btn-secondary" disabled={busy} onClick={onOpenTarget}>直接打开该投递报告</button><button type="button" className="btn-quiet" onClick={onDismiss}>关闭</button></div></div>;
}

function renderCandidateFilterRail({ busy, onSubmit, filterControls, headingRef, matrixItems, excludedBasisItems, selectedId, compareIds, choices, onOpenCandidate, onOpenExcluded, onToggleCompare }: {
  busy: boolean; onSubmit: () => void; filterControls: ReactNode; headingRef: (heading: HTMLHeadingElement | null) => void;
  matrixItems: ApplicationView[]; excludedBasisItems: ApplicationView[]; selectedId?: string; compareIds: string[]; choices: ReadonlySet<string>;
  onOpenCandidate: (id: string) => void; onOpenExcluded: (app: ApplicationView) => void; onToggleCompare: (id: string) => void;
}) {
  return <form className="enterprise-candidate-filters board-filter-rail flex flex-col gap-4" aria-label="筛选投递" onSubmit={event=>{event.preventDefault();onSubmit();}}>
      <h2 className="font-semibold">筛选投递</h2>
      {filterControls}
      <section className="enterprise-candidate-groups" aria-label="候选人分组与选择">
        <h3 ref={headingRef} tabIndex={-1} className="scroll-mt-24">候选人选择</h3>
        <ul>{matrixItems.map(i=><li key={i.id} data-candidate-id={i.id}><button type="button" className="candidate-select" aria-pressed={selectedId===i.id} disabled={busy} onClick={()=>onOpenCandidate(i.id)}><span className="candidate-roster-name"><IdentityName name={i.candidateName} identityId={i.candidateId}/></span></button><div className="candidate-roster-meta"><span className="candidate-roster-status">{STATUS[i.status]??i.status}</span>{choices.has(i.id)&&<label><input type="checkbox" aria-label={`加入对照：${identityLabel(i.candidateName,i.candidateId)}`} checked={compareIds.includes(i.id)} disabled={busy||(!compareIds.includes(i.id)&&compareIds.length>=4)} onChange={()=>onToggleCompare(i.id)}/>加入对照</label>}</div></li>)}{excludedBasisItems.map(app=><li key={app.id} className="is-isolated"><button type="button" className="candidate-select" disabled={busy} aria-label={`${identityLabel(app.candidateName,app.candidateId)} · 打开这份固定报告`} onClick={()=>onOpenExcluded(app)}><IdentityName name={app.candidateName} identityId={app.candidateId}/></button><small>{hasUnconfirmedBasis(app)?"依据未确认":"不同依据"} · 逐份核对</small></li>)}</ul>
      </section>
    </form>;
}

function renderUncomparableApplications({ applications, mode, busy, onOpen }: {
  applications: ApplicationView[]; mode: "matrix"|"radar"|"compare"; busy: boolean; onOpen: (id: string) => void;
}) {
  return <section className="enterprise-uncomparable-list space-y-3"><div className="review-section-heading"><div><h2 className="section-title">其他报告 · 逐份核对</h2></div></div><ul className="divide-y divide-brand-line border-y border-brand-line">{applications.map(app=><li key={app.id} className="space-y-2 py-4"><div className="flex flex-wrap items-baseline justify-between gap-2"><span className="font-semibold"><IdentityName name={app.candidateName} identityId={app.candidateId}/></span><span className="text-sm text-slate-600">{STATUS[app.status] ?? app.status}</span></div>
      {mode==="compare"&&<p className="enterprise-basis-status">{hasUnconfirmedBasis(app)?"依据未确认":"不同依据"}</p>}
      <p className="text-sm leading-6 text-slate-700">投递于 <time dateTime={app.createdAt}>{new Date(app.createdAt).toLocaleString("zh-CN")}</time> · {app.dimensions.length} 项岗位要求</p><p className="break-words text-sm leading-6 text-slate-600">固定材料：{app.report?.materials?.map(material=>`${displayMaterialTitle(material.title, material.id)} v${material.versionNumber}`).join(" · ") || "未记录材料版本"}</p><button type="button" className="btn-secondary" disabled={busy} onClick={()=>onOpen(app.id)}>打开这份固定报告</button></li>)}</ul></section>;
}

function JobProgress({ ownerId, jobId, page, filtered }: {
  ownerId: string; jobId: string; page: { total: number }; filtered: boolean;
}) {
  const [teamTotal, setTeamTotal] = useState<number | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    // Only request the total for this job, never a second roster with applicant details.
    void recruitmentAccessPage(ownerId, { jobId, page: 1, pageSize: 1 }, controller.signal).then(
      result => { if (!controller.signal.aborted) setTeamTotal(result.total); },
      () => { if (!controller.signal.aborted) setTeamTotal(null); },
    );
    return () => controller.abort();
  }, [ownerId, jobId, page]);

  return <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">
    <a className="action-link" href={`/recruitment?jobId=${encodeURIComponent(jobId)}#preview`}>
      {teamTotal === null ? "查看团队进度" : `团队投递 ${teamTotal} 份`}
    </a>
    <span>{filtered ? "筛选后的授权材料" : "我可查看的材料"} {page.total} 份</span>
  </span>;
}

function renderBoardHeading({ activeView, filterActive, listPage, ownerId, jobTitle, items, jobId, error, replyNeedsRead, readRetrying, retryFromToolbar, busy, onRetry }: {
  activeView: "list"|"report"; ownerId: string;
  filterActive: boolean; listPage?: { total: number } | null; jobTitle: string;
  items: ApplicationView[]; jobId: string; error: string; replyNeedsRead: boolean; readRetrying: boolean;
  retryFromToolbar: boolean; busy: boolean; onRetry: (source: HTMLButtonElement) => void;
}) {
  return <div className="enterprise-head-primary"><div className="review-section-heading"><div><p className="workspace-meta">{activeView === "list" && listPage && !error
      ? <JobProgress ownerId={ownerId} jobId={jobId} page={listPage} filtered={filterActive} />
      : "授权材料"}</p><h1 className="page-title">{displayJobTitle(jobTitle || items[0]?.jobTitle || "岗位候选人", jobId)}</h1></div>
    </div>
    {((!error&&!replyNeedsRead&&!readRetrying)||(readRetrying&&retryFromToolbar))&&<ReadRetryButton busy={busy} quiet label="刷新授权投递" onRetry={onRetry}/>}</div>;
}

function renderBoardViewSwitch({ viewTrack, overviewButton, activeView, mode, busy, canRadar, showComparison, onOverview, onRadar, onCompare, showReturn, onReturnFromReport, pairComparable, pairHint, shortlist, viewHint }: {
  viewTrack: { current: HTMLElement | null }; overviewButton: { current: HTMLButtonElement | null };
  activeView: "list"|"report"; mode: "matrix"|"radar"|"compare"; busy: boolean; canRadar: boolean; showComparison: boolean;
  onOverview: () => void; onRadar: () => void; onCompare: () => void;
  showReturn: boolean; onReturnFromReport: () => void; pairComparable: boolean; pairHint: string;
  shortlist: ReactNode; viewHint: string;
}) {
  return <>
    <div className="enterprise-head-tools">
    <div className="enterprise-review-switcher">
      <nav ref={viewTrack} className="enterprise-review-views" aria-label="候选人核对视图">
        <span className="enterprise-view-indicator" aria-hidden="true" />
        <button ref={overviewButton} type="button" aria-pressed={activeView==="list"&&mode==="matrix"} onClick={onOverview}>候选人总览</button>
        <button type="button" aria-pressed={activeView==="list"&&mode==="radar"} disabled={busy||!canRadar} onClick={onRadar}>单人核对</button>
        {showComparison&&<button type="button" aria-pressed={activeView==="list"&&mode==="compare"} disabled={!pairComparable} title={!pairComparable&&pairHint?pairHint:undefined} onClick={onCompare}>双人对照</button>}
      </nav>
      {showReturn&&<button type="button" className="btn-ghost" onClick={onReturnFromReport}>返回核对视图</button>}
    </div>
    {mode!=="matrix"&&shortlist}
    </div>
    {activeView==="list"&&viewHint&&<p role="status" className="enterprise-view-hint">{viewHint}</p>}
  </>;
}

function renderReplyComposer({ selected, replyDraftNotice, busy, handoffBusy, replyKind, replyText, confirmReply, replyReferences, onKindChange, onTextChange, onConfirmChange, onRemoveReference, onSend }: {
  selected: ApplicationView; replyDraftNotice: string; busy: boolean; handoffBusy: boolean;
  replyKind: string; replyText: string; confirmReply: boolean;
  replyReferences: ReturnType<typeof activeVerificationReplyReferences>;
  onKindChange: (value: string) => void; onTextChange: (text: string) => void;
  onConfirmChange: (checked: boolean) => void; onRemoveReference: (requirementId: string) => void; onSend: () => void;
}) {
  const team = selected.consentVersion === "application-team-v3";
  return <div className="space-y-3 pt-4">
        <p className="rounded-lg bg-slate-50 p-3 text-sm">收件人：<strong><IdentityName name={selected.candidateName} identityId={selected.candidateId}/></strong></p>
        <p className="text-xs text-slate-500">{team ? "可在这里沟通一次。正式结果与留言由 HR 统一发送。" : "这是发给求职者的消息。企业只能回复一次，请先与 HR 核对。"}</p>
        {replyDraftNotice&&<p role="status" className="text-sm text-slate-700">{replyDraftNotice}</p>}
        {!team && <label className="block text-sm">回应类型<select className="field mt-1" disabled={busy} value={replyKind} onChange={e=>onKindChange(e.target.value)}><option value="continue">继续沟通</option><option value="declined">暂不推进</option></select></label>}
        <label className="block text-sm">回复正文<textarea className="field mt-1" maxLength={2000} disabled={busy} value={replyText} onChange={e=>onTextChange(e.target.value)}/></label>
        {replyReferences.length>0&&<div className="rounded-lg bg-slate-50 p-3 text-xs leading-6"><p>将随回复保存的原报告定位（企业人工确认后才发送）：</p><ul className="mt-1 space-y-1">{replyReferences.map(reference=><li key={reference.requirementId} className="flex flex-wrap items-center gap-2"><span>{`第${selected.report!.items.findIndex(item=>item.requirementId===reference.requirementId)+1}项：`}{selected.report!.items.find(item=>item.requirementId===reference.requirementId)?.requirementTitle || "岗位要求"} · {reference.citationIds.length ? reference.citationIds.join("、") : "暂无支持引用"}</span><button type="button" className="btn-quiet btn-compact shrink-0" onClick={()=>onRemoveReference(reference.requirementId)}>移除定位</button></li>)}</ul><p className="text-slate-500">删除正文中的要求名称或引用编号后，对应定位会自动移除。</p></div>}
        <label className="flex gap-2 text-sm"><input type="checkbox" checked={confirmReply} disabled={busy} onChange={e=>onConfirmChange(e.target.checked)}/>我已核对正文，确认发送给该候选人</label>
        <button type="button" className="btn" disabled={busy||handoffBusy||!confirmReply||!replyText.trim()} onClick={() => {
          if (busy || handoffBusy || !confirmReply || !replyText.trim() || (team && replyKind !== "continue")) return;
          const recipient = identityLabel(selected.candidateName, selected.candidateId);
          const title = displayJobTitle(selected.jobTitle, selected.jobId);
          const kind = replyKind === "declined" ? "暂不推进" : "继续沟通";
          if (window.confirm(`确认向【${recipient}】发送站内回复？\n${title} · ${kind}\n发出后无法修改。\n\n${replyText.trim()}`)) return onSend();
        }}>确认发送站内回复</button>
      </div>;
}

export function ApplicationEmptyState({ filtered, onClear }: { filtered: boolean; onClear(): void }) {
  return <section className="panel space-y-3" data-application-empty="">
    <h2 className="section-title">{filtered ? "没有符合筛选的投递" : "暂无投递"}</h2>
    <p className="text-sm text-slate-600">{filtered ? "清除筛选后，可查看本岗位的全部授权投递。" : "候选人确认授权后，投递会显示在这里。"}</p>
    {!filtered && <Link className="btn" href="/jobs/mine">查看我的岗位</Link>}
    <div className="flex flex-wrap gap-2">{filtered ? <button type="button" className="btn" onClick={onClear}>清除筛选</button> : <Link className="btn-secondary" href="/demo/heatmap">查看完整报告示例</Link>}</div>
  </section>;
}

function useVerificationPrint({ jobId, mountedRef, selected, session, onRevoke }: {
  jobId: string; mountedRef: { current: boolean }; selected: ApplicationView | null;
  session: ReturnType<typeof createApplicationBoardSession>; onRevoke: () => void;
}) {
  const [printError, setPrintError] = useState("");
  const [printBusy, setPrintBusy] = useState(false);
  const [printApplication, setPrintApplication] = useState<ApplicationView | null>(null);
  const printFeedback = useRef<HTMLParagraphElement>(null);
  const printing = useRef(false);
  useEffect(() => {
    const clear = () => setPrintApplication(null);
    window.addEventListener("afterprint", clear);
    return () => window.removeEventListener("afterprint", clear);
  }, []);
  async function printVerification(source: HTMLButtonElement) {
    if (!selected || printing.current) return;
    printing.current = true;
    setPrintBusy(true);
    setPrintError("");
    setPrintApplication(null);
    const { id, reportId } = selected;
    const stillTargetsSelection = () => mountedRef.current && session.targetsSelection(id);

    function revokePrintAccess() {
      flushSync(() => {
        setPrintApplication(null);
        setPrintError("该候选人已撤回投递授权，无法导出核验摘要");
        onRevoke();
      });
      printFeedback.current?.focus();
      void session.refresh();
    }

    try {
      const authorization = await api.applicationDetail(id);
      if (!stillTargetsSelection()) return;
      if (authorization.status === "withdrawn") {
        revokePrintAccess();
        return;
      }
      if (authorization.id !== id || authorization.jobId !== jobId || authorization.reportId !== reportId) {
        throw new Error("固定报告已变更，请重新打开报告后再打印核验摘要。");
      }

      const fresh = await api.openApplication(id);
      if (!stillTargetsSelection()) return;
      if (fresh.status === "withdrawn") {
        revokePrintAccess();
        return;
      }
      if (fresh.id !== id || fresh.jobId !== jobId || fresh.reportId !== reportId || fresh.candidateId !== selected.candidateId || !verificationSnapshot(fresh)) {
        throw new Error("固定报告不可用，无法打印核验摘要。");
      }
      if (!source.isConnected) return;
      flushSync(() => setPrintApplication(fresh));
      if (stillTargetsSelection() && source.isConnected) window.print();
      else if (mountedRef.current) setPrintApplication(null);
    } catch (failure) {
      if (!stillTargetsSelection()) return;
      if (failure instanceof ApiError && [403, 404, 410].includes(failure.status)) {
        revokePrintAccess();
      } else if (source.isConnected) {
        setPrintApplication(null);
        setPrintError(errorMessage(failure));
      }
    } finally {
      printing.current = false;
      if (mountedRef.current) setPrintBusy(false);
    }
  }
  const clearPrintApplication = useCallback(() => setPrintApplication(null), []);
  return { printError, printBusy, printApplication, printFeedback, printing, printVerification, clearPrintApplication };
}

function useBoardReply(session: ReturnType<typeof createApplicationBoardSession>) {
  const [readComplete,setReadComplete]=useState(false);
  const [replyKind,setReplyKind]=useState("continue"),[replyText,setReplyText]=useState(""),[confirmReply,setConfirmReply]=useState(false);
  // 未确认草稿状态：仅写入结果未知时置位，与后续读取失败区分；与正文是否为空无关，
  // 删空后仍可编辑重输。清理代际 replyDraftGeneration 由各清理路径递增：发送前捕获本次代际，
  // await 返回后仅当代际一致才更新草稿状态，迟到的旧回调不得把清理后产生的新草稿标为未确认。
  const [unconfirmedReply,setUnconfirmedReply]=useState(false);
  const [replyResult,setReplyResult]=useState<ApplicationReplyResult|null>(null);
  const replyDraftGeneration=useRef(0);
  const replyAttempted=useRef(false);
  const [replyDraftNotice,setReplyDraftNotice]=useState("");
  const [replyQuestions,setReplyQuestions]=useState<VerificationReplyQuestion[]>([]);
  const replyReferences=activeVerificationReplyReferences(replyText,replyQuestions);
  const resetReply=useCallback(()=>{
    replyDraftGeneration.current+=1;
    replyAttempted.current=false;
    setReplyKind("continue");
    setReplyText("");
    setReplyQuestions([]);
    setConfirmReply(false);
    setReplyDraftNotice("");
    setUnconfirmedReply(false);
    setReplyResult(null);
    setReadComplete(false);
  },[]);
  async function sendReply(){
    replyAttempted.current=true;
    const generation=replyDraftGeneration.current;
    const result=await session.reply(replyKind,replyText,replyReferences);
    const outcome=replySendOutcome(result,replyDraftGeneration.current===generation);
    if(outcome==="ignore")return;
    if(outcome==="reset"){
      resetReply();
      // Clearing submitted text must not turn its receipt into draft state.
      replyAttempted.current=true;
    }else{
      setConfirmReply(false);
      setUnconfirmedReply(outcome==="mark-unconfirmed");
    }
    setReplyResult(result);
  }
  function useVerificationQuestion(question: VerificationReplyQuestion){
    const result=appendVerificationReplyQuestion(replyText,question);
    if(result.status==="too_long"){setReplyDraftNotice("回复已接近 2000 字上限，请缩短正文后重试。");return;}
    if(result.status==="duplicate"){setReplyDraftNotice("这条核验问题已在回复草稿中。");return;}
    setReplyText(result.text);
    setReplyQuestions(previous=>[...previous,question]);
    setConfirmReply(false);
    setReplyDraftNotice("已加入可编辑草稿。请对照固定报告核对问题与引用，再确认发送。");
  }
  function changeReplyKind(value:string){setReplyKind(value);setConfirmReply(false);}
  function changeReplyText(text:string){applyReplyDraftEdit(text,setReplyText,setConfirmReply);}
  function removeReplyReference(requirementId:string){setReplyQuestions(previous=>previous.filter(question=>question.requirementId!==requirementId));setConfirmReply(false);}
  const cancelReplyConfirmation = useCallback(() => setConfirmReply(false), []);
  return { replyKind, replyText, confirmReply, setConfirmReply, cancelReplyConfirmation, setReplyResult, unconfirmedReply, setUnconfirmedReply,
    readComplete, setReadComplete, replyResult, replyDraftGeneration, replyAttempted, replyDraftNotice, replyReferences, resetReply, sendReply,
    useVerificationQuestion, changeReplyKind, changeReplyText, removeReplyReference };
}

function boardListLoader({ jobId, filters, page, listRevision, mountedRef, workspace, setStatistics, setAnchorNotice }: {
  jobId: string; filters: { current: ApplicationBoardFilters }; page: { current: number };
  listRevision: { current: number }; mountedRef: { current: boolean }; workspace: { current: HTMLDivElement | null };
  setStatistics: (value: ApplicationEvidenceCounts | null | undefined) => void; setAnchorNotice: (notice: string) => void;
}) {
  return async () => {
    const url=window.location.href;
    const id=window.location.pathname===`/jobs/${jobId}/applications`?applicationAnchorId():null;
    const requestedFilters=filters.current;
    // Start both reads together. Only the accepted list may publish its counts.
    const counts=api.jobApplicationEvidenceCounts(jobId,requestedFilters).catch(()=>null);
    const result=await api.jobApplications(jobId,page.current,20,requestedFilters);
    let unavailable=false;
    const items=await includeApplicationTarget(result.items,api.applicationDetail,id,jobId,()=>{unavailable=true;});
    const onAccepted=()=>{
      const revision=listRevision.current;
      void counts.then(value=>{
        if(mountedRef.current&&revision===listRevision.current)setStatistics(value);
      });
      if(!unavailable||!id)return;
      // A detached board must not rewrite history for the next owner or route.
      if(!workspace.current||document.visibilityState!=="visible"||window.location.href!==url)return;
      clearApplicationAnchor(id);
      setAnchorNotice("通知对应的投递已不可访问；下方仍显示当前岗位的其他已授权投递。");
    };
    return {...result,items,pageItemCount:result.items.length,onAccepted};
  };
}

export default function ApplicationBoard({jobId}:{jobId:string}){
  const {user}=useAuth();
  return <AccessGate roles={["enterprise"]}><BoardEntry key={`${user?.id}:${jobId}`} jobId={jobId} ownerId={user?.id??""}/></AccessGate>;
}
function BoardEntry({jobId,ownerId}:{jobId:string;ownerId:string}) {
  const [memberships, setMemberships] = useState<Enterprise[]>();
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [unverified, setUnverified] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    const readTarget = () => {
      const query = new URLSearchParams(location.search).get("applicationId");
      const anchor = applicationAnchorId();
      const target = query ? applicationAnchorId(`#application-${query}`) : anchor;
      setReviewId(anchor && anchor !== target ? null : target);
    };
    readTarget();
    window.addEventListener("hashchange", readTarget);
    window.addEventListener("popstate", readTarget);
    void api.listEnterprises().then(rows => {
      if (active) setMemberships(rows);
    }, reason => { if (active) setError(errorMessage(reason)); });
    return () => {
      active = false;
      window.removeEventListener("hashchange", readTarget);
      window.removeEventListener("popstate", readTarget);
    };
  }, []);
  if (error) return <p role="alert">{error} <Link href="/">返回工作台</Link></p>;
  if (!memberships) return <p role="status">正在确认工作身份…</p>;
  const access = enterpriseAccess(memberships);
  if (access === "reviewer") {
    if (!reviewId) return <ReviewQueue userId={ownerId} workspace={memberships[0]} jobId={jobId} />;
    if (unverified === reviewId) return <section className="space-y-4">
      <p role="alert">授权已变化或暂时无法确认，已隐藏名单和材料。</p>
      <div className="flex items-center gap-4">
        <button type="button" className="btn-secondary" onClick={() => setUnverified("")}>重新核对权限</button>
        <Link className="action-link" href="/">返回候选人核验</Link>
      </div>
    </section>;
    return <ReviewerWorkspace jobId={jobId} selected={reviewId} onSelect={id => {
      setReviewId(id);
      window.scrollTo({ top: 0, behavior: "instant" });
    }}>
      <Workspace key={reviewId} jobId={jobId} ownerId={ownerId} reviewId={reviewId} onUnverified={setUnverified}/>
    </ReviewerWorkspace>;
  }
  if (access !== "hr") return <p role="status">当前身份不能查看投递。<Link href="/">返回工作台</Link></p>;
  return <Workspace jobId={jobId} ownerId={ownerId}/>;
}
function Workspace({jobId,ownerId,reviewId,onUnverified}:{jobId:string;ownerId:string;reviewId?:string;onUnverified?:(id:string)=>void}){
  const workspace=useRef<HTMLDivElement>(null);
  const viewTrack = useRef<HTMLElement>(null);
  const [view,setView]=useState<"list"|"report">("list");
  const [queueEntry, setQueueEntry] = useState("");
  const [jobTitle,setJobTitle]=useState("");
  useEffect(()=>{let active=true;api.getJob(jobId).then(job=>{if(active)setJobTitle(job.title);}).catch(()=>{if(active)setJobTitle("");});return()=>{active=false;};},[jobId]);
  const [heldHeight,setHeldHeight]=useState<number|undefined>(undefined);
  const page=useRef(1);
  const filters=useRef<ApplicationBoardFilters>({q:"",status:"",requirementId:"",verdict:""});
  const comparisonBookmark=useRef<string[]>([]);
  const manualPairBookmark=useRef<string[] | undefined>(undefined);
  const [manualPair,setManualPair]=useState<string[] | undefined>(undefined);
  const updateManualPair=useCallback((ids:string[] | undefined)=>{
    manualPairBookmark.current=ids;
    setManualPair(ids);
  },[]);
  const navigationReady=useRef(false);
  const rememberNavigation=useCallback(()=>{
    if(!workspace.current||!navigationReady.current||window.location.pathname!==`/jobs/${jobId}/applications`)return;
    window.history.replaceState(applicationBoardHistoryState(window.history.state,ownerId,jobId,
      {page:page.current,filters:filters.current,comparisonIds:comparisonBookmark.current,pairIds:manualPairBookmark.current}),"",window.location.href);
  },[ownerId,jobId]);
  const [state,setState]=useState(initialApplicationBoardState);
  const [ratingEdit, setRatingEdit] = useState<RatingEdit | null>(null);
  const [anchorNotice,setAnchorNotice]=useState("");
  const [handoffWarning, setHandoffWarning] = useState("");
  const [handoffBusy, setHandoffBusy] = useState(false);
  const writingHandoff = useRef(false);
  const mountedRef = useRef(false);
  const reviewStore = useRef<ReviewInterviewStore>({
    key: "", dialogOpen: false, dialogDraft: null, dialogError: "",
    scoreDrafts: {}, scoreTouched: {}, notice: "", error: "",
  });
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const {items,selected,error,notice,loading:busy}=state;
  const [statistics,setStatistics]=useState<ApplicationEvidenceCounts | null>();
  const evidenceCounts=statistics ?? undefined;
  const listRevision=useRef(0);
  const session=useMemo(()=>createApplicationBoardSession({
    list:reviewId ? async () => {
      const item = await api.applicationDetail(reviewId);
      if (item.id !== reviewId || item.jobId !== jobId || !item.canTransfer || item.status === "withdrawn") {
        throw new Error("当前投递已不可核对，请返回候选人核验。");
      }
      return [item];
    } : boardListLoader({jobId,filters,page,listRevision,mountedRef,workspace,setStatistics,setAnchorNotice}),
    open:api.openApplication,
    detail:async id=>{const item=await api.applicationDetail(id);if(item.jobId!==jobId)throw new Error("投递不属于当前岗位");return item;},
    download:api.downloadApplicationResume, reply:api.replyApplication, errorMessage,
  },value=>{
    listRevision.current++;
    if (value.loading || value.paused) setHandoffWarning("");
    setStatistics(undefined);
    if(value.pagination)page.current=value.pagination.page;
    if(!value.loading&&!value.paused){
      const authorizedIds=(value.comparison??[]).map(item=>item.id);
      comparisonBookmark.current=authorizedIds;
      const manualIds=manualPairBookmark.current;
      if(manualIds?.some(id=>id&&!authorizedIds.includes(id))){
        updateManualPair(manualIds.map(id=>authorizedIds.includes(id)?id:""));
      }
      rememberNavigation();
    }
    setState(value);
  }),[jobId,reviewId,rememberNavigation,updateManualPair]);
  // B-15：只对新出现的显式锚点导航（进入页面或 hashchange）滚动一次；目标被筛选条件排除时给出可执行提示，不静默失败。
  // 提示存为 string（""=无提示）：filtered-out 期间每次渲染都会重放同一 outcome，依赖 Object.is 去重，避免对象身份引发循环渲染。
  const [anchorFilterTarget,setAnchorFilterTarget]=useState("");
  const anchor=useMemo(()=>createApplicationAnchorRevealer({parseAnchorId:applicationAnchorId}),[]);
  const applyAnchor=useCallback((itemIds:string[],visibleIds:string[])=>{
    const outcome=anchor.attempt(itemIds,visibleIds);
    setAnchorFilterTarget(outcome==="filtered-out"?applicationAnchorId()??"":"");
    return outcome;
  },[anchor]);
  const [query,setQuery]=useState(""),[focus,setFocus]=useState("");
  const [focusLabel,setFocusLabel]=useState("");
  const [status,setStatus]=useState("");
  const [compareIds,setCompareIds]=useState<string[]>([]);
  const pairBookmark=useRef<{key:string;ids:string[]}>({key:"",ids:[]});
  const [pairReading,setPairReading]=useState<{key:string;reading:PairReadingMode}|null>(null);
  const pairReportEntry = useRef<PairReportReturn | null>(null);
  const [returningPair, setReturningPair] = useState<PairReportReturn | null>(null);
  const singleReportEntry = useRef<SingleReportReturn | null>(null);
  const [returningSingle, setReturningSingle] = useState<SingleReportReturn | null>(null);
  const [screening, setScreening] = useState<ScreeningSelection>();
  const [evidenceDrawer, setEvidenceDrawer] = useState<EvidenceDrawer | null>(null);
  const evidenceClose = useRef<HTMLButtonElement>(null);
  const focusEvidence = useRef(false);
  const restoreEvidenceChoice = useRef("");
  const lastEvidenceChoice = useRef("");
  const returnToEvidence = useRef(false);
  const returnToBucket = useRef<EvidenceDrawer | null>(null);
  const anchoredEvidence = useRef("");
  const comparison = useMemo(() => state.comparison ?? [], [state.comparison]);
  const compareIdsRef = useRef(compareIds);
  useEffect(()=>{if(busy||state.paused)return;const ids=(state.comparison??[]).map(c=>c.id);compareIdsRef.current=ids;setCompareIds(previous=>previous.join()===ids.join()?previous:ids);},[state.comparison,state.paused,busy]);
  comparisonBookmark.current=compareIds;
  const [radarSelectionId,setRadarSelectionId]=useState("");
  const [workbenchMode,setWorkbenchMode]=useState<"matrix"|"radar"|"compare">("matrix");
  const [verdict,setVerdict]=useState("");
  const readFeedback=useRef<HTMLElement>(null);
  const retryLock=useRef(false),retryFromToolbar=useRef(false);
  const retryScope=useRef<"list"|"detail"|undefined>(undefined);
  const [readRetrying,setReadRetrying]=useState(false);
  const { replyKind, replyText, confirmReply, setConfirmReply, cancelReplyConfirmation, setReplyResult, unconfirmedReply, setUnconfirmedReply,
    readComplete, setReadComplete, replyResult, replyDraftGeneration, replyAttempted, replyDraftNotice, replyReferences, resetReply, sendReply,
    useVerificationQuestion, changeReplyKind, changeReplyText, removeReplyReference } = useBoardReply(session);
  const { printError, printBusy, printApplication, printFeedback, printing, printVerification, clearPrintApplication } = useVerificationPrint({
    jobId, mountedRef, selected, session,
    onRevoke: () => { if (reviewId) onUnverified?.(reviewId); setRatingEdit(null); setView("list"); setEvidenceDrawer(null); resetReply(); session.clear(); },
  });
  const verificationUnavailable=useCallback(()=>{resetReply();void session.refresh();},[resetReply,session]);
  useEffect(() => {
    if (busy || state.paused || handoffBusy || printBusy) return;
    const individual = view === "report" && selected?.id === queueEntry ? selected : null;
    const opened = individual ? [individual] : [...items, ...(state.comparison ?? []), ...(selected ? [selected] : [])];
    const people = individual ? [] : statistics?.people ?? [];
    if (!opened.length && !people.length) return;
    const revision = listRevision.current;
    const current = () => mountedRef.current && revision === listRevision.current &&
      !writingHandoff.current && !printing.current && document.visibilityState === "visible";
    function closeAccess(reload: boolean) {
      setRatingEdit(null);
      resetReply();
      clearPrintApplication();
      setEvidenceDrawer(null);
      setView("list");
      session.clear();
      if (reviewId && onUnverified) {
        // A stale rail can identify a withdrawn applicant even after the report
        // has been cleared. Remount both pieces only after a deliberate retry.
        onUnverified(reviewId);
        return;
      }
      if (reload) void session.refresh();
      setHandoffWarning(reload
        ? "投递授权已变化，已关闭原报告并重新读取名单。"
        : "暂时无法确认投递授权，已清除名单和报告。请刷新授权投递。");
    }
    const channel = typeof window.BroadcastChannel === "function"
      ? new window.BroadcastChannel("careerproof-review-transfer") : null;
    if (channel) channel.onmessage = ({ data }) => {
      if (current() && opened.some(row => row.id === data)) closeAccess(true);
    };
    const stop = watchRecruitmentAccess(
      signal => boardAccess(ownerId, jobId, signal, individual?.id),
      ({ versions, canTransfer }) => {
        if (!current()) return;
        // The evidence drawer and cross-page comparison can expose candidates
        // outside the paginated list. Check every retained application.
        if (people.some(person => !Object.hasOwn(versions, person.id)) ||
            opened.some(item => !Object.hasOwn(versions, item.id) || item.canTransfer !== canTransfer)) {
          closeAccess(true);
        } else if (opened.some(item => versions[item.id] !== item.workflowVersion)) {
          cancelReplyConfirmation();
          void session.filter();
        }
      },
      () => { if (current()) closeAccess(false); },
      individual ? { intervalMs: 700, timeoutMs: 3_000 } : undefined,
    );
    return () => {
      channel?.close();
      stop();
    };
  }, [view, queueEntry, reviewId, onUnverified, busy, state.paused, state.comparison, handoffBusy, printBusy, items, selected, statistics, ownerId, jobId, resetReply, session,
      clearPrintApplication, printing, cancelReplyConfirmation]);

  const refreshSelectedAfterRequest = useCallback(async () => {
    if (!mountedRef.current || writingHandoff.current || printing.current) return;
    await session.filter();
  }, [session, printing]);
  async function confirmHandoff() {
    if (!selected || writingHandoff.current || busy || printBusy || !session.targetsSelection(selected.id)) return;
    writingHandoff.current = true;
    setHandoffBusy(true);
    setHandoffWarning("");
    cancelReplyConfirmation();
    try {
      const result = await updateApplicationHandoff(selected, request);
      if (!mountedRef.current || !session.targetsSelection(selected.id)) return;
      if (result === "unavailable") {
        resetReply();
        clearPrintApplication();
        setView("list");
        setEvidenceDrawer(null);
        void session.refresh();
        setHandoffWarning("投递已撤回或授权已变化，已关闭这份报告。");
        return;
      }
      // Recheck authorization and mutable data without recording a second report view.
      const refreshed = await session.filter();
      if (!mountedRef.current || !session.targetsSelection(selected.id)) return;
      if (result === "conflict") setHandoffWarning("交接状态已变化，请核对当前状态后再操作。");
      if (result === "unknown") setHandoffWarning("暂时无法确认交接结果，请先核对最新状态。");
      if (result === "confirmed" && !refreshed) setHandoffWarning("交接已更新，请刷新授权投递核对最新状态。");
    } finally {
      writingHandoff.current = false;
      if (mountedRef.current) setHandoffBusy(false);
    }
  }
  async function refreshList(source:HTMLButtonElement,toolbar=false){
    if(retryLock.current||busy)return;
    retryLock.current=true;retryFromToolbar.current=toolbar;retryScope.current="list";setReadRetrying(true);resetReply();
    const generation=replyDraftGeneration.current;
    let applied=true;
    const finish=trackReadRetryFocus(source,()=>readFeedback.current,()=>applied&&replyDraftGeneration.current===generation);
    try{const refreshed=await session.refresh();applied=replyDraftGeneration.current===generation;if(applied&&refreshed)setReadComplete(true);}
    finally{retryLock.current=false;setReadRetrying(false);finish();}
  }
  async function refreshReply(source:HTMLButtonElement){
    if(retryLock.current||busy)return;
    retryLock.current=true;retryFromToolbar.current=false;retryScope.current=state.errorScope;setReadRetrying(true);
    let generation=replyDraftGeneration.current,applied=true;
    const finish=trackReadRetryFocus(source,()=>readFeedback.current,()=>applied&&replyDraftGeneration.current===generation);
    try{
      const result=await session.refreshReply();
      applied=result.applied&&replyDraftGeneration.current===generation;
      if(!applied)return;
      if(result.accessLost){resetReply();generation=replyDraftGeneration.current;}
      else if(result.refresh==="complete"){setUnconfirmedReply(false);cancelReplyConfirmation();}
      setReplyResult(result);
    }finally{retryLock.current=false;setReadRetrying(false);finish();}
  }
  useEffect(()=>{
    const restoreNavigation=()=>{
      if (reviewId) return;
      const saved=readApplicationBoardHistory(window.history.state,ownerId,jobId);
      page.current=saved.page;filters.current=saved.filters;comparisonBookmark.current=saved.comparisonIds;
      setQuery(saved.filters.q);setStatus(saved.filters.status);setFocus(saved.filters.requirementId);setFocusLabel("");setVerdict(saved.filters.verdict);
      updateManualPair(saved.pairIds);
      setCompareIds(saved.comparisonIds);setView("list");setWorkbenchMode("matrix");
      pairReportEntry.current = null;
      setReturningPair(null);
      navigationReady.current=true;
    };
    restoreNavigation();
    session.activate();
    let alive=true;
    let releaseFrame:number|undefined;
    let pendingResume:ReturnType<typeof session.resume>|undefined;
    let away=false;
    const holdLayout=()=>{
      const height=workspace.current?.getBoundingClientRect().height;
      if(height)setHeldHeight(previous=>previous??height);
    };
    let restoredHistoryUrl="";
    const refresh=()=>{if(restoredHistoryUrl===window.location.href){restoredHistoryUrl="";return;}setAnchorNotice("");resetReply();setHeldHeight(undefined);void session.refresh();};
    const resume=()=>{
      if(document.visibilityState!=="visible")return;
      away=false;
      holdLayout();cancelReplyConfirmation();
      if(replyAttempted.current)resetReply();
      const draftGeneration=replyDraftGeneration.current;
      const pending=session.resume(comparisonBookmark.current);
      if(pendingResume===pending)return;
      pendingResume=pending;
      void pending.then(result=>{
        if(!alive||!result||document.visibilityState!=="visible")return;
        const remaining=comparisonBookmark.current.filter(id=>result.authorizedIds.includes(id));
        setCompareIds(previous=>previous.length===remaining.length&&previous.every((id,i)=>id===remaining[i])?previous:remaining);
        if(!result.selectedId){setRadarSelectionId("");}
        if(!result.canReply&&replyDraftGeneration.current===draftGeneration)resetReply();
        // Keep the old page height until authorized content has rendered. No
        // scroll command or anchor navigation runs during an ordinary return.
        releaseFrame=requestAnimationFrame(()=>{if(alive&&document.visibilityState==="visible")setHeldHeight(undefined);});
      }).finally(()=>{if(pendingResume===pending)pendingResume=undefined;});
    };
    // B-06：返回页面时 visibilitychange、focus、pageshow 紧邻触发，合并为一次刷新。
    const gate=createRefreshGate(resume);
    const historyReturn=()=>{
      if(window.location.pathname!==`/jobs/${jobId}/applications`)return;
      restoredHistoryUrl=window.location.href;
      setAnchorNotice("");resetReply();navigationReady.current=false;session.clear();restoreNavigation();gate.reset();gate.trigger();
    };
    const blurWindow=()=>{
      if(away)return;
      away=true;
      // Keep only the in-memory, never-submitted draft. The report and draft
      // form stay hidden until resume reauthorizes the same fixed snapshot.
      cancelReplyConfirmation();
      if(replyAttempted.current)resetReply();
      holdLayout();
      if(releaseFrame!==undefined)cancelAnimationFrame(releaseFrame);
      session.suspend();gate.reset();
    };
    const focusWindow=()=>{if(document.visibilityState==="visible")gate.trigger();};
    const visibility=()=>{if(document.visibilityState==="hidden")blurWindow();else focusWindow();};
    gate.trigger();
    document.addEventListener("visibilitychange",visibility);
    window.addEventListener("focus",focusWindow);
    window.addEventListener("blur",blurWindow);
    window.addEventListener("pageshow",gate.trigger);
    // B-15：hashchange 是新的显式锚点导航（同页锚点链接或前进/后退），不走合并闸门；重新核对授权后由列表 effect 定位一次。
    window.addEventListener("hashchange",refresh);
    window.addEventListener("popstate",historyReturn);
    return ()=>{alive=false;navigationReady.current=false;if(releaseFrame!==undefined)cancelAnimationFrame(releaseFrame);session.dispose();document.removeEventListener("visibilitychange",visibility);window.removeEventListener("focus",focusWindow);window.removeEventListener("blur",blurWindow);window.removeEventListener("pageshow",gate.trigger);window.removeEventListener("hashchange",refresh);window.removeEventListener("popstate",historyReturn);};
  },[session,ownerId,jobId,reviewId,resetReply,updateManualPair,replyAttempted,replyDraftGeneration,cancelReplyConfirmation]);
  const dimensions=Array.from(new Map(items.flatMap(i=>i.dimensions).map(d=>[d.requirementId,d])).values());
  // Use the server's filtered, chronological page, including any authorized notification target.
  const visible=items;
  const matrixSource=visible;
  const basisGroup=comparableApplicationGroup(matrixSource);
  const splitBasis=matrixSource.length>1&&basisGroup.comparable.length!==matrixSource.length;
  const matrixItems=splitBasis ? basisGroup.comparable : matrixSource;
  const excludedBasisItems=splitBasis ? basisGroup.excluded : [];
  const hasOtherPages = !!state.pagination && state.pagination.total > state.pagination.pageItemCount;
  const choices = useMemo(() => comparisonCandidateIds(
    [...items, ...comparison].filter(item => item.jobId === jobId), evidenceCounts?.people, hasOtherPages
  ), [items, comparison, jobId, evidenceCounts, hasOtherPages]);
  const showComparison = choices.size > 0;
  const pairIds=manualPair??comparison.slice(0,2).map(candidate=>candidate.id);
  const pairNeedsSelection=pairIds.includes("");
  const pair=pairIds.map(id=>comparison.find(c=>c.id===id)).filter((c):c is ApplicationView=>!!c);
  const openedDimensions = selected?.report ? selected.dimensions : undefined;
  useEffect(() => {
    if (workbenchMode !== "radar" || !openedDimensions) return;
    if (!openedDimensions.some(dimension => dimension.requirementId === radarSelectionId)) {
      setRadarSelectionId(openedDimensions[0]?.requirementId ?? "");
    }
  }, [workbenchMode, openedDimensions, radarSelectionId]);
  function enterPersonalRadar(){const candidate=selected??matrixItems[0]??comparison[0]??items[0];if(!candidate)return;
    if (candidate.directResume) {
      setWorkbenchMode("matrix");
      void open(candidate.id, "", false, candidate.reportId, { returnTo: "candidate" });
      return;
    }
    setWorkbenchMode("radar");if(!candidate.report){void open(candidate.id,radarSelectionId||candidate.dimensions[0]?.requirementId||"",true);}else if(!radarSelectionId){setRadarSelectionId(candidate.dimensions[0]?.requirementId||"");}}
  const pairComparable=pair.length===2 && pair[0].candidateId!==pair[1].candidateId && comparableRadarAxes(pair[0],pair[1]);
  const pairKey = JSON.stringify(pair.map(candidate => [candidate.id, candidate.reportId]));
  const pairReturnValid = pairComparable && pairKey === returningPair?.pairKey && pair.every(frozenReport);
  const reading: PairReadingMode = pairReturnValid ? returningPair : pairReading?.key === pairKey ? pairReading.reading : {
    view: "screening",
    sourceSide: selected && selected.id === pair[1]?.id ? 1 : 0,
    singleSource: false,
  };
  function rememberPairReading(next: PairReadingMode) {
    setPairReading({ key: pairKey, reading: next });
  }
  const pairReturnRequirement = pairReturnValid && pair.every(candidate =>
    frozenRequirement(candidate, returningPair.requirementId) &&
    candidate.dimensions.some(dimension => dimension.requirementId === returningPair.requirementId)
  ) ? returningPair.requirementId : "";
  const sourceCandidate=selected;
  function chooseComparison(ids:string[]){
    setReadComplete(false);
    if(!ids.length||manualPairBookmark.current?.some(id=>id&&!ids.includes(id)))updateManualPair(undefined);
    compareIdsRef.current=ids;comparisonBookmark.current=ids;setCompareIds(ids);
    rememberNavigation();void session.selectComparison(ids);
  }
  function toggleCompare(id:string){chooseComparison(toggleComparisonCandidate(compareIdsRef.current,id));}
  function choosePair(index:number, id:string) {
    const next=[...pairIds];
    next[index]=id;
    updateManualPair(next);
    rememberNavigation();
  }
  const selectedOutside=!!selected&&!visible.some(app=>app.id===selected.id);
  function applyFilters(next={q:query.trim(),status,requirementId:focus,verdict}){setEvidenceDrawer(null);setReadComplete(false);filters.current=next;page.current=1;rememberNavigation();void session.filter();}
  function clearFilters(){setQuery("");setFocus("");setFocusLabel("");setVerdict("");setStatus("");applyFilters({q:"",status:"",requirementId:"",verdict:""});}
  function changeStatus(value:string){setStatus(value);applyFilters({q:query.trim(),status:value,requirementId:focus,verdict});}
  function changeRequirement(id:string,label:string){setFocus(id);setFocusLabel(label);if(selected?.dimensions.some(item=>item.requirementId===id))setRadarSelectionId(id);applyFilters({q:query.trim(),status,requirementId:id,verdict});}
  function changeVerdict(value:string){setVerdict(value);applyFilters({q:query.trim(),status,requirementId:focus,verdict:value});}
  function clearComparison(){chooseComparison([]);}
  function removeComparison(id:string){chooseComparison(compareIds.filter(existing=>existing!==id));}
  function openCandidateRow(id:string){void open(id,"",true);}
  function openExcludedCandidate(app:ApplicationView){void open(app.id,"",false,app.reportId);}
  function openUncomparable(id:string){void open(id);}
  function openAnchorTarget(){setAnchorFilterTarget("");anchor.dismiss();void open(anchorFilterTarget);}
  function dismissAnchorFilter(){anchor.dismiss();setAnchorFilterTarget("");}
  // B-15：列表或筛选结果每次变化后尝试一次定位。新导航 revealed；目标在 items 但被筛掉时转为提示；
  // 已消费的导航在同 hash 下反复调用只会得到 idle/waiting，因此自动刷新、撤回不会劫持视口。
  const activeView=view==="report"&&selected?.report?"report":"list";
  const mode=workbenchMode==="compare"&&(!pairComparable || (returningPair && !pairReturnValid))?"matrix":workbenchMode;
  useLayoutEffect(() => {
    const track = viewTrack.current;
    if (!track) return;
    const syncIndicator = () => {
      const pressed = track.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      if (!pressed) {
        delete track.dataset.indicatorReady;
        return;
      }
      track.style.setProperty("--enterprise-view-x", `${pressed.offsetLeft}px`);
      track.style.setProperty("--enterprise-view-y", `${pressed.offsetTop}px`);
      track.style.setProperty("--enterprise-view-width", `${pressed.offsetWidth}px`);
      track.style.setProperty("--enterprise-view-height", `${pressed.offsetHeight}px`);
      track.dataset.indicatorReady = "";
    };
    syncIndicator();
    const observer = new ResizeObserver(syncIndicator);
    observer.observe(track);
    track.querySelectorAll("button").forEach(button => observer.observe(button));
    return () => observer.disconnect();
  }, [activeView, mode, showComparison]);
  useEffect(() => {
    const listed = visible.map(item => item.id);
    if (activeView !== "list" || mode !== "matrix") {
      applyAnchor(items.map(item => item.id), listed);
      return;
    }
    const id = applicationAnchorId();
    if (!id) { anchoredEvidence.current = ""; return; }
    if (!evidenceCounts) return;
    const matched = evidenceCounts.people.map(item => item.id);
    if (matched.includes(id)) {
      if (anchoredEvidence.current !== id && !document.getElementById(`application-${id}`)) {
        anchoredEvidence.current = id;
        for (const row of evidenceCounts.requirements) {
          const bucket = [...primaryEvidenceBuckets, ...otherEvidenceBuckets].find(key => row.buckets[key].includes(id));
          if (bucket) {
            if (evidenceDrawer?.key !== row.key || evidenceDrawer.bucket !== bucket) setEvidenceDrawer({ key: row.key, bucket });
            break;
          }
        }
        if (evidenceCounts.unplaced.includes(id) && evidenceDrawer?.key !== "unplaced") {
          setEvidenceDrawer({ key: "unplaced", bucket: "unrecorded" });
        }
      }
      applyAnchor([...new Set([...listed, ...matched])], matched);
    } else {
      applyAnchor(listed, matched);
    }
  }, [activeView, mode, evidenceCounts, evidenceDrawer, applyAnchor, items, visible]);
  useEffect(() => {
    if (activeView !== "list" || mode !== "matrix") return;
    if (!evidenceDrawer && returnToBucket.current) {
      const trigger = evidenceTrigger(workspace.current, returnToBucket.current);
      returnToBucket.current = null;
      trigger?.focus();
    }
    if (returnToEvidence.current && evidenceCounts) {
      returnToEvidence.current = false;
      const choice = compareIds.includes(lastEvidenceChoice.current)
        ? Array.from(workspace.current?.querySelectorAll<HTMLInputElement>("[data-overview-choice]") ?? [])
          .find(input => input.dataset.overviewChoice === lastEvidenceChoice.current && !input.disabled)
        : undefined;
      const target = choice ?? evidenceTrigger(workspace.current, evidenceDrawer);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (focusEvidence.current && evidenceClose.current) {
      focusEvidence.current = false;
      evidenceClose.current.focus({ preventScroll: true });
      evidenceClose.current.scrollIntoView({ block: "nearest" });
    }
    if (evidenceCounts && restoreEvidenceChoice.current) {
      const target = Array.from(workspace.current?.querySelectorAll<HTMLInputElement>("[data-overview-choice]") ?? [])
        .find(input => input.dataset.overviewChoice === restoreEvidenceChoice.current);
      restoreEvidenceChoice.current = "";
      target?.focus();
    }
  }, [activeView, mode, evidenceDrawer, evidenceCounts, compareIds]);
  const showFilterRail = activeView === "list" && mode === "radar";
  const revealComparisonOnEntry = useRef(false);
  const revealComparison = useCallback(() => {
    const switcher = workspace.current?.querySelector(".pair-reading-switch");
    const target = switcher?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)')
      ?? switcher?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    if (!target) return;
    target.focus({ preventScroll: true });
    const headerBottom = document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0;
    const bounds = target.getBoundingClientRect();
    if (bounds.top < headerBottom || bounds.bottom > window.innerHeight) {
      window.scrollTo({ top: window.scrollY + bounds.top - headerBottom - 12, behavior: "instant" });
    }
  }, []);
  useEffect(() => {
    if (activeView !== "list" || mode !== "compare" || !revealComparisonOnEntry.current) return;
    revealComparisonOnEntry.current = false;
    revealComparison();
  }, [activeView, mode, revealComparison]);

  function enterComparison() {
    if (window.innerWidth < 1024) {
      if (activeView === "list" && mode === "compare") revealComparison();
      else revealComparisonOnEntry.current = true;
    }
    setWorkbenchMode("compare");
    setView("list");
  }

  const focusCandidateRoster = useRef(false);
  const attachCandidateHeading = useCallback((heading: HTMLHeadingElement | null) => {
    if (!heading || !focusCandidateRoster.current) return;
    focusCandidateRoster.current = false;
    heading.focus();
  }, []);
  function chooseMoreCandidates() {
    focusCandidateRoster.current = true;
    setWorkbenchMode("matrix");
  }

  const pairHint = pairComparisonHint(comparison, pairNeedsSelection, pair);
  const viewHint = showComparison && !pairComparable && comparison.length > 0 ? pairHint : "";
  const reportSummary=useRef<HTMLElement>(null);
  const overviewButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!returningPair || busy || state.paused) return;
    if (!pairReturnValid) setWorkbenchMode("matrix");
    setRadarSelectionId(pairReturnRequirement);
    if (pairReturnValid) {
      pairBookmark.current = { key: pairKey, ids: [pairReturnRequirement] };
      setPairReading({ key: pairKey, reading: returningPair });
      window.scrollTo(0, returningPair.scrollY);
    }
    const returnTarget = pairReturnFocusTarget(workspace.current, pairReturnValid, returningPair.triggerId);
    (returnTarget ?? overviewButton.current)?.focus({ preventScroll: true });
    returnTarget?.scrollIntoView({ block: "nearest" });
    setReturningPair(null);
  }, [returningPair, busy, state.paused, pairReturnValid, pairReturnRequirement, pairKey]);
  useEffect(() => {
    if (!returningSingle || activeView !== "list" || busy || state.paused) return;
    if (returningSingle.trigger !== "source" && statistics === undefined && !error) return;
    const trigger = singleReportTrigger(workspace.current, returningSingle);
    if (trigger && !trigger.disabled) {
      trigger.focus({ preventScroll: true });
      trigger.scrollIntoView({ block: "nearest" });
    } else overviewButton.current?.focus();
    setReturningSingle(null);
  }, [activeView, busy, returningSingle, state.paused, statistics, error]);
  useEffect(()=>{
    if(activeView!=="report")return;
    const heading=reportSummary.current;
    heading?.focus({preventScroll:true});
    const bounds=heading?.getBoundingClientRect();
    if(bounds&&(bounds.top<88||bounds.bottom>window.innerHeight))heading?.scrollIntoView({block:"start"});
  },[activeView,selected?.id]);
  const blockedDraft=unconfirmedReply||(replyResult?.write==="rejected"&&replyResult.refresh!=="complete"&&!replyResult.accessLost);
  const replyNeedsRead=!!replyResult&&replyResult.refresh!=="complete"&&!replyResult.accessLost;
  const open = useCallback(async (id: string, requirementId = "", stay = false, expectedReportId?: string,
    origin?: { returnTo?: SingleReportReturn["trigger"] }) => {
    const candidate = selected?.id === id ? selected : visible.find(item => item.id === id) ?? comparison.find(item => item.id === id);
    // Some historical requirements have no saved item. A deliberate row
    // selection must never fall through to the previous or first radar axis.
    const desired = origin?.returnTo === "requirement" ? requirementId : requirementId || radarSelectionId || focus;
    const requirement = origin?.returnTo === "requirement" || candidate?.dimensions.some(dimension => dimension.requirementId === desired)
      ? desired : candidate?.dimensions[0]?.requirementId ?? requirementId;
    setRadarSelectionId(requirement);
    const alreadyOpen = selected?.id === id && selected.report?.id === (expectedReportId ?? selected.reportId);
    if (!alreadyOpen) {
      resetReply();
      if (!await session.open(id, expectedReportId ?? candidate?.reportId)) return false;
    }
    if (!stay) {
      singleReportEntry.current = origin?.returnTo ? { id, requirementId: requirement, trigger: origin.returnTo } : null;
      setView("report");
    }
    return true;
  }, [selected, visible, comparison, radarSelectionId, focus, resetReply, session]);

  useEffect(() => {
    if (busy || state.paused || queueEntry || activeView !== "list") return;
    const id = reviewId ?? new URLSearchParams(window.location.search).get("applicationId");
    if (!id || (!reviewId && id !== applicationAnchorId())) return;
    const row = items.find(item => item.id === id);
    if (!row) return;
    setQueueEntry(id);
    setEvidenceDrawer(null);
    void open(id, "", false, row.reportId);
  }, [reviewId, activeView, items, busy, state.paused, queueEntry, open]);

  function openFixedReport(application: ApplicationView, requirementId: string) {
    pairReportEntry.current = null;
    void open(application.id, requirementId, false, application.reportId, { returnTo: "source" });
  }

  function closeEvidenceDrawer() {
    returnToBucket.current = evidenceDrawer;
    setEvidenceDrawer(null);
  }
  function openOverviewReport(candidate: EvidenceCandidate, requirementId: string, trigger?: "action" | "requirement") {
    pairReportEntry.current = null;
    void open(candidate.id, requirementId, false, candidate.reportId, { returnTo: trigger ?? "candidate" });
  }
  async function openPairReport(application: ApplicationView, requirementId: string, reading: PairReadingMode) {
    const entry = { ...reading, pairKey, requirementId, triggerId: application.id, scrollY: window.scrollY };
    pairReportEntry.current = entry;
    const opened = await open(application.id, requirementId, false, application.reportId);
    if (!opened && pairReportEntry.current === entry) pairReportEntry.current = null;
  }
  function returnFromReport() {
    const entry = pairReportEntry.current;
    const singleEntry = singleReportEntry.current;
    pairReportEntry.current = null;
    singleReportEntry.current = null;
    setView("list");
    if (entry) {
      setReturningPair(entry);
      void session.filter();
    } else if (singleEntry && selected?.id === singleEntry.id) {
      setRadarSelectionId(singleEntry.requirementId);
      setReturningSingle(singleEntry);
    }
  }
  async function download(){await session.download(file=>{const url=URL.createObjectURL(file.blob);const anchor=document.createElement('a');anchor.href=url;anchor.download=file.filename;anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});}
  const listPage = activeView === "list" ? state.pagination : null;
  const singlePage = !!listPage && listPage.page === 1 && listPage.total <= listPage.pageSize;
  const filterActive=Object.values(filters.current).some(Boolean);
  const empty=listPage?.total===0&&!busy&&!error&&<ApplicationEmptyState filtered={filterActive} onClear={()=>{
    overviewButton.current?.focus();
    clearFilters();
  }}/>;
  const loneApplication=listPage?.total===1&&listPage.pageItemCount===1&&items[0]?.jobId===jobId&&items[0].status!=="withdrawn"
    ? items[0] : undefined;
  const extraApplications=listPage&&items.length>listPage.pageItemCount;
  const pagination=listPage && <>{!singlePage && <ListPagination label="候选人分页" value={listPage} busy={busy} onPage={value=>{setEvidenceDrawer(null);page.current=value;rememberNavigation();resetReply();void session.filter();}}/>}{extraApplications&&<p className="text-xs text-slate-600">另显示已选或定位的投递。</p>}</>;
  const filterControls=renderBoardFilterControls({
                         query, busy, status, focus, focusLabel, verdict, dimensions, onQueryChange: setQuery,
                         onReset: clearFilters, onStatusChange: changeStatus, onRequirementChange: changeRequirement,
                         onVerdictChange: changeVerdict,
                       });
  const shortlist=showComparison&&activeView!=="report"&&!!comparison.length&&renderBoardShortlist({
            comparison, busy, mode,
            compact: mode==="compare"&&pairComparable&&reading.view==="verification", pairComparable,
            pairIds, pairNeedsSelection, onChooseMore: chooseMoreCandidates, onClear: clearComparison,
            onRemove: removeComparison, onChoosePair: choosePair,
          });
  const feedback = <>
    {printError && <p ref={printFeedback} tabIndex={-1} role="alert" className="panel verification-print-error">{printError}</p>}
    {handoffWarning && <p role="alert" className="border-l-2 border-amber-500 bg-amber-50 px-3 py-2 text-sm text-amber-900">{handoffWarning}</p>}
    <section ref={readFeedback} tabIndex={-1} aria-label="读取结果" hidden={!busy&&!error&&!replyResult&&!readComplete} className="rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-primary">
      {blockedDraft?<UnconfirmedReplyDraft text={replyText} rejected={replyResult?.write==="rejected"} busy={busy} error={error} onRefresh={source=>void refreshReply(source)} onEdit={changeReplyText}/>:replyResult?<ReplyReadFeedback result={replyResult} busy={busy} error={error} scope={state.errorScope??(readRetrying?retryScope.current:undefined)} onRefresh={source=>void refreshReply(source)}/>:<ApplicationReadFeedback busy={busy} error={error} scope={state.errorScope??state.loadingScope} retrying={readRetrying} complete={readComplete} onRefresh={source=>void refreshList(source)}/>}
    </section>
  </>;
  const reportActions = selected?.report && <>
      <div className="verification-export-actions">
        {!selected.directResume && (selected.canDownloadResume
          ? <button type="button" className="btn-secondary" disabled={busy || handoffBusy} onClick={()=>void download()}>下载本次授权简历</button>
          : <p className="text-sm text-slate-600">本次未授权下载简历。</p>)}
        {verificationSnapshot(selected) && <button type="button" className="btn-secondary"
          title="仅打印逐项判断、材料名称和引用位置，不含材料原文"
          disabled={busy || printBusy || handoffBusy}
          onClick={event => void printVerification(event.currentTarget)}>打印核验摘要</button>}
      </div>
      <ApplicationReply application={selected} sent/>
      {selected.consentVersion === "application-team-v3" && !selected.finalResult && selected.canTransfer === false &&
        <Link className="action-link" href={`/recruitment?applicationId=${encodeURIComponent(selected.id)}#results`}>前往结果与反馈，发送正式结果和留言 →</Link>}
      {printApplication?.id === selected.id && printApplication.report && createPortal(
        <VerificationPrintSheet application={printApplication} report={printApplication.report} />, document.body,
      )}
      {!selected.finalResult&&selected.status!=="replied"&&replyResult?.write!=="confirmed"&&
        <details key={selected.id} className="rounded-xl border border-slate-200 p-4" open={replyDraftNotice ? true : undefined}>
          <summary className="cursor-pointer text-sm font-medium text-brand-hover">{selected.consentVersion === "application-team-v3" ? "继续沟通 · 求职者可见" : "发送站内回复 · 求职者可见"}</summary>
          {renderReplyComposer({
            selected, replyDraftNotice, busy, handoffBusy, replyKind, replyText, confirmReply,
            replyReferences, onKindChange: changeReplyKind, onTextChange: changeReplyText,
            onConfirmChange: setConfirmReply, onRemoveReference: removeReplyReference, onSend: sendReply,
          })}
        </details>}
  </>;
  if (reviewId && activeView === "report" && selected?.id === reviewId) {
    const report = frozenReport(selected);
    if (!report || !selected.canTransfer) {
      return <p role="alert">无法读取本次投递的岗位要求。<Link className="action-link" href="/#mine">返回待办</Link></p>;
    }
    return <div ref={workspace}>
      {feedback}
      {notice && <p role="status">{notice}</p>}
      <TechnicalReview key={selected.id} application={selected} report={report} buffer={[ratingEdit, setRatingEdit, ownerId]}
        disabled={busy || printBusy || replyNeedsRead} onRefresh={refreshSelectedAfterRequest}
        legacyHandoff={selected.consentVersion === "application-team-v3" ? undefined :
          <ApplicationHandoff application={selected} disabled={busy || printBusy || replyNeedsRead}
            saving={handoffBusy} onConfirm={confirmHandoff} onRefreshSelected={refreshSelectedAfterRequest}
            stateStore={reviewStore.current} />}>
        {!selected.directResume && <><details className="rounded-xl border border-slate-200 p-4">
          <summary className="cursor-pointer text-sm font-medium text-brand-hover">面试追问与材料依据</summary>
          <div className="mt-4">
            <ApplicationVerification key={`${selected.id}:${report.id}`} applicationId={selected.id} report={report}
              requirementComparison={selected.requirementComparison} onUnavailable={verificationUnavailable}
              onUseQuestion={!selected.finalResult && selected.status !== "replied" && !busy ? useVerificationQuestion : undefined} />
          </div>
        </details>
        {reportActions}
        {<details><summary>投递时的完整报告</summary>
          <CompleteFixedRequirements report={report} />
        </details>}</>}
      </TechnicalReview>
    </div>;
  }
  if (reviewId) {
    return <div ref={workspace} className="space-y-4">
      <Link className="action-link" href="/">返回候选人核验</Link>
      <p role={error ? "alert" : "status"}>{error || notice || (busy || !queueEntry ? "正在读取投递…" : "暂时无法核对这份投递。")}</p>
      {!busy && (queueEntry || error) && <button type="button" className="btn-secondary"
        onClick={() => window.location.reload()}>重新核对权限</button>}
    </div>;
  }
  const heading = renderBoardHeading({
    activeView, filterActive, listPage, ownerId, jobTitle, items, jobId, error, replyNeedsRead, readRetrying,
    retryFromToolbar: retryFromToolbar.current, busy, onRetry: source => void refreshList(source, true),
  });
  if (listPage?.total === 0 && !filterActive && !busy && !error && !items.length && !selected && !replyNeedsRead && !blockedDraft && !replyResult && !anchorFilterTarget) {
    return <div ref={workspace} className="review-workspace enterprise-review-page">
      {heading}
      {feedback}
      {notice && <p role="status" className="panel">{notice}</p>}
      {anchorNotice && <p role="status" className="panel">{anchorNotice}</p>}
      <section className="panel space-y-4 py-10 text-center">
        <h2 className="section-title">你暂无可查看的授权材料</h2>
        <p className="text-sm text-slate-600">仅负责这份投递的 HR 可以查看材料。</p>
        <div className="flex flex-wrap justify-center gap-3">
          <a className="btn" href={`/recruitment?jobId=${encodeURIComponent(jobId)}#preview`}>查看团队进度</a>
          <Link className="btn-secondary" href="/jobs/mine">返回岗位列表</Link>
        </div>
      </section>
    </div>;
  }
  return <div ref={workspace} style={heldHeight?{minHeight:heldHeight}:undefined} className="review-workspace enterprise-recording-layout enterprise-review-page"><header className="enterprise-compact-head">
    {heading}
    {renderBoardViewSwitch({
      viewTrack, overviewButton, activeView, mode, busy, showComparison,
      canRadar: !!(selected||matrixItems[0]||items[0]),
      onOverview: ()=>{returnToEvidence.current=mode==="compare"&&!!evidenceDrawer;setWorkbenchMode("matrix");setView("list");},
      onRadar: ()=>{setEvidenceDrawer(null);setView("list");enterPersonalRadar();},
      onCompare: enterComparison, showReturn: activeView==="report"&&!!selected,
      onReturnFromReport: returnFromReport, pairComparable, pairHint, shortlist, viewHint,
    })}
    </header>
    <details className="text-xs leading-5 text-slate-500"><summary className="disclosure">投递授权范围</summary><p className="mt-2">仅可查看本次投递授权的材料。撤回后无法继续查看，已经下载的副本无法追回。</p></details>
    {mode!=="matrix"&&pagination}
    {notice&&<p role="status" className="panel text-amber-800">{notice}</p>}
    {anchorNotice&&<p role="status" className="panel text-amber-800">{anchorNotice}</p>}
    {anchorFilterTarget&&renderAnchorFilterNotice({
            busy, onClearFilters: clearFilters, onOpenTarget: openAnchorTarget,
            onDismiss: dismissAnchorFilter,
          })}
    <div className={`board-work-layout${showFilterRail ? " board-work-list" : ""}`}>
    {showFilterRail&&renderCandidateFilterRail({
                       busy,
                       onSubmit: ()=>applyFilters(), filterControls, headingRef: attachCandidateHeading, matrixItems,
                       excludedBasisItems, selectedId: selected?.id, compareIds, choices, onOpenCandidate: openCandidateRow,
                       onOpenExcluded: openExcludedCandidate, onToggleCompare: toggleCompare,
                     })}
    <div className="board-main min-w-0 space-y-4">
    {feedback}
    {activeView==="list"&&mode==="matrix"&&<CandidateOverview
      evidence={evidenceCounts} drawer={evidenceDrawer} busy={busy} filterActive={filterActive} compareIds={compareIds} choices={choices}
      filters={<form className="enterprise-overview-filters" aria-label="筛选投递" onSubmit={event=>{event.preventDefault();applyFilters();}}>{filterControls}</form>}
      shortlist={shortlist} empty={empty} application={loneApplication} opened={selected}
      screening={screening} onScreeningChange={setScreening}
      pageCandidates={items.slice(0,listPage?.pageItemCount).filter(item=>item.jobId===jobId&&item.status!=="withdrawn")} pagination={pagination}
      countsFailed={statistics===null} awaitingCounts={!!listPage&&statistics===undefined}
      headingRef={attachCandidateHeading} closeRef={evidenceClose}
      onOpenBucket={selection=>{focusEvidence.current=true;setEvidenceDrawer(selection);}} onClose={closeEvidenceDrawer}
      onToggleCandidate={id=>{restoreEvidenceChoice.current=id;if(!compareIdsRef.current.includes(id))lastEvidenceChoice.current=id;toggleCompare(id);}} onOpenCandidate={openOverviewReport}
    />}
    {activeView==="list"&&mode!=="matrix"&&empty}
    {activeView==="list"&&mode!=="matrix"&&<div className="enterprise-review-workbench" data-mode={mode}>
      {mode==="compare"&&pairComparable&&<CandidatePairComparison
        key={pairIds.join(":")} candidates={pair as [ApplicationView,ApplicationView]} busy={busy}
        workbench reading={reading} evidenceCounts={evidenceCounts}
        initialIds={[pairReturnValid?pairReturnRequirement:radarSelectionId || (pairBookmark.current.key===pairKey?pairBookmark.current.ids[0]:"")]}
        onRequirementChange={(id,side)=>{
          const key=pairKey;
          if(pairBookmark.current.key!==key)pairBookmark.current={key,ids:[]};
          pairBookmark.current.ids[side]=id;
          if(side===0)setRadarSelectionId(id);
        }}
        onReadingChange={rememberPairReading}
        onOpen={()=>void session.openComparison(pairIds)} onOpenReport={openPairReport}
      />}
      {mode==="radar"&&<section className="enterprise-radar-workspace" aria-label="个人材料支持雷达">{selected?<><div className="enterprise-radar-heading"><div className="min-w-0"><h2>{selected.dimensions.find(d=>d.requirementId===radarSelectionId)?.title || "选择要求查看来源"}</h2></div><label className="enterprise-radar-select"><span>按文字选择要求</span><select className="field" value={radarSelectionId||selected.dimensions[0]?.requirementId||""} onChange={event=>setRadarSelectionId(event.target.value)}>{Array.from(radarRequirementLabels(selected.dimensions), ([id,label])=><option key={id} value={id}>{label.fullTitle}</option>)}</select></label><ul className="enterprise-radar-legend" aria-label="雷达图例"><li><i className="dot-supported" />{RADAR_STATUS.supported}</li><li><i className="dot-claimed" />{RADAR_STATUS.claimed_only}</li><li><i className="dot-gap" />{RADAR_STATUS.gap}</li><li>— {RADAR_STATUS.unsupported}</li></ul></div>{selected.report?<div className="enterprise-radar-embed"><SkillRadar labels={RADAR_STATUS} key={`${selected.id}:${selected.report.id}:${radarSelectionId}`} dimensions={selected.dimensions} items={selected.report.items} initialRequirementId={radarSelectionId||selected.dimensions[0]?.requirementId||""} onRequirementChange={id=>{setRadarSelectionId(id);}} materials={selected.report.materials} aiFallbackUsed={selected.report.aiFallbackUsed} variant="overview"/></div>:<p className="text-sm text-slate-600">正在读取固定报告。读取完成后可点选雷达要求。</p>}</>:<p className="text-sm text-slate-600">选择一名候选人，查看个人雷达。</p>}</section>}
      {mode==="radar"&&<aside className="enterprise-source-pane" data-empty={sourceCandidate?.report ? "false" : "true"} aria-label="当前要求来源">{pairComparable&&<fieldset className="enterprise-source-tabs" aria-label="A/B 来源切换">{pair.map((candidate,index)=><button key={candidate.id} type="button" aria-pressed={sourceCandidate?.id===candidate.id} disabled={busy} onClick={()=>void open(candidate.id,radarSelectionId||candidate.dimensions[0]?.requirementId||"",true)}>{index===0?"A":"B"} · {identityLabel(candidate.candidateName,candidate.candidateId)}</button>)}</fieldset>}{sourceCandidate?.report?<SelectedRequirementEvidence application={sourceCandidate} requirementId={radarSelectionId||sourceCandidate.dimensions[0]?.requirementId||""} onOpenReport={()=>openFixedReport(sourceCandidate, radarSelectionId||sourceCandidate.dimensions[0]?.requirementId||"")}/>:<p className="text-sm text-slate-600">选择候选人和要求查看材料。</p>}</aside>}</div>}

    {activeView==="list"&&mode!=="matrix"&&excludedBasisItems.length>0&&renderUncomparableApplications({
            applications: excludedBasisItems, mode, busy, onOpen: openUncomparable,
          })}
    {activeView==="report" && mode==="matrix" && selected && !selected.directResume && evidenceCounts?.people.length === 1 &&
      evidenceCounts.people[0].id === selected.id && evidenceCounts.people[0].reportId === selected.reportId &&
      <SingleReadingSwitch technical busy={busy} onScreen={returnFromReport} onVerify={() => reportSummary.current?.focus()} />}
    {activeView==="report"&&selected?.report&&<details key={`${selected.id}:${selected.report.id}`} id="selected-application-report" open className="panel scroll-mt-28 space-y-4"><summary ref={reportSummary} className="scroll-mt-28 cursor-pointer py-1 font-semibold text-brand-hover">投递材料与处理</summary>{selectedOutside&&<CandidateFilterNotice empty={false} selectedName={identityLabel(selected.candidateName,selected.candidateId)} onClear={clearFilters}/>}
      {selected.directResume ? (frozenReport(selected) && <ResumePortrait key={selected.id}
        application={selected} report={selected.report}
        state={selected.interviewRounds?.length ? "面试评价" : "待面试评价"} />) : <>
      <ApplicationHandoff key={`${selected.id}:${selected.report.id}`}
        application={selected} disabled={busy || printBusy || replyNeedsRead} saving={handoffBusy}
        onConfirm={confirmHandoff} onRefreshSelected={refreshSelectedAfterRequest}
        stateStore={reviewStore.current} />
      <ApplicationFixedReport application={selected} requirementId={radarSelectionId}>
        {radarSelectionId && (!selected.dimensions.length || selected.dimensions.some(axis => axis.requirementId === radarSelectionId)) &&
          <SkillRadar labels={RADAR_STATUS} key={`${selected.id}:${selected.report.id}:${radarSelectionId}`} dimensions={selected.dimensions} items={selected.report.items} initialRequirementId={radarSelectionId} onRequirementChange={id=>{setRadarSelectionId(id);}} materials={selected.report.materials} aiFallbackUsed={selected.report.aiFallbackUsed} variant="overview"/>}
      </ApplicationFixedReport>
      <CompleteFixedRequirements report={selected.report} />
      </>}
      {reportActions}
    </details>}
    </div>
    </div>
  </div>;
}

type RequirementOption = { requirementId: string; title: string; skill: string };
export function RequirementFocusSelect({ dimensions, value, selectedLabel, onChange }: {
  dimensions: RequirementOption[]; value: string; selectedLabel: string;
  onChange: (id: string, label: string) => void;
}) {
  // A zero-result filter cannot discard its selected option. Its label was
  // captured from an already authorized row; no broader metadata is fetched.
  const selectedMissing = !!value && !dimensions.some(item => item.requirementId === value);
  const labels = radarRequirementLabels(dimensions);
  return <label className="text-sm">聚焦岗位要求<select className="field mt-2" value={value} onChange={event => onChange(event.target.value, event.target.selectedOptions[0]?.textContent ?? "")}><option value="">全部要求</option>{selectedMissing && <option value={value}>{selectedLabel || "已选要求（当前结果未包含）"}</option>}{dimensions.map(item => <option key={item.requirementId} value={item.requirementId} title={item.title}>{labels.get(item.requirementId)?.fullTitle}</option>)}</select></label>;
}

export function toggleComparisonCandidate(ids: string[], id: string): string[] {
  if (ids.includes(id)) return ids.filter(value => value !== id);
  return ids.length < 4 ? [...ids, id] : ids;
}

// 回复失败（请求失败或响应丢失）后的唯一编辑规则：正文可继续修改，任何编辑都撤销人工发送确认，
// 使已勾选的确认不会被带进下一次核对。正常编辑与失败草稿共用，避免两处行为漂移。
export function applyReplyDraftEdit(text:string,edit:(text:string)=>void,confirm:(on:boolean)=>void){
  edit(text);confirm(false);
}
// 写入回执与读取结果分别处理；读取失败不得抹去已确认的提交。
// 迟到的旧回调（等待期间发生过清理，新草稿可能已产生）一律忽略，不得改变新状态。
export type ReplySendOutcome="reset"|"mark-rejected"|"mark-unconfirmed"|"ignore";
export function replySendOutcome(result:ApplicationReplyResult,generationUnchanged:boolean):ReplySendOutcome{
  if(!generationUnchanged||!result.applied||result.write==="not_sent")return "ignore";
  if(result.accessLost||result.write==="confirmed")return "reset";
  return result.write==="rejected"?"mark-rejected":"mark-unconfirmed";
}

export function ReadRetryButton({busy,label,onRetry,quiet=false}:{busy:boolean;label:string;onRetry:(source:HTMLButtonElement)=>void;quiet?:boolean}){
  return <button type="button" className={`${quiet?"btn-ghost":"btn-secondary"} aria-disabled:cursor-wait aria-disabled:opacity-60`} aria-label={label} aria-disabled={busy} onClick={event=>{if(!busy)onRetry(event.currentTarget);}}>{busy?"正在读取…":label}</button>;
}

export function ApplicationReadFeedback({busy,error,scope,retrying,complete,onRefresh}:{busy:boolean;error:string;scope?:"list"|"detail";retrying:boolean;complete:boolean;onRefresh:(source:HTMLButtonElement)=>void}){
  if(!busy&&!error&&!complete)return null;
  if(!busy&&!error&&complete)return <p role="status" className="text-sm text-emerald-800">投递列表已更新。</p>;
  const label=scope==="detail"?"返回投递列表":"重新加载投递列表";
  return <section className="panel space-y-3" aria-label={scope==="detail"?"报告读取状态":"投递列表读取状态"}>
    <h2 className="font-semibold">{busy?(scope==="detail"?"正在读取固定报告":"正在加载投递列表"):(scope==="detail"?"固定报告未能读取":"投递列表加载失败")}</h2>
    {error&&!busy&&<p role="alert" className="text-sm text-rose-700">{error}</p>}
    {(!!error||retrying)&&<ReadRetryButton busy={busy} label={label} onRetry={onRefresh}/>}
  </section>;
}

export function ReplyReadFeedback({result,busy,onRefresh,error="",scope}:{result:ApplicationReplyResult;busy:boolean;onRefresh:(source:HTMLButtonElement)=>void;error?:string;scope?:"list"|"detail"}){
  if(result.write==="not_sent"||!result.applied)return null;
  if(result.write!=="confirmed"&&result.refresh!=="complete"&&!result.accessLost)return null;
  const message=result.write==="confirmed"
    ? result.accessLost?"回复已发送；当前投递已无法访问，报告与草稿已清除。":busy?"回复已发送，正在重新读取状态…":result.refresh==="complete"?"回复已发送。":scope==="list"?"回复已发送，投递列表刷新失败。":"回复已发送，最新状态刷新失败。"
    : result.accessLost?"当前投递已无法访问，报告与草稿已清除。":result.write==="rejected"?"本次发送被拒绝，已刷新当前回复状态，请核对下方记录。":"已刷新当前回复状态，请核对下方记录；不会自动重发。";
  return <div role="status" className="panel flex flex-wrap items-center justify-between gap-3 text-sm"><div><p>{message}</p>{error&&!busy&&<p role="alert" className="mt-2 text-rose-700">{error}</p>}</div>{result.refresh==="failed"&&!result.accessLost&&<ReadRetryButton busy={busy} label={scope==="list"?"重新加载投递列表":"刷新回复状态"} onRetry={onRefresh}/>}</div>;
}
// 筛选只影响候选列表，不关闭已打开报告或清空未发送草稿；用可见提示避免把旧报告误认为当前筛选结果。
export function CandidateFilterNotice({empty,selectedName,onClear}:{empty:boolean;selectedName?:string;onClear:()=>void}){
  if(!empty&&!selectedName)return null;
  const text=empty
    ? `本岗位没有符合关键词、状态、岗位要求和证据状态组合的候选人。${selectedName?` 当前打开的 ${selectedName} 不在筛选结果中；报告与未发送草稿仍保留。`:""}`
    : `当前打开的 ${selectedName} 不在本页筛选结果中。以下保留先前选中的固定报告与未发送草稿；回复仍指向 ${selectedName} 对应的投递，不会因筛选改变收件人。`;
  return <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900"><p>{text}</p><button type="button" className="btn-secondary mt-2" onClick={onClear}>清除全部筛选</button></div>;
}
// 会话失败清空列表与旧报告后，草稿只保留在本页组件状态：可编辑、可复制、仍限2000字；
// 面板由未确认草稿状态（发送失败置位、resetReply 生命周期清除）控制，与正文是否为空无关，
// 删空后仍可重新输入；不提供发送入口，不显示已送达，也不自动重发——重新发送必须先刷新并重新核对授权。
export function UnconfirmedReplyDraft({text,onEdit,rejected=false,busy=false,onRefresh,error=""}:{text:string;onEdit:(nextText:string)=>void;rejected?:boolean;busy?:boolean;onRefresh?:(source:HTMLButtonElement)=>void;error?:string}){
  return <div className="panel space-y-2 text-sm"><p>{rejected?"本次发送被拒绝。":"回复是否送达尚未确认，平台不会自动重发。"}以下保留了本页草稿，可继续编辑或复制，长度仍限2000字；请先刷新授权投递并核对该投递的回复状态，再决定是否发送。</p>{error&&!busy&&<p role="alert" className="text-rose-700">{error}</p>}<textarea className="field" maxLength={2000} disabled={busy} value={text} onChange={e=>onEdit(e.target.value)} aria-label={rejected?"未发送的回复草稿":"未确认发送的回复草稿"}/>{onRefresh&&<ReadRetryButton busy={busy} label="刷新回复状态" onRetry={onRefresh}/>}</div>;
}
