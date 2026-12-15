"use client";

import { experienceJobCopy, demoJobAlias, displayJobTitle } from "@/lib/demo-display-identity.js";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, type ResumeHistory, type ProjectHistory } from "@/lib/api/client";
import { CATEGORY_LABELS, EMPLOYMENT_LABELS, type JobDetail } from "@/lib/api/domain";
import { applicationNextAction, applicationStatusText } from "@/lib/application-display";
import { bindJobApplicationStatusLifecycle, createJobApplicationStatusSession, type JobApplicationStatusState } from "@/lib/job-application-status";
import { resolveInitialMaterialSelection, unavailableRequestedMaterials } from "@/lib/recommendation-selection";
import { matchTaskHref } from "@/lib/task-navigation";
import { useAuth } from "./AuthProvider";
import AccessGate, { ErrorNotice } from "./AccessGate";
import ProjectVersionPicker from "./ProjectVersionPicker";
import ResumeVersionPicker from "./ResumeVersionPicker";
import ScenarioMaterials from "./ScenarioMaterials";
import PublicMatchExample from "./PublicMatchExample";

export function JobRequirements({ requirements }: { requirements: JobDetail["requirements"] }) {
  return <section className="page-card" aria-labelledby="job-requirements-title">
    <h2 id="job-requirements-title" className="page-card-header section-title">岗位要求</h2>
    {requirements.length > 0 && <div className="overflow-x-auto">
      <table className="job-requirements-table" aria-labelledby="job-requirements-title">
        <thead><tr><th scope="col">要求说明</th><th scope="col">技能</th><th scope="col">重要程度</th><th scope="col">要求类型</th></tr></thead>
        <tbody>{requirements.map((requirement, index) => <tr key={requirement.id}>
          <th scope="row">
            <p>{index + 1}. {requirement.rawText}</p>
            {requirement.sourceQuote && requirement.sourceQuote.trim() !== requirement.rawText.trim() &&
              <p className="page-meta mt-2">岗位原文：“{requirement.sourceQuote}”</p>}
          </th>
          <td>{requirement.skillName}</td>
          <td>{requirement.weight} / 5</td>
          <td>{requirement.isRequired ? "必要要求" : "加分项"}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>;
}

function EnterpriseJobApplicationsLink({ jobId, enterpriseId }: { jobId: string; enterpriseId: string }) {
  const [canManage, setCanManage] = useState(false);
  useEffect(() => {
    let current = true;
    void api.listEnterprises().then(organizations => {
      if (current) setCanManage(organizations.some(org => org.id === enterpriseId && (org.role === "owner" || org.role === "hr")));
    }, () => { if (current) setCanManage(false); });
    return () => { current = false; };
  }, [enterpriseId]);
  return canManage ? <div className="card-actions mt-5"><Link className="btn" href={`/jobs/${jobId}/applications`}>查看投递</Link></div> : null;
}

export default function JobDetailView({
  id,
  initialResumeVersionId = "",
  initialProjectVersionIds = [],
  compareTo = "",
  sourceRequirement = "",
  discoveryBackHref = "/jobs",
  managementBackHref,
  recommendationBackHref,
  applicationBackHref,
}: {
  id: string;
  initialResumeVersionId?: string;
  initialProjectVersionIds?: string[];
  compareTo?: string;
  sourceRequirement?: string;
  discoveryBackHref?: string;
  managementBackHref?: string;
  recommendationBackHref?: string;
  applicationBackHref?: string;
}) {
  const { user, status } = useAuth();
  const [job, setJob] = useState<JobDetail | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (status === "loading") return;
    let current = true;
    setJob(null); setError("");
    api.getJob(id).then(value => { if (current) setJob(value); }).catch(reason => { if (current) setError(errorMessage(reason)); });
    return () => { current = false; };
  }, [id, revision, status, user?.id]);
  const backToManagement = managementBackHref && (user?.role === "enterprise" || user?.role === "admin");
  const backToRecommendation = recommendationBackHref && user?.role === "student";
  const backToApplication = applicationBackHref && user?.role === "student";
  const back = <Link className="btn-secondary btn-compact" href={backToManagement ? managementBackHref : backToApplication ? applicationBackHref : backToRecommendation ? recommendationBackHref : discoveryBackHref} tabIndex={backToApplication ? 0 : undefined}>
    {backToManagement ? "← 我的岗位" : backToApplication ? "← 求职工作台" : backToRecommendation ? "← 职业与岗位推荐" : "← 岗位发现"}
  </Link>;
  if (error) return <div className="space-y-6">{back}<ErrorNotice message={error} retry={() => setRevision(value => value + 1)} /></div>;
  if (!job) return <p className="py-12 text-center text-slate-500">正在加载岗位…</p>;
  const display = experienceJobCopy(job);
  return <div className="space-y-6">
    {back}
    <section className="panel"><div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-sm text-brand-primary">{CATEGORY_LABELS[job.category] ?? job.category} · {EMPLOYMENT_LABELS[job.employmentType] ?? job.employmentType}</p><h1 className="page-title job-detail-title mt-2">{displayJobTitle(job.title, job.id)}</h1><p className="mt-2 text-sm text-slate-500">{display.companyName} · {job.city || "城市未填写"}</p></div><span className="status-chip">{job.status === "published" ? (job.isDemo ? "体验岗位" : demoJobAlias(job.id) ? "已发布" : "招聘中") : job.status === "draft" ? "草稿" : "已关闭"}</span></div><p className="mt-5 whitespace-pre-wrap text-sm leading-7 text-slate-600 [overflow-wrap:anywhere]">{display.description || "暂无岗位描述"}</p>{user?.role === "enterprise" && job.enterpriseId && job.recordProvenance !== "test_fixture" && <EnterpriseJobApplicationsLink key={`${user.id}:${job.enterpriseId}`} jobId={job.id} enterpriseId={job.enterpriseId} />}</section>
    <ScenarioMaterials title={job.title} companyName={job.companyName} isDemo={job.isDemo} />
    <JobRequirements requirements={job.requirements} />
    {job.status === "published" && (!user || user.role === "student") && <AccessGate roles={["student"]}><MatchForm key={user?.id} job={job} initialResumeVersionId={initialResumeVersionId} initialProjectVersionIds={initialProjectVersionIds} compareTo={compareTo} sourceRequirement={sourceRequirement} /></AccessGate>}
    {job.status !== "published" && <p className="panel text-sm text-amber-700">该岗位尚未发布或已关闭，目前不能创建新的匹配任务。</p>}
  </div>;
}

// 传智杯56：岗位匹配表单的已有投递提示（无状态展示组件）。只有会话证明的状态才给具体
// 文案并复用 application-display 的共享口径；unknown 不渲染任何结论（绝不显示“未投递”）；
// error 显式且不阻断匹配，重试只读；撤回史如实呈现，不给重投/授权入口。
export function JobApplicationStatusNotice({ state, onRetry }: { state: JobApplicationStatusState; onRetry(): void }) {
  if (state.kind === "loading") return <p role="status" className="mt-3 text-xs text-slate-500">正在核对本岗位的已有投递…</p>;
  if (state.kind === "error") return <p role="alert" className="mt-3 text-xs leading-6 text-rose-700">本岗位投递状态读取失败：{state.message}。这不影响生成报告。<button type="button" className="btn-secondary btn-compact ml-1" onClick={onRetry}>重试读取</button></p>;
  if (state.kind === "unknown") return null;
  const anchor = `/applications#application-${encodeURIComponent(state.application.id)}`;
  if (state.kind === "withdrawn") return <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs leading-6 text-slate-600"><p>本岗位此前的投递{applicationStatusText(state.application.status)}。这里只说明该条撤回记录；其他投递可在求职工作台查看。生成新报告不受影响；再次分享仍须从报告页确认授权。</p><Link className="btn-secondary mt-2" href={anchor}>查看该条撤回记录 →</Link></div>;
  return <div className="mt-3 rounded-xl border border-brand-line bg-brand-surface p-3 text-sm text-brand-ink"><p className="font-semibold">本岗位已有进行中的投递：{applicationStatusText(state.application.status)}</p><p className="mt-1 text-xs leading-6">下一步：{applicationNextAction(state.application.status)}生成新报告不会替换该投递。</p><Link className="btn-secondary mt-2" href={anchor}>查看本岗位投递状态 →</Link></div>;
}

function MatchForm({
  job,
  initialResumeVersionId,
  initialProjectVersionIds,
  compareTo,
  sourceRequirement,
}: {
  job: JobDetail;
  initialResumeVersionId: string;
  initialProjectVersionIds: string[];
  compareTo: string;
  sourceRequirement: string;
}) {
  const router = useRouter();
  const [resumes, setResumes] = useState<ResumeHistory[]>([]);
  const [projects, setProjects] = useState<ProjectHistory[]>([]);
  const [resumeVersionId, setResumeVersionId] = useState("");
  const [projectVersionIds, setProjectVersionIds] = useState<string[]>([]);
  const [externalAiConsent, setExternalAiConsent] = useState(false);
  const [usePreviousReport, setUsePreviousReport] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const materialsInitialized = useRef(false);
  const matchSection = useRef<HTMLElement>(null);
  useEffect(() => {
    if (loading || !matchSection.current || window.location.hash !== "#job-match") return;
    // The job and its material pickers load after Next handles the URL fragment.
    matchSection.current.focus({ preventScroll: true });
    matchSection.current.scrollIntoView({ block: "start" });
  }, [loading]);
  const [revision, setRevision] = useState(0);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  // 传智杯56：投递状态读取与材料加载完全解耦——独立会话、独立错误与重试；
  // 状态读取失败只影响提示行，不重置材料、不阻断生成报告。
  const [applicationStatus, setApplicationStatus] = useState<JobApplicationStatusState>({ kind: "loading" });
  const statusSession = useMemo(() => createJobApplicationStatusSession({ api: { myApplications: async () => (await api.myApplications(1, 20, job.id)).items, errorMessage }, publish: setApplicationStatus }), [job.id]);
  useEffect(() => bindJobApplicationStatusLifecycle(statusSession, job.id, { page: window, document }), [statusSession, job.id]);
  useEffect(() => {
    let current = true;
    setLoading(true); setError("");
    Promise.all([api.listResumes(), api.listProjects()]).then(([r, p]) => {
      if (!current) return;
      setResumes(r); setProjects(p);
      if (!materialsInitialized.current) {
        const selection = resolveInitialMaterialSelection(
          r.flatMap(value => value.versions).filter(version => version.status === "completed").map(version => version.id),
          p.flatMap(value => value.versions).filter(version => version.status === "completed").map(version => version.id),
          initialResumeVersionId,
          initialProjectVersionIds,
        );
        setResumeVersionId(selection.resumeVersionId);
        setProjectVersionIds(selection.projectVersionIds);
        setUnavailable(unavailableRequestedMaterials(selection, initialResumeVersionId, initialProjectVersionIds));
        materialsInitialized.current = true;
      }
    }).catch(reason => { if (current) setError(errorMessage(reason)); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [initialProjectVersionIds, initialResumeVersionId, revision]);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting.current || !resumeVersionId) return;
    submitting.current = true; setBusy(true); setError("");
    try {
      const task = await api.createMatch({ jobId: job.id, resumeVersionId, projectVersionIds, externalAiConsent, usePreviousReport: externalAiConsent && usePreviousReport });
      if (!mounted.current) return;
      const requirement = job.requirements.find(item => item.id === sourceRequirement);
      router.push(matchTaskHref(task.taskId, compareTo, requirement?.id));
    }
    catch (reason) { if (mounted.current) setError(errorMessage(reason)); }
    finally { submitting.current = false; if (mounted.current) setBusy(false); }
  }
  return <section ref={matchSection} tabIndex={-1} id="job-match" className="match-form-area" aria-labelledby="match-title">
    <header><h2 id="match-title">看看我和这个岗位有多匹配</h2><p>报告只有你能看，投递时再确认。</p></header>
    <JobApplicationStatusNotice state={applicationStatus} onRetry={() => void statusSession.refresh(job.id)} />
    {error && <ErrorNotice message={error} retry={() => setRevision(value => value + 1)} />}
    {loading ? <p role="status">正在读取材料…</p> : <form className="match-form-sheet" onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend>这次用哪些材料</legend>
        {unavailable.length > 0 && <p role="status" className="rec-empty">上次选的{unavailable.join("、")}未载入，请核对版本。</p>}
        <div className="rec-stack">
          <ResumeVersionPicker compact resumes={resumes} selectedId={resumeVersionId} onChange={setResumeVersionId} returnJob={job.id} jobTitle={displayJobTitle(job.title, job.id)} />
          <ProjectVersionPicker compact projects={projects} selectedIds={projectVersionIds} onChange={setProjectVersionIds} />
        </div>
        <div className="match-form-actions">
          <div className="match-consent">
            <div className="match-mode" role="radiogroup" aria-labelledby="match-mode-label">
              <span id="match-mode-label" className="match-mode-label">分析方式</span>
              <label><input type="radio" name="match-mode" value="local" checked={!externalAiConsent} onChange={() => {
                setExternalAiConsent(false);
                setUsePreviousReport(false);
              }} /> 仅用站内规则</label>
              <label><input type="radio" name="match-mode" value="ai" checked={externalAiConsent} onChange={() => setExternalAiConsent(true)} /> 使用 DeepSeek 辅助解释</label>
            </div>
            {externalAiConsent ? <>
              <p className="match-mode-note">提交即同意将岗位要求、规则结论和脱敏证据片段发给 DeepSeek。</p>
              <details className="match-scope">
                <summary>查看发送范围</summary>
                <p>提交后，将向 DeepSeek 发送 {job.requirements.length} 项岗位要求、规则结论和每项最多 3 条脱敏证据片段。不发送原始文件、完整简历或原始图片。</p>
                <p>自动处理邮箱、手机号、身份证号、带姓名标签的姓名和可识别的密钥。自由文本可能漏识别，请先核对材料。</p>
                <p>没有可引用的证据、达到用量上限或模型不可用时，报告仅展示站内规则结果。</p>
              </details>
              <label className="match-history"><input type="checkbox" checked={usePreviousReport} onChange={event => setUsePreviousReport(event.target.checked)} /> 同时参考同岗位上份报告的脱敏解释、缺口和最多 2 条历史片段。历史材料不参与本轮评级或引用。</label>
            </> : <p className="match-mode-note">仅使用站内规则，不向外部 AI 发送任何内容。</p>}
          </div>
          <div className="match-submit"><button type="submit" className="btn" disabled={busy || !resumeVersionId}>{busy ? "正在创建任务…" : externalAiConsent ? "生成 AI 辅助报告" : "生成本地规则报告"}</button></div>
        </div>
      </fieldset>
    </form>}
    <PublicMatchExample />
  </section>;
}
