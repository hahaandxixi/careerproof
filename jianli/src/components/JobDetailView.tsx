"use client";
import ConsentField from "./ConsentField";
import { matchedJob } from "@/lib/matching-funnel";

import { experienceJobCopy, demoJobAlias, displayMaterialTitle, displayJobTitle, jobScenario } from "@/lib/demo-display-identity.js";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, type ResumeHistory, type ProjectHistory } from "@/lib/api/client";
import { CATEGORY_LABELS, EMPLOYMENT_LABELS, type JobDetail } from "@/lib/api/domain";
import { applicationNextAction, applicationStatusText, RESULT_LABELS } from "@/lib/application-display";
import { bindJobApplicationStatusLifecycle, createJobApplicationStatusSession, type JobApplicationStatusState } from "@/lib/job-application-status";
import { workbenchMaterials } from "@/lib/applicant-workbench";
import { resolveInitialMaterialSelection, unavailableRequestedMaterials } from "@/lib/recommendation-selection";
import { matchTaskHref } from "@/lib/task-navigation";
import { useAuth } from "./AuthProvider";
import AccessGate, { ErrorNotice } from "./AccessGate";
import ProjectVersionPicker from "./ProjectVersionPicker";
import ResumeVersionPicker from "./ResumeVersionPicker";
import ScenarioMaterials from "./ScenarioMaterials";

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

export function JobFocus({ description, requirements }: { description: string; requirements: JobDetail["requirements"] }) {
  const skills = [...new Set(requirements.map(item => item.skillName).filter(Boolean))].slice(0, 3);
  const text = description.trim();
  const lead = text.split(/\r?\n|(?<=[。！？])/u)[0].trim();
  const intro = lead.length > 88 ? lead.slice(0, 88) + "…" : lead;
  return <div className="job-focus">
    {intro && <p className="job-focus-intro">{intro}</p>}
    <details>
      <summary>
        <span>岗位要求 · {requirements.length} 项</span>
        {skills.length > 0 && <span>{skills.join("、")}</span>}
        <span className="job-focus-open">查看原文与权重</span>
        <span className="job-focus-close">收起</span>
      </summary>
      {text && <p className="whitespace-pre-wrap">{text}</p>}
      <JobRequirements requirements={requirements} />
    </details>
  </div>;
}

function EnterpriseJobApplicationsLink({ jobId, enterpriseId, staffing }: {
  jobId: string; enterpriseId: string; staffing?: JobDetail["staffingStatus"];
}) {
  const [canManage, setCanManage] = useState(false);
  useEffect(() => {
    let current = true;
    void api.listEnterprises().then(organizations => {
      if (current) setCanManage(organizations.some(org => org.id === enterpriseId && (org.role === "owner" || org.role === "hr")));
    }, () => { if (current) setCanManage(false); });
    return () => { current = false; };
  }, [enterpriseId]);
  if (!canManage) return null;
  return <div className="card-actions mt-5">
    {staffing && staffing !== "ready" && <Link className="btn" href={`/jobs/mine?jobId=${encodeURIComponent(jobId)}#assignments`}>
      {staffing === "pending_assignment" ? "待分工 · 指定用人部门" : "查看岗位分工"}
    </Link>}
    <Link className="btn-secondary" href={`/jobs/${jobId}/applications`}>查看投递</Link>
  </div>;
}

