"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage, type CurrentUser } from "@/lib/api/client";
import { readWorkspace, saveWorkspace, type Workspace } from "@/lib/workspace";
import IdentityKeyReceipt from "./IdentityKeyReceipt";
import ReviewQueue from "./ReviewQueue";
import styles from "./EnterpriseWorkspace.module.css";

const roles = { owner: "管理员", hr: "HR", reviewer: "用人部门" };

function destination(role: Workspace["role"]) {
  return role === "hr" ? "/recruitment" : role === "owner" ? "/hr-team" : "/";
}

function enter(userId: string, workspace: Workspace, replace = false) {
  saveWorkspace(userId, workspace);
  const path = destination(workspace.role);
  if (replace) window.location.replace(path);
  else window.location.assign(path);
}

export function EnterpriseWorkspace({ user }: { user: CurrentUser }) {
  const [list, setList] = useState<Workspace[] | null>(null);
  const [current, setCurrent] = useState<Workspace | null>(null);
  const [failure, setFailure] = useState("");
  const [retry, setRetry] = useState(0);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [enrollment, setEnrollment] = useState<(Workspace & { identityKey: string }) | null>(null);
  const switching = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("switch") === "1";

  useEffect(() => {
    let live = true;
    setFailure("");
    setList(null);
    setCurrent(null);
    void api.listEnterprises().then(rows => {
      if (!live) return;
      const saved = readWorkspace(user.id);
      const selected = rows.find(r => r.id === saved?.id && r.role === saved.role)
        ?? (rows.length === 1 ? rows[0] : null);
      saveWorkspace(user.id, selected);
      if (!switching && selected && selected.role !== "reviewer") {
        enter(user.id, selected, true);
        return;
      }
      setList(rows);
      if (!switching) setCurrent(selected);
    }).catch(reason => {
      if (live) setFailure(errorMessage(reason));
    });
    return () => { live = false; };
  }, [user.id, switching, retry]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setMessage("");
    setBusy(true);
    try {
      if (!name.trim()) return setMessage("请填写企业名称");
      const result = await api.createEnterprise({ name: name.trim(), description: "", startAsHr: true });
      if (result.identityKey) {
        setEnrollment({ ...result, identityKey: result.identityKey });
        return;
      }
      enter(user.id, result);
    } catch (reason) {
      setMessage(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  if (enrollment) return <div className="centered-page">
    <IdentityKeyReceipt secret={enrollment.identityKey}
      title={`${enrollment.name} · ${enrollment.departmentName || roles[enrollment.role]}`}
      nextLabel="已保存，登录新身份" onContinue={() => window.location.assign("/login?next=%2Fjobs%2Fmanage")} />
  </div>;
  if (failure) return <div role="alert" className="panel">
    企业成员身份读取失败。{failure}
    <button type="button" className="btn-secondary ml-3" onClick={() => setRetry(i => i + 1)}>重试</button>
  </div>;
  if (!list) return <p role="status">正在读取企业身份…</p>;
  if (current?.role === "reviewer") return <ReviewQueue userId={user.id} workspace={current} />;

  return <div className={styles.wrap}>
    <header>
      <p className={styles.meta}>{user.displayName} · 企业账号</p>
      <h1 className="page-title">{switching ? "切换企业或身份" : list.length ? "选择企业" : "企业空间"}</h1>
    </header>
    <div className={styles.paper}>
      {!!list.length && <div className={styles.choices}>
        {list.map(w => <button key={w.id + w.role} type="button"
          className={styles.choice} disabled={busy} onClick={() => enter(user.id, w)}>
          <span><strong>{w.name}</strong><small>{w.departmentName || roles[w.role]} · {w.code}</small></span>
          <span aria-hidden="true">→</span>
        </button>)}
      </div>}
      <p className={styles.meta}>通过首位 HR 或管理员的邀请链接加入企业。企业编号用于识别企业，岗位分工决定谁负责该岗位。</p>
      {!!list.length && <a className="underline" href="/login?next=%2Fjobs%2Fmanage">重新登录其他企业身份</a>}
      <details className={styles.create} open={!list.length}>
        <summary>我是首位 HR，创建企业</summary>
        <form onSubmit={e => void submit(e)}>
          <label htmlFor="enterprise-name">企业名称</label>
          <div className={styles.row}>
            <input id="enterprise-name" className="field" value={name} required maxLength={200}
              onChange={e => setName(e.target.value)} disabled={busy} />
            <button className="btn-secondary" disabled={busy}>创建企业</button>
          </div>
          <p className={styles.meta}>创建后，你将以首位 HR 身份管理部门、邀请成员并负责招聘。</p>
        </form>
      </details>
      {message && <p role="alert" className="text-red-800">{message}</p>}
    </div>
  </div>;
}

export default EnterpriseWorkspace;
