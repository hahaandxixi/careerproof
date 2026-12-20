"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage } from "@/lib/api/client";
import { departments, issueCode, joinCodes, stopCode, type Department, type JoinCode } from "@/lib/departments";
import JobAssignments from "./JobAssignments";
import styles from "./HrTeamPanel.module.css";

export type Member = {
  userId: string;
  membershipId: string;
  displayName: string;
  role: "owner" | "reviewer" | "hr";
  departmentName: string | null;
};

type Props = { members: Member[]; busy: boolean; refresh: () => void; deactivate: (id: string) => void };
const endTime = (value: string) => new Date(value).toLocaleString("zh-CN", {
  month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});

export default function HrTeamPanel({ members, busy, refresh, deactivate }: Props) {
  const hr = members.find(m => m.role === "hr");
  const [kind, setKind] = useState<"reviewer" | "hr">(hr ? "reviewer" : "hr");
  const role = hr ? "reviewer" : kind;
  const [name, setName] = useState("");
  const [limit, setLimit] = useState("5");
  const [hours, setHours] = useState("24");
  const [codes, setCodes] = useState<JoinCode[]>();
  const [options, setOptions] = useState<Department[]>([]);
  const [issued, setIssued] = useState<(JoinCode & { code: string }) | null>(null);
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const latest = useRef(0);
  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const [rows, groups] = await Promise.all([joinCodes(), departments()]);
      if (seq !== latest.current) return;
      const active = rows.filter(c => c.status === "active");
      setCodes(active);
      setOptions(groups);
      setIssued(current => active.some(c => c.id === current?.id) ? current : null);
    } catch (reason) {
      if (seq !== latest.current) return;
      setCodes(undefined);
      setIssued(null);
      setError(errorMessage(reason));
    }
  }, []);

  useEffect(() => {
    void load();
    const cancelLoad = () => { ++latest.current; };
    return cancelLoad;
  }, [load, members]);

  const locked = busy || working || !codes;
  const label = role === "hr" ? "HR" : name.trim();
  const replacing = codes?.find(c => c.role === role && c.departmentName === (role === "hr" ? null : label));

  async function change(event: FormEvent, existing?: JoinCode) {
    event.preventDefault();
    if (locked) return;
    if (existing && !window.confirm("停用后，其他人将无法使用这个码加入。已加入的成员不受影响。")) return;
    if (!existing && replacing && !window.confirm(`为${label}重新生成加入码？旧码将立即失效，已加入的成员不受影响。`)) return;
    setWorking(true);
    setIssued(null);
    setError("");
    setFeedback("");
    try {
      if (existing) {
        await stopCode(existing.id);
        setFeedback("已停用加入码。");
      } else {
        const created = await issueCode({
          role, departmentName: role === "hr" ? null : label,
          maxUses: role === "hr" ? 1 : Number(limit), validHours: Number(hours),
        });
        setIssued(created);
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      await load();
      setWorking(false);
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("已复制加入码。");
    } catch {
      setFeedback("请选中加入码手动复制。");
    }
  }

  return <>
    <section className={styles.sheet} aria-labelledby="invite-title">
      <h2 id="invite-title">生成加入码</h2>
      <p className={styles.meta}>同部门共用一个有效码。重新生成后旧码失效，已加入的成员不受影响。</p>
      <form className={styles.row} onSubmit={change}>
        <label>分工
          <select className="field" value={role} disabled={working}
            onChange={e => setKind(e.target.value === "hr" ? "hr" : "reviewer")}>
            <option value="hr" disabled={!!hr}>{hr ? "HR 已到岗" : "HR"}</option>
            <option value="reviewer">用人部门</option>
          </select>
        </label>
        {role === "reviewer" && <>
          <label className={styles.department}>部门名称
            <input className="field" list="department-names" placeholder="例如技术部" autoComplete="off"
              value={name} required maxLength={60} disabled={working} onChange={e => setName(e.target.value)} />
            <datalist id="department-names">{options.map(d => <option key={d.id} value={d.name} />)}</datalist>
          </label>
          <label>可加入人数
            <input className="field" type="number" min="1" max="500" required value={limit}
              disabled={working} onChange={e => setLimit(e.target.value)} />
          </label>
        </>}
        <label>有效期
          <select className="field" value={hours} disabled={working} onChange={e => setHours(e.target.value)}>
            <option value="1">1 小时</option><option value="24">1 天</option><option value="168">7 天</option>
          </select>
        </label>
        <button className="btn" disabled={locked || !label}>{replacing ? "重新生成" : "生成加入码"}</button>
      </form>
      <p className={styles.meta}>{role === "hr" ? "每家企业限一位 HR，负责安排面试、通知求职者。" : "一个部门可以共用一个码，成员只处理本部门的投递。"}</p>
      {issued && <div className={styles.result}>
        <p>{issued.departmentName ?? "HR"} · 加入码只在这里显示一次，请及时复制。</p>
        <div className={styles.line}>
          <code>{issued.code}</code>
          <button className="btn-secondary btn-compact" type="button" onClick={() => void copy(issued.code)}>复制加入码</button>
          <button type="button" onClick={() => { setIssued(null); setFeedback(""); }}>隐藏</button>
        </div>
      </div>}
      {feedback && <p role="status">{feedback}</p>}
      {error && <p role="alert" className="text-red-800">{error} <button type="button" onClick={() => { setError(""); void load(); refresh(); }}>刷新</button></p>}
      {codes?.map(c => <div key={c.id} className={styles.line}>
        <span>{c.departmentName ?? "HR"} · {c.usedCount}/{c.maxUses} 人已加入</span>
        <span className={styles.meta}>{endTime(c.expiresAt)} 失效</span>
        <button type="button" disabled={locked} onClick={e => void change(e, c)}>停用加入码</button>
      </div>)}
    </section>
    <section className={styles.sheet} aria-label="在职成员">
      <div className={styles.line}>
        <h2>团队成员 <span className={styles.meta}>{members.length} 人</span></h2>
        <button type="button" onClick={refresh} disabled={busy}>刷新成员</button>
      </div>
      {members.filter(member => member.role === "hr").length > 1 && <p role="alert">
        旧名单中有多名 HR。请只保留一人，新投递和约面才能交给 HR 处理。
      </p>}
      {members.map(m => <div key={m.membershipId} className={styles.line}>
        <strong>{m.displayName}</strong>
        <span className={styles.meta}>{m.role === "owner" ? "管理员" : m.role === "hr" ? "HR" : m.departmentName}</span>
        {m.role !== "owner" && <button type="button" disabled={busy || working} onClick={() => {
          if (window.confirm(`停用${m.displayName}的身份？该成员会立即失去访问权限，未完成的任务将交回。`)) deactivate(m.membershipId);
        }}>停用成员</button>}
      </div>)}
    </section>
    <JobAssignments key={options.map(o => o.id).join("-")} />
  </>;
}