export default function JobDetailView({
  id,
  initialResumeVersionId = "",
  initialProjectVersionIds = [],
  compareTo = "",
  sourceRequirement = "",
  discoveryBackHref = "/jobs",
  managementBackHref,
  reviewTab,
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
  reviewTab?: "available" | "mine" | "rating" | "interviews";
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
  const back = reviewTab && user?.role === "enterprise"
    ? <Link className="btn-secondary btn-compact" href={`/jobs/${encodeURIComponent(id)}/applications#${reviewTab}`}>← {reviewTab === "interviews" ? "面试安排" : reviewTab === "rating" ? "面试评分" : "候选人核验"}</Link>
    : <Link className="btn-secondary btn-compact" href={backToManagement ? managementBackHref : backToApplication ? applicationBackHref : backToRecommendation ? recommendationBackHref : discoveryBackHref} tabIndex={backToApplication ? 0 : undefined}>
    {backToManagement ? "← 我的岗位" : backToApplication ? "← 求职工作台" : backToRecommendation ? "← 职业与岗位推荐" : "← 岗位发现"}
  </Link>;
  if (error) return <div className="space-y-6">{back}<ErrorNotice message={error} retry={() => setRevision(value => value + 1)} />{!backToManagement && <Link className="action-link" href="/jobs">查看在招岗位</Link>}</div>;
  if (!job) return <p className="py-12 text-center text-slate-500">正在加载岗位…</p>;
  const display = experienceJobCopy(job);
  const matching = job.status === "published" && user?.role === "student";
  const paused = job.status === "published" && job.staffingStatus !== undefined && job.staffingStatus !== "ready";
  const scenario = jobScenario(job.title, job.id);
  const examples = <ScenarioMaterials title={job.title} companyName={job.companyName} isDemo={job.isDemo} />;
  return <div className={matching ? "job-match-page" : "space-y-6"}>
    {back}
    <section className="panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-brand-primary">{CATEGORY_LABELS[job.category] ?? job.category} · {EMPLOYMENT_LABELS[job.employmentType] ?? job.employmentType}</p>
          <h1 className="page-title job-detail-title mt-2">{displayJobTitle(job.title, job.id)}</h1>
          {scenario && <span className="status-chip job-scenario">项目场景 · {scenario}</span>}
          <p className="mt-2 text-sm text-slate-500">{display.companyName} · {job.city || "城市未填写"}</p>
        </div>
        <span className="status-chip">{paused ? "暂停接收投递" : job.status === "published" ? (job.isDemo ? "体验岗位" : demoJobAlias(job.id) ? "已发布" : "招聘中") : job.status === "draft" ? "草稿" : "已关闭"}</span>
      </div>
      {paused && !backToManagement && <p className="mt-2 text-sm text-amber-800">
        岗位暂停接收投递。 <Link className="action-link" href={`/jobs?category=${encodeURIComponent(job.category)}`}>查看相似在招岗位</Link>
      </p>}
      {matching
        ? <JobFocus description={display.description || ""} requirements={job.requirements} />
        : <p className="mt-5 whitespace-pre-wrap text-sm leading-7 text-slate-600 [overflow-wrap:anywhere]">{display.description || "暂无岗位描述"}</p>}
      {user?.role === "enterprise" && job.enterpriseId && job.recordProvenance !== "test_fixture" &&
        <EnterpriseJobApplicationsLink key={`${user.id}:${job.enterpriseId}`} jobId={job.id} enterpriseId={job.enterpriseId} staffing={paused ? job.staffingStatus : undefined} />}
    </section>
    {!matching && <>{examples}<JobRequirements requirements={job.requirements} /></>}
    {job.status === "published" && (!user || matching) && <AccessGate roles={["student"]}>
      <MatchForm key={`${user?.id}:${job.id}`} job={job} initialResumeVersionId={initialResumeVersionId} initialProjectVersionIds={initialProjectVersionIds} compareTo={compareTo} sourceRequirement={sourceRequirement} />
    </AccessGate>}
    {matching && examples}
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
  if (state.kind === "active" && state.application.result) {
    return <div className="mt-3 rounded-xl border border-brand-line bg-brand-surface p-3 text-sm text-brand-ink">
      <p className="font-semibold">{RESULT_LABELS[state.application.result]}</p>
      <p className="mt-1 text-xs leading-6">生成新报告不会替换之前的投递。</p>
      <Link className="btn-secondary mt-2" href={anchor}>查看招聘结果 →</Link>
    </div>;
  }
  if (state.kind === "withdrawn") return <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs leading-6 text-slate-600"><p>上次投递{applicationStatusText(state.application.status)}。再次投递需重新授权。</p><Link className="btn-secondary mt-2" href={anchor}>查看该条撤回记录 →</Link></div>;
  return <div className="mt-3 rounded-xl border border-brand-line bg-brand-surface p-3 text-sm text-brand-ink"><p className="font-semibold">{applicationStatusText(state.application.status)}</p><p className="mt-1 text-xs leading-6">下一步：{applicationNextAction(state.application.status)}生成新报告不会替换该投递。</p><Link className="btn-secondary mt-2" href={anchor}>查看投递 →</Link></div>;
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
  const [privateResume, setPrivateResume] = useState("");
  const [privateProjects, setPrivateProjects] = useState<string[]>([]);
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
  const [allowAi, setAllowAi] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [screenAi, setScreenAi] = useState(false);
  function clearSharing() {
    setSharing(false);
    setScreenAi(false);
    setAllowAi(false);
  }
  async function sendResume() {
    if (!sharing || submitting.current || !resumeVersionId) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const item = await api.submitResume(job.id, job.requirements.map(row => row.id), resumeVersionId, projectVersionIds, screenAi);
      if (mounted.current) router.push("/applications#application-" + item.id);
    } catch (reason) {
      if (mounted.current) {
        setError(errorMessage(reason));
        void statusSession.refresh(job.id);
      }
    } finally {
      submitting.current = false;
      if (mounted.current) { clearSharing(); setBusy(false); }
    }
  }
  const statusSession = useMemo(() => createJobApplicationStatusSession({ api: { myApplications: async () => (await api.myApplications(1, 20, job.id)).items, errorMessage }, publish: setApplicationStatus }), [job.id]);
  useEffect(() => bindJobApplicationStatusLifecycle(statusSession, job.id, { page: window, document }), [statusSession, job.id]);
  useEffect(() => {
    let current = true;
    setLoading(true); setError("");
    Promise.all([api.listResumes(), api.listProjects()]).then(([r, p]) => {
      if (!current) return;
      setResumes(r); setProjects(p);
      if (!materialsInitialized.current) {
        const selection = !initialResumeVersionId && !initialProjectVersionIds.length
          ? workbenchMaterials(r, p)
          : resolveInitialMaterialSelection(
            r.filter(row => !row.isArchived).flatMap(row => row.versions).filter(v => v.status === "completed").map(v => v.id),
            p.filter(row => !row.isArchived).flatMap(row => row.versions).filter(v => v.status === "completed").map(v => v.id),
            initialResumeVersionId,
            initialProjectVersionIds,
          );
        setPrivateResume(selection.resumeVersionId);
        setPrivateProjects(selection.projectVersionIds);
        setResumeVersionId(workbenchMaterials(r, []).resumeVersionId);
        setProjectVersionIds([]);
        matchedJob(job.id, [selection.resumeVersionId, ...selection.projectVersionIds]);
        setUnavailable(unavailableRequestedMaterials(selection, initialResumeVersionId, initialProjectVersionIds));
        materialsInitialized.current = true;
      }
    }).catch(reason => { if (current) setError(errorMessage(reason)); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [job.id, initialProjectVersionIds, initialResumeVersionId, revision]);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (sharing || submitting.current || !privateResume) return;
    if (event.currentTarget && !event.currentTarget.querySelector("details[open] .match-submit")) return;
    submitting.current = true; setBusy(true); setError("");
    // Consent belongs only to this request, even when its response is lost.
    setAllowAi(false);
    try {
      const task = await api.createMatch({
        jobId: job.id,
        resumeVersionId: privateResume,
        projectVersionIds: privateProjects,
        externalAiConsent: allowAi,
        usePreviousReport: false,
      });
      if (!mounted.current) return;
      if (!task?.taskId) throw new Error("任务创建响应缺少任务编号，请重试。");
      const requirement = job.requirements.find(item => item.id === sourceRequirement);
      router.push(matchTaskHref(task.taskId, compareTo, requirement?.id, { openReport: true }));
    }
    catch (reason) { if (mounted.current) setError(errorMessage(reason)); }
    finally { submitting.current = false; if (mounted.current) setBusy(false); }
  }
  return <section ref={matchSection} tabIndex={-1} id="job-match" className="match-form-area" aria-labelledby="match-title">
    <header><h2 id="match-title">选择投递材料</h2></header>
    <JobApplicationStatusNotice state={applicationStatus} onRetry={() => void statusSession.refresh(job.id)} />
    {error && <ErrorNotice message={error} retry={() => setRevision(value => value + 1)} />}
    {loading ? <p role="status">正在读取材料…</p> : <form className="match-form-sheet" onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend className="sr-only">这次用哪些材料</legend>

        <div className="rec-stack">
          <ResumeVersionPicker compact resumes={resumes} selectedId={resumeVersionId} onChange={id => { clearSharing(); setResumeVersionId(id); }} returnJob={job.id} jobTitle={displayJobTitle(job.title, job.id)} projectVersionIds={projectVersionIds} />
          <ProjectVersionPicker compact projects={projects} selectedIds={projectVersionIds} onChange={ids => { clearSharing(); setProjectVersionIds(ids); }} />
        </div>
        {applicationStatus.kind !== "active" && (!job.staffingStatus || job.staffingStatus === "ready") && job.requirements.length > 0 && !job.isDemo &&
          <div className="mt-4 space-y-3">
            {sharing && <div className="space-y-3 rounded-xl border border-brand-line bg-brand-surface p-4 text-sm leading-6">
              <strong>{job.companyName} · {job.title}</strong>
              <p>简历 1 份 · 作品 {projectVersionIds.length} 份</p>
              <ul>{[...resumes, ...projects].flatMap(row => row.versions
                .filter(v => v.id === resumeVersionId || projectVersionIds.includes(v.id))
                .map(v => <li key={v.id}>{displayMaterialTitle("title" in row ? row.title : row.name, v.id)} · 第 {v.versionNumber} 版</li>))}</ul>
              <p>负责初筛的部门成员和通过后负责约面的 HR 可查看本次简历{projectVersionIds.length ? "及所选作品的文字预览" : ""}、下载简历。撤回后停止访问，已下载副本无法收回。</p>
              <ConsentField title="允许 DeepSeek 核对简历与岗位" checked={screenAi} onChange={setScreenAi}>
                <p>发送脱敏简历文字和岗位要求，可能产生费用。脱敏可能遗漏个人信息。不勾选由企业人工核对。</p>
              </ConsentField>
            </div>}
            <div className="flex flex-wrap items-center gap-3">
              {sharing ? <>
                <button className="btn" type="button" disabled={busy} onClick={sendResume}>{busy ? "正在投递…" : "确认授权并投递"}</button>
                <button className="btn-secondary" type="button" onClick={clearSharing}>取消</button>
              </> : <><button type="button" className="btn" disabled={!resumeVersionId || busy} onClick={() => {setAllowAi(false); setSharing(true);}}>投递简历</button>
                <span className="text-sm text-slate-600">作品选填，无需匹配报告</span></>}
            </div>
          </div>}
        {!sharing && <details className="mt-4"><summary className="action-link cursor-pointer">个人匹配报告</summary>
        {unavailable.length > 0 && <p role="status" className="rec-empty">上次选的{unavailable.join("、")}未载入，请核对版本。</p>}
        <div className="rec-stack">
          <ResumeVersionPicker compact resumes={resumes} selectedId={privateResume}
            onChange={id => { setAllowAi(false); setPrivateResume(id); }} returnJob={job.id}
            jobTitle={displayJobTitle(job.title, job.id)} projectVersionIds={privateProjects} />
          <ProjectVersionPicker compact limitId="private-project-limit" projects={projects} selectedIds={privateProjects}
            onChange={ids => { setAllowAi(false); setPrivateProjects(ids); }} />
        </div>
        <div className="match-form-actions">
          <div className="match-consent">
            {privateResume && privateProjects.length > 0 ? <>
              <ConsentField title="AI 分析授权" checked={allowAi} onChange={setAllowAi} describedBy="match-sending-note">
                <p>本次由 DeepSeek 逐项核对岗位要求。发送岗位要求、站内判断、简历相关语句，以及每项最多 3 段项目或参考材料，含文件路径与行号。</p>
                <p>不发送原文件、图片或历史报告。自动脱敏可能遗漏个人信息，请先核对材料。</p>
                <p>相同内容可复用已保存的结果。AI 不可用或引用无法核实时，该项显示站内判断。</p>
              </ConsentField>
              <p className="match-mode-note" id="match-sending-note">{allowAi
                ? "将相关片段发给 DeepSeek，可能产生费用。"
                : "不勾选只在站内匹配，不外发。"}</p>
            </> : <p className="match-mode-note">先在站内核对材料，不发送给外部 AI。</p>}
          </div>
          <div className="match-submit"><button type="submit" className="btn" disabled={busy || !privateResume}>{busy ? "正在创建任务…" : allowAi ? "确认发送并生成报告" : "生成岗位匹配报告"}</button></div>
        </div></details>}
      </fieldset>
    </form>}
  </section>;
}
