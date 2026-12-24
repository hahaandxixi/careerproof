"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { EMPLOYMENT_LABELS } from "@/lib/api/domain";
import { readWorkspace } from "@/lib/workspace";
import { departments, type Department } from "@/lib/departments";
import { assignJob, workspaceJobs, type Assignment } from "@/lib/scheduling";
import { useAuth } from "./AuthProvider";
import styles from "./JobAssignments.module.css";

export default function JobAssignments({ showHeading = false }: { showHeading?: boolean } = {}) {
  const { user } = useAuth();
  const workspace = user?.role === "enterprise" ? readWorkspace(user.id) : null;
  const company = workspace?.role === "owner" || workspace?.role === "hr" ? workspace.id : null;
  const prefix = useId();
  const [groups, setGroups] = useState<Department[]>([]);
  const [jobs, setJobs] = useState<Assignment[]>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const latest = useRef(0);

  const load = useCallback(async (warning = "") => {
    if (!company) return;
    const seq = ++latest.current;
    setError(warning);
    setNotice("");
    setJobs(undefined);
    setDrafts({});
    try {
      const [list, rows] = await Promise.all([departments(), workspaceJobs()]);
      if (seq !== latest.current) return;
      setGroups(list);
      setJobs(rows.filter(row => row.enterpriseId === company));
    } catch (reason) {
      if (seq === latest.current) setError(reason instanceof Error ? reason.message : "读取岗位分工失败。");
    }
  }, [company]);
  useEffect(() => {
    void load();
    const cancelLoad = () => { ++latest.current; };
    return cancelLoad;
  }, [load]);

  const target = typeof window === "undefined" ? null : new URLSearchParams(window.location?.search).get("jobId");
  const located = useRef("");
  useEffect(() => {
    if (!target || located.current === target || !jobs?.some(row => row.jobId === target)) return;
    const select = document.getElementById(prefix + "-" + target + "-department");
    if (!select) return;
    select.scrollIntoView({ block: "center" });
    select.focus({ preventScroll: true });
    located.current = target;
  }, [jobs, prefix, target]);

  const titles = new Map<string, Assignment[]>();
  for (const job of jobs ?? []) {
    const title = job.title.trim();
    if (!titles.has(title)) titles.set(title, []);
    titles.get(title)!.push(job);
  }
  function jobLabel(job: Assignment) {
    const matches = titles.get(job.title.trim())!;
    if (matches.length === 1) return job.title;
    const location = (row: Assignment) => [row.city, row.employmentType && (EMPLOYMENT_LABELS[row.employmentType] ?? row.employmentType)]
      .filter(Boolean).join(" · ");
    const details = location(job);
    const label = details ? `${job.title} · ${details}` : job.title;
    const peers = matches.filter(row => row.jobId !== job.jobId && location(row) === details);
    if (!peers.length) return label;
    let length = 6;
    while (length < job.jobId.length && peers.some(row => row.jobId.slice(-length) === job.jobId.slice(-length))) length++;
    return `${label} · #${job.jobId.slice(-length)}`;
  }

  async function submit(job: Assignment, value: string) {
    if (saving || value === (job.departmentId ?? "")) return;
    const seq = latest.current;
    setSaving(job.jobId);
    setNotice("");
    setError("");
    try {
      const updated = await assignJob(job.jobId, { version: job.version, departmentId: value || null, hrId: job.hrId });
      if (seq !== latest.current) return;
      setJobs(rows => rows?.map(row => row.jobId === job.jobId ? updated : row));
      setDrafts(current => {
        const next = { ...current };
        delete next[job.jobId];
        return next;
      });
      setNotice(`已保存「${jobLabel(job)}」的分工。`);
    } catch (reason) {
      if (seq !== latest.current) return;
      if ([403, 404, 409].includes((reason as { status?: number })?.status ?? 0)) {
        await load("岗位分工或成员状态已更新，已重新读取最新分工，请核对后再保存。");
      } else {
        setError(reason instanceof Error ? reason.message : "未能保存分工，请重试。");
      }
    } finally {
      setSaving("");
    }
  }

  if (!company) return null;
  const pending = jobs?.filter(job => !job.departmentId && job.status !== "closed").length ?? 0;
  return <section className={styles.sheet} id="job-assignments" aria-label="岗位分工">
    <div className={styles.top}>
      <div>
        {showHeading && <h2>岗位分工</h2>}
        {pending > 0 && <strong className={styles.reminder} role="status">{pending} 个岗位未分配部门</strong>}
        {!!jobs?.length && <p>接收投递需有 HR 和本部门核验人。</p>}
      </div>
      <button type="button" className="btn-secondary btn-compact" disabled={!!saving} onClick={() => void load()}>刷新岗位</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="text-red-800">{error}</p>}
    {!jobs && !error && <p role="status">正在读取岗位…</p>}
    {jobs?.length === 0 && <p>HR 创建岗位后可分配部门。</p>}
    {jobs && jobs.length > 0 && groups.length === 0 && <p>请先由管理员为用人部门生成加入码。</p>}
    {jobs?.map(job => {
      const value = drafts[job.jobId] ?? job.departmentId ?? "";
      const dirty = value !== (job.departmentId ?? "");
      const paused = job.status === "published" && job.staffingStatus !== undefined && job.staffingStatus !== "ready";
      const id = prefix + "-" + job.jobId + "-department";
      return <form key={job.jobId} className={styles.job} data-current={target === job.jobId || undefined} data-dirty={dirty ? "true" : undefined}
        onSubmit={event => { event.preventDefault(); void submit(job, value); }}>
        <label htmlFor={id}>{jobLabel(job)}</label>
        <span id={id + "-status"} className={styles.status} data-pending={!job.departmentId && job.status !== "closed" || undefined}>
          {job.departmentName && (dirty || !groups.some(group => group.id === job.departmentId))
            ? `已分配给${job.departmentName}` : job.departmentId ? "已分配" : "未分配部门"}{dirty && " · 尚未保存"}
        </span>
        <select className="field" id={id} aria-describedby={id + "-status"} disabled={!!saving || !groups.length} value={value}
          onChange={event => {
            const selected = event.target.value;
            setDrafts(current => ({ ...current, [job.jobId]: selected }));
            setNotice("");
          }}>
          <option value="">未分配部门</option>
          {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select>
        <button type="submit" className={dirty ? "btn" : "btn-secondary"} disabled={!dirty || !!saving}>
          {saving === job.jobId ? "保存中…" : "保存分工"}
        </button>
        {!dirty && paused && <p>
          {job.staffingStatus === "missing_hr" ? "暂停接收新投递，请管理员邀请 HR。"
            : job.staffingStatus === "missing_reviewer" ? "暂停接收新投递，请管理员邀请本部门核验人。"
            : "选好部门并保存后才能接收投递。"}
          {workspace?.role === "owner" && job.staffingStatus !== "pending_assignment" &&
            <> <a className="action-link" href="/hr-team#invite">邀请成员</a></>}
        </p>}
        {dirty && job.departmentId && <p>保存后原部门将失去查看权限，这个岗位的投递需要重新认领。{!value && "取消分工也会暂停接收新投递。"}</p>}
      </form>;
    })}
  </section>;
}
