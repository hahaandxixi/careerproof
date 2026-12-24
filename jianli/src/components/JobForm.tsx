"use client";
import ConsentField from "./ConsentField";
import { displayOrganizationName } from "@/lib/demo-display-identity.js";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import { CATEGORY_LABELS, EMPLOYMENT_LABELS, type Enterprise, type JobDraftResult, type JobOptions, type RequirementInput } from "@/lib/api/domain";
import { ErrorNotice } from "./AccessGate";
import { useAuth } from "./AuthProvider";
import { departments, type Department } from "@/lib/departments";
import { readWorkspace } from "@/lib/workspace";
import { combineDraftRequirements, createDraftRequestGuard, currentDraftSource, quoteStillMatches, sourceSelectionRange } from "@/lib/job-draft";

export default function JobForm({ jobId, managementHref = "/jobs/mine" }: { jobId?: string; managementHref?: string }) {
  const router = useRouter();
  const { user } = useAuth();
  const [organizations, setOrganizations] = useState<Enterprise[]>([]);
  const [options, setOptions] = useState<JobOptions | null>(null);
  const [enterpriseId, setEnterpriseId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const [draftConsent, setDraftConsent] = useState(false);
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftError, setDraftError] = useState("");
  const draftRequests = useRef(createDraftRequestGuard());
  const [aiDraft, setAiDraft] = useState<JobDraftResult | null>(null);
  const [draftSource, setDraftSource] = useState("");
  const [selectedDraftRows, setSelectedDraftRows] = useState<number[]>([]);
  const [category, setCategory] = useState("software");
  const [city, setCity] = useState("不限");
  const [employmentType, setEmploymentType] = useState("internship");
  const [groups, setGroups] = useState<Department[]>([]);
  const [departmentId, setDepartmentId] = useState("");
  const [jobStatus, setJobStatus] = useState("draft");
  const [savedStatus, setSavedStatus] = useState("");
  const [staffing, setStaffing] = useState("");
  const [requirements, setRequirements] = useState<RequirementInput[]>([{ rawText: "", skillName: "", weight: 3, isRequired: true }]);
  const lastRequirementInput = useRef<HTMLInputElement>(null);
  const focusAddedRequirement = useRef(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const originalRequirements = useRef<RequirementInput[]>([]);
  const [lockedJobId, setLockedJobId] = useState<string>();
  const requirementsLocked = !!jobId && lockedJobId === jobId;
  const needsRequirementRestore = requirementsLocked && requirements !== originalRequirements.current;
  const [error, setError] = useState("");
  const [scopeProblem, setScopeProblem] = useState("");
  const errorSummary = useRef<HTMLDivElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const [revision, setRevision] = useState(0);
  const initializedFor = useRef<string | null>(null);

  useEffect(() => {
    const workspace = user?.role === "enterprise" && user?.id ? readWorkspace(user.id) : null;
    const loadKey = `${user?.id ?? ""}:${user?.role ?? ""}:${workspace?.id ?? ""}:${workspace?.role ?? ""}:${jobId ?? ""}`;
    if (initializedFor.current === loadKey) {
      // A save/validation error retry must not replace edits already in the form.
      setLoading(false);
      setError("");
      return;
    }
    const requestGuard = draftRequests.current;
    setLockedJobId(undefined);
    setDraftBusy(false);
    let current = true;
    setLoading(true); setError(""); setScopeProblem(""); setOptions(null);
    async function load() {
      let orgs: Enterprise[];
      if (user?.role === "enterprise") {
        if (workspace) {
          if (workspace.role !== "hr") {
            if (current) setScopeProblem("当前身份不是 HR，不能发布或编辑岗位。请切换到 HR 身份后再操作。");
            return;
          }
          orgs = [{ id: workspace.id, name: workspace.name, code: workspace.code, description: "", isVerified: false, role: "hr" }];
        } else {
          const list = await api.listEnterprises();
          const rows = Array.isArray(list) ? list : [];
          if (rows.length !== 1) {
            if (current) setScopeProblem(rows.length > 1
              ? "你有多个企业身份，请先选择当前 HR 身份。"
              : "尚未加入可管理的企业，请先通过邀请加入后再试。");
            return;
          }
          const sole = rows[0];
          if (!sole || sole.role !== "hr" || !sole.id) {
            if (current) setScopeProblem("当前身份不是 HR，不能发布或编辑岗位。请切换到 HR 身份后再操作。");
            return;
          }
          orgs = [sole];
        }
      } else {
        const list = await api.listEnterprises();
        orgs = Array.isArray(list) ? list : [];
      }
      const [choices, job] = await Promise.all([api.jobOptions(), jobId ? api.getJob(jobId) : Promise.resolve(null)]);
      if (!current) return;
      setDepartmentId("");
      setGroups([]);
      if (user?.role === "enterprise" && (!job || job.staffingStatus === "pending_assignment")) {
        void departments().then(rows => { if (current) setGroups(rows); }).catch(() => {
          if (current) setGroups([]);
        });
      }
      setOrganizations(orgs); setOptions(choices);
      setSavedStatus(job?.status ?? "");
      setStaffing(job?.staffingStatus ?? "");
      setEnterpriseId(user?.role === "enterprise" ? orgs[0]?.id ?? "" : (job?.enterpriseId ?? orgs[0]?.id ?? ""));
      if (job) {
        setTitle(job.title); setDescription(job.description); setCategory(job.category); setCity(job.city); setEmploymentType(job.employmentType); setJobStatus(job.status);
        const rows = job.requirements.map(({ rawText, skillName, weight, isRequired, sourceQuote, sourceStart, sourceEnd }) => ({ rawText, skillName, weight, isRequired, sourceQuote, sourceStart, sourceEnd }));
        setRequirements(rows); originalRequirements.current = rows;
      }
      initializedFor.current = loadKey;
    }
    void load().catch(reason => { if (current) setError(errorMessage(reason)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; requestGuard.invalidate(); };
  }, [jobId, revision, user?.id, user?.role]);

  useEffect(() => {
    if (!focusAddedRequirement.current) return;
    focusAddedRequirement.current = false;
    lastRequirementInput.current?.focus();
  }, [requirements.length]);

  async function generateDraft() {
    if (!draftConsent || description.trim().length < 20 || description.length > 6000) return;
    if (draftBusy) return;
    const ticket = draftRequests.current.start();
    setDraftBusy(true); setDraftError("");
    try {
      const result = await api.draftJobRequirements({ description, externalAiConsent: draftConsent });
      const source = currentDraftSource(draftRequests.current, ticket, result);
      if (source === null) return;
      setDescription(source); setAiDraft(result); setDraftSource(source);
      setSelectedDraftRows(result.requirements.map((_, index) => index));
    } catch (reason) { if (draftRequests.current.accepts(ticket)) setDraftError(errorMessage(reason)); }
    finally { if (draftRequests.current.isLatest(ticket)) setDraftBusy(false); }
  }
  function acceptDraft(mode: "append" | "replace") {
    if (!aiDraft || description !== draftSource || selectedDraftRows.length === 0) return;
    const existing = requirements.filter(r=>r.rawText.trim()||r.skillName.trim()).length;
    if (mode==="replace" && existing && !window.confirm(`将用选中的${selectedDraftRows.length}条草稿替换表单中现有${existing}条要求。现有编辑将被移除，是否继续？`)) return;
    try {
      setRequirements(combineDraftRequirements(requirements, aiDraft.requirements.filter((_,i)=>selectedDraftRows.includes(i)), mode));
      setAiDraft(null); setSelectedDraftRows([]); setDraftError("");
    } catch(reason) { setDraftError(errorMessage(reason)); }
  }
  function locateSource(start: number, end: number) {
    const range = sourceSelectionRange(description, start, end);
    if (!range) { setError("原文位置无效，请重新核对关联。"); return; }
    descriptionRef.current?.focus();
    descriptionRef.current?.setSelectionRange(...range);
  }
  function showSaveError(message: string) {
    setError(message);
    requestAnimationFrame(() => {
      errorSummary.current?.focus({ preventScroll: true });
      errorSummary.current?.scrollIntoView({ block: "nearest" });
    });
  }
  function restoreRequirements() {
    setRequirements(originalRequirements.current);
    setError("");
    requestAnimationFrame(() => saveButton.current?.focus());
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault(); if (submitting.current || needsRequirementRestore) return;
    setError("");
    if (requirements.some(row=>!quoteStillMatches(description,row))) {
      showSaveError(requirementsLocked
        ? "岗位描述中的原文与已锁定要求不一致，请核对岗位描述。"
        : "部分要求的原文关联已失效，请重新核对或取消原文关联。");
      return;
    }
    if (!enterpriseId || !title.trim() || !requirements.length || requirements.some(r => !r.rawText.trim() || !r.skillName.trim())) {
      showSaveError("请选择所属企业，填写岗位名称和至少一项完整的岗位要求。"); return;
    }
    if (jobStatus === "closed" && jobId && savedStatus !== "closed" &&
      !window.confirm(`确认关闭【${title.trim()}】？关闭后将停止接收新投递，原投递和固定报告保留。在办投递仍需跟进。`)) return;
    submitting.current = true; setBusy(true);
    // Keep the server's canonical source intact; JS trim has different Unicode rules.
    const fields = { ...(jobStatus === "published" && departmentId ? { departmentId } : {}), title: title.trim(), description, category, city: city.trim() || "不限", employmentType, status: jobStatus, requirements: requirements.map(r => ({ ...r, rawText: r.rawText.trim(), skillName: r.skillName.trim() })) };
    let navigating = false;
    try {
      const { requirements: updatedRequirements, ...metadata } = fields;
      const update = requirementsLocked || JSON.stringify(updatedRequirements) === JSON.stringify(originalRequirements.current) ? metadata : fields;
      const job = jobId ? await api.updateJob(jobId, update) : await api.createJob({ ...fields, enterpriseId, companyName: organizations.find(item => item.id === enterpriseId)?.name ?? "" });
      router.push(`/jobs/${job.id}`);
      router.refresh();
      navigating = true;
    } catch (reason) {
      if (jobId && reason instanceof ApiError && reason.code === 4095) {
        setLockedJobId(jobId);
        draftRequests.current.invalidate();
      }
      showSaveError(errorMessage(reason));
    }
    finally { if (!navigating) { submitting.current = false; setBusy(false); } }
  }
  function updateRequirement(index: number, patch: Partial<RequirementInput>) {
    setRequirements(value => value.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  if (loading) return <p className="py-12 text-center text-slate-500">正在加载企业与岗位配置…</p>;
  const header = <div className="flex flex-wrap items-start justify-between gap-3">
    <div><Link className="btn-secondary btn-compact" href={managementHref}>← 我的岗位</Link><h1 className="page-title mt-2">{jobId ? "编辑岗位" : "发布岗位"}</h1></div>
    {user?.role === "enterprise" && <Link className="btn-secondary btn-compact" href="/?switch=1">切换企业或身份</Link>}
  </div>;
  if (scopeProblem) return <div className="space-y-6">
    {header}
    <div className="panel space-y-3">
      <p className="text-sm leading-6 text-slate-600">{scopeProblem}</p>
    </div>
  </div>;
  if (!options) return <div className="space-y-6">
    {header}
    <ErrorNotice message={error} retry={() => setRevision(value => value + 1)} />
  </div>;
  return <div className="space-y-6">
    {header}
    <form onSubmit={submit} className="space-y-6">
      <fieldset disabled={busy || !organizations.length} className="space-y-6">
        <div className="panel grid gap-4 sm:grid-cols-2">
          {user?.role === "enterprise"
            ? <label className="form-label">所属企业<input className="field mt-1" readOnly value={displayOrganizationName(organizations[0]?.name ?? "", enterpriseId)} /></label>
            : <label className="form-label">所属企业<select className="field mt-1" required disabled={!!jobId} value={enterpriseId} onChange={e => setEnterpriseId(e.target.value)}><option value="">请选择</option>{organizations.map(org => <option key={org.id} value={org.id}>{displayOrganizationName(org.name, org.id)}{org.isVerified ? " · 已认证" : " · 未认证"}</option>)}</select></label>}
          <label className="form-label">岗位名称<input className="field mt-1" required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></label>
          <label className="form-label">岗位方向<select className="field mt-1" value={category} onChange={e => setCategory(e.target.value)}>{Object.entries(CATEGORY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="form-label">工作城市<input className="field mt-1" maxLength={100} value={city} onChange={e => setCity(e.target.value)} placeholder="如：杭州 / 远程" /></label>
          <label className="form-label">工作类型<select className="field mt-1" value={employmentType} onChange={e => setEmploymentType(e.target.value)}>{Object.entries(EMPLOYMENT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="form-label">岗位状态<select className="field mt-1" value={jobStatus} onChange={e => setJobStatus(e.target.value)}><option value="draft">保存草稿</option><option value="published">公开发布</option><option value="closed">关闭</option></select></label>
          {jobStatus === "published" && savedStatus !== "published" && groups.length > 0 &&
            <label className="form-label">负责部门<select className="field mt-1" value={departmentId} onChange={e => setDepartmentId(e.target.value)}>
              <option value="">稍后分工</option>
              {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
            </select></label>}
          {jobStatus === "published" && !departmentId && staffing !== "ready" && <p className="text-sm text-amber-800 sm:col-span-2">
            {!jobId || staffing === "pending_assignment" ? "未分工时暂不接收投递，可在岗位分工中补选部门。"
              : "人员尚未到位。请管理员补齐 HR 和本部门核验人，再接收新投递。"}
          </p>}
          {jobId && jobStatus === "closed" && <p className="text-sm text-amber-800 sm:col-span-2">
            关闭后不再接收新投递，已有投递仍需跟进。{" "}
            <Link className="action-link" href={`/recruitment?jobId=${encodeURIComponent(jobId)}#preview`}>查看团队在办投递</Link>
          </p>}
          <label className="form-label sm:col-span-2">岗位描述<textarea ref={descriptionRef} className="field job-description-field mt-1" rows={5} maxLength={20000} value={description} onChange={e => {draftRequests.current.sourceChanged(); setDescription(e.target.value);}} /><span className="mt-1 block text-sm text-slate-600">{description.length} 字{!requirementsLocked && " · AI 提取要求支持20–6000字"}</span></label>
        </div>
        {!requirementsLocked && <details className="rounded-xl border border-slate-200 bg-white px-4"><summary className="cursor-pointer py-3 text-base font-medium text-brand-hover">从岗位描述提取要求</summary><div className="space-y-4 pb-4">
          <ConsentField title="岗位要求提取授权" checked={draftConsent} onChange={setDraftConsent}>
            <p>同意将当前岗位描述发送给配置的模型，提取岗位要求。生成草稿不会自动保存或发布岗位。</p>
          </ConsentField>
          <p className="text-sm text-slate-600">将岗位描述发给 AI，可能产生费用。</p>
          <button type="button" className="btn-secondary" disabled={draftBusy || !draftConsent || description.trim().length < 20 || description.length > 6000} onClick={generateDraft}>{draftBusy ? "正在提取…" : aiDraft ? "重新提取要求" : "提取要求草稿"}</button>
          {!draftBusy && (description.trim().length<20 || description.length>6000) && <p className="text-sm text-slate-600">{description.trim().length<20 ? "请先填写至少20字的岗位描述。" : "岗位描述超过6000字，请精简后再提取。"}</p>}
          {draftError && <p className="text-sm text-rose-700">{draftError}</p>}
          {aiDraft && <div className="space-y-3 border-t border-slate-200 pt-4"><p className="text-sm text-slate-600">待确认草稿 · {aiDraft.requirements.length}条</p>
            {description !== draftSource && <p className="text-sm text-amber-800">岗位描述已修改。旧草稿仅供参考，请重新提取后再采纳。</p>}
            {aiDraft.requirements.map((row,index)=><div key={index} className="space-y-2 rounded-lg bg-slate-50 p-3">
              <div className="flex items-center justify-between"><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={selectedDraftRows.includes(index)} onChange={e=>setSelectedDraftRows(v=>e.target.checked?[...v,index]:v.filter(i=>i!==index))}/>要求{index+1}</label><button type="button" className="text-sm text-rose-700" onClick={()=>{setAiDraft(v=>v?{...v,requirements:v.requirements.filter((_,i)=>i!==index)}:v);setSelectedDraftRows(v=>v.filter(i=>i!==index).map(i=>i>index?i-1:i));}}>移除草稿</button></div>
              <label className="block text-sm">要求说明<input className="field mt-1" maxLength={2000} value={row.rawText} onChange={e=>setAiDraft(v=>v?{...v,requirements:v.requirements.map((r,i)=>i===index?{...r,rawText:e.target.value}:r)}:v)}/></label>
              <div className="grid gap-3 sm:grid-cols-3"><label className="text-sm">技能<input className="field mt-1" maxLength={100} value={row.skillName} onChange={e=>setAiDraft(v=>v?{...v,requirements:v.requirements.map((r,i)=>i===index?{...r,skillName:e.target.value}:r)}:v)}/></label><label className="text-sm">重要程度<select className="field mt-1" value={row.weight} onChange={e=>setAiDraft(v=>v?{...v,requirements:v.requirements.map((r,i)=>i===index?{...r,weight:Number(e.target.value)}:r)}:v)}>{[1,2,3,4,5].map(n=><option key={n} value={n}>{n}/5</option>)}</select></label><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={row.isRequired} onChange={e=>setAiDraft(v=>v?{...v,requirements:v.requirements.map((r,i)=>i===index?{...r,isRequired:e.target.checked}:r)}:v)}/>必要要求</label></div>
              <details className="text-sm"><summary className="cursor-pointer text-brand-hover">原文依据与建议</summary><p className="mt-2">{row.sourceQuote}</p>{row.evidenceRequest&&<p>{row.evidenceRequest}</p>}{row.verificationQuestion&&<p>{row.verificationQuestion}</p>}<button type="button" disabled={description!==draftSource} className="btn-secondary btn-compact" onClick={()=>locateSource(row.sourceStart,row.sourceEnd)}>定位原文</button></details>
            </div>)}
            <div className="flex flex-wrap gap-3"><button type="button" className="btn-secondary" disabled={description!==draftSource||!selectedDraftRows.length} onClick={()=>acceptDraft("append")}>追加选中要求</button><button type="button" className="btn-secondary" disabled={description!==draftSource||!selectedDraftRows.length} onClick={()=>acceptDraft("replace")}>替换表单要求…</button></div>
          </div>}
        </div></details>}
        <div className="panel space-y-4">
          <h2 className="section-title">岗位要求</h2>{!requirementsLocked && <p className="text-sm leading-6 text-slate-500">可自填技能。暂不支持的技能不计零分。</p>}
          <div ref={errorSummary} tabIndex={-1} hidden={!error && !requirementsLocked} className="scroll-mt-28">
            {error ? <ErrorNotice message={error} /> : requirementsLocked && <p className="text-sm text-slate-600">岗位要求已锁定。</p>}
            {needsRequirementRestore && <button type="button" className="btn-secondary btn-compact mt-2" onClick={restoreRequirements}>还原岗位要求</button>}
          </div>
          <datalist id="job-skills">{options.skills.filter(skill => skill.category === category || skill.category === "other").map(skill => <option key={skill.name} value={skill.name} />)}</datalist>
          {requirements.map((row, index) => <div key={index} role="group" aria-labelledby={`job-requirement-${index}`} className="space-y-3 rounded-lg bg-slate-50 p-3 sm:p-4">
            <div className="flex items-center justify-between"><span id={`job-requirement-${index}`} className="text-sm font-medium">要求 {index + 1}</span>{!requirementsLocked && <button type="button" aria-label={`删除要求 ${index + 1}${row.skillName ? ` · ${row.skillName}` : ""}`} className="text-sm text-rose-600" onClick={() => setRequirements(value => value.filter((_, i) => i !== index))}>删除</button>}</div>
            <label className="form-label block">要求说明<input ref={index === requirements.length - 1 ? lastRequirementInput : undefined} className="field mt-1" required readOnly={requirementsLocked} maxLength={2000} value={row.rawText} onChange={e => updateRequirement(index, { rawText: e.target.value })} placeholder="如：能用 Excel 进行数据整理和分析" /></label>
            <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_8rem_auto]">
              <label className="form-label">技能名称<input className="field mt-1" list="job-skills" required readOnly={requirementsLocked} maxLength={100} value={row.skillName} onChange={e => updateRequirement(index, { skillName: e.target.value })} placeholder="如：Excel" /></label>
              <label className="form-label">重要程度<select className="field mt-1" disabled={requirementsLocked} value={row.weight} onChange={e => updateRequirement(index, { weight: Number(e.target.value) })}>{[1, 2, 3, 4, 5].map(weight => <option key={weight} value={weight}>{weight} / 5</option>)}</select></label>
              <label className="flex items-center gap-2 py-3 text-sm"><input type="checkbox" disabled={requirementsLocked} checked={row.isRequired} onChange={e => updateRequirement(index, { isRequired: e.target.checked })} />必要要求</label>
            </div>
            {row.sourceQuote && <div className="rounded-lg bg-brand-surface p-3 text-xs leading-6 text-brand-ink"><p>关联岗位原文：“{row.sourceQuote}”</p><div className="mt-1 flex gap-4"><button type="button" className="btn-secondary btn-compact" onClick={() => locateSource(row.sourceStart ?? 0, row.sourceEnd ?? 0)}>定位原文</button>{!requirementsLocked && <button type="button" className="btn-quiet btn-compact" onClick={() => updateRequirement(index, { sourceQuote: null, sourceStart: null, sourceEnd: null })}>取消原文关联，改为人工要求</button>}</div></div>}
          </div>)}
          {!requirementsLocked && <button type="button" className="btn-secondary" disabled={requirements.length >= 50} onClick={() => {
            focusAddedRequirement.current = true;
            setRequirements(value => [...value, { rawText: "", skillName: "", weight: 3, isRequired: true }]);
          }}>添加要求</button>}
        </div>
        <button ref={saveButton} className="btn" disabled={busy || !organizations.length || needsRequirementRestore}>{busy ? "保存中…" : jobId ? "保存修改" : jobStatus === "published" ? "发布岗位" : "保存岗位"}</button>
      </fieldset>
    </form>
  </div>;
}
