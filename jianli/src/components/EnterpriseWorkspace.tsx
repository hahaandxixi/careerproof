"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage, request, type CurrentUser } from "@/lib/api/client";
import { joinTeam } from "@/lib/departments";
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
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [choices, setChoices] = useState<Workspace[] | null>(null);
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

  async function submit(event: FormEvent, create: boolean) {
    event.preventDefault();
    if (busy) return;
    setMessage("");
    setBusy(true);
    try {
      if (create && !name.trim()) return setMessage("请填写企业名称");
      const value = code.trim().toUpperCase();
      if (!create && !value) return setMessage("请输入加入码");
      if (!create && value.length === 8) {
        const rows = await request<Workspace[]>("/enterprises/resolve", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: value }),
        });
        if (rows.length === 1) enter(user.id, rows[0]);
        else if (rows.length > 1) setChoices(rows);
        else setMessage("该编号与已登录身份不匹配。");
        return;
      }
      const result = create
        ? await api.createEnterprise({ name: name.trim(), description: "" })
        : await joinTeam(value);
      if (!result) return;
      setCode("");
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
  if (current?.role === "reviewer") return <div className={styles.reviewer}>
    <p className={styles.meta}>{current.name} · {current.departmentName || "用人部门"}</p>
    <ReviewQueue userId={user.id} workspace={current} />
  </div>;

  return <div className={styles.wrap}>
    <header>
      <p className={styles.meta}>{user.displayName} · 企业账号</p>
      <h1 className="page-title">{switching ? "切换企业或身份" : list.length ? "选择企业" : "加入企业或创建企业"}</h1>
    </header>
    <div className={styles.paper}>
      {!!(choices ?? list).length && <div className={styles.choices}>
        {(choices ?? list).map(w => <button key={w.id + w.role} type="button"
          className={styles.choice} disabled={busy} onClick={() => enter(user.id, w)}>
          <span><strong>{w.name}</strong><small>{w.departmentName || roles[w.role]} · {w.code}</small></span>
          <span aria-hidden="true">→</span>
        </button>)}
      </div>}
      <form onSubmit={e => void submit(e, false)}>
        <label htmlFor="join-code">加入码</label>
        <div className={styles.row}>
          <input id="join-code" data-sensitive className="field" placeholder="粘贴管理员发给你的加入码" maxLength={64}
            required autoComplete="off" spellCheck={false} value={code} disabled={busy}
            onChange={e => { setCode(e.target.value); setChoices(null); }} />
          <button className="btn" disabled={busy}>{busy ? "正在核对…" : code.trim().length === 8 ? "进入工作台" : "核对加入信息"}</button>
        </div>
        <p className={styles.meta}>同一企业只能加入一个部门。{list.length > 0 && <>切换已有身份，请<a className="underline" href="/login?next=%2Fjobs%2Fmanage">用对应密钥登录</a>。</>}</p>
      </form>
      <details className={styles.create} open={!list.length}>
        <summary>我是管理员，创建企业</summary>
        <form onSubmit={e => void submit(e, true)}>
          <label htmlFor="enterprise-name">企业名称</label>
          <div className={styles.row}>
            <input id="enterprise-name" className="field" value={name} required maxLength={200}
              onChange={e => setName(e.target.value)} disabled={busy} />
            <button className="btn-secondary" disabled={busy}>创建企业</button>
          </div>
          <p className={styles.meta}>管理员负责发加入码和分配部门，不能查看求职材料。</p>
        </form>
      </details>
      {message && <p role="alert" className="text-red-800">{message}</p>}
    </div>
  </div>;
}

export default EnterpriseWorkspace;
