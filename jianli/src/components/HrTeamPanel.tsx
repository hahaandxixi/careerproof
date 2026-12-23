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

type Props = { enterpriseName: string; members: Member[]; busy: boolean; refresh: () => void; deactivate: (id: string, displayName: string) => void };
type View = "team" | "invite" | "codes";

function readView(): View {
  if (typeof window === "undefined") return "team";
  const hash = window.location.hash;
  return hash === "#invite" ? "invite" : hash === "#codes" ? "codes" : "team";
}

const endTime = (value: string) => new Date(value).toLocaleString("zh-CN", {
  month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});

export default function HrTeamPanel({ enterpriseName, members, busy, refresh, deactivate }: Props) {
  const [kind, setKind] = useState<"reviewer" | "hr">("hr");
  const hrCount = members.filter(member => member.role === "hr").length;
  const hasReviewer = members.some(member => member.role === "reviewer" && member.departmentName);
  const role = hrCount ? kind : "hr";
  const [name, setName] = useState("");
  const [limit, setLimit] = useState("5");
  const [hrLimit, setHrLimit] = useState("1");
  const [hours, setHours] = useState("24");
  const [codes, setCodes] = useState<JoinCode[]>();
  const [options, setOptions] = useState<Department[]>([]);
  const [issued, setIssued] = useState<(JoinCode & { code: string }) | null>(null);
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [view, setView] = useState<View>("team");
  const latest = useRef(0);
  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const [rows, groups] = await Promise.all([joinCodes(), departments()]);
      if (seq !== latest.current) return;
      const active = rows.filter(c => c.status === "active");
      setCodes(rows);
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

  useEffect(() => {
    const sync = () => {
      setView(readView());
      setIssued(null);
      setFeedback("");
    };
    sync();
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  const locked = busy || working || !codes;
  const label = role === "hr" ? "HR" : name.trim();
  const activeCodes = codes?.filter(c => c.status === "active");
  const pausedCodes = codes?.filter(c => c.status === "paused");
  const pastCodes = codes?.filter(c => c.status !== "active" && c.status !== "paused");
  const replacing = activeCodes?.find(c => c.role === role && c.departmentName === (role === "hr" ? null : label));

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
          maxUses: role === "hr" ? Number(hrLimit) : Number(limit), validHours: Number(hours),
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
    <h1 className="page-title">{view === "team" ? "团队成员与分工" : "成员邀请"}</h1>
    {view !== "team" && <nav className={styles.invitationTabs} aria-label="成员邀请">
      <a href="#invite" aria-current={view === "invite" ? "page" : undefined}>新建邀请</a>
      <a href="#codes" aria-current={view === "codes" ? "page" : undefined}>已有邀请{activeCodes && ` · ${activeCodes.length} 个有效`}</a>
    </nav>}
    {feedback && <p role="status" className={styles.notice}>{feedback}</p>}
    {error && <p role="alert" className={styles.error}>{error} <button type="button" className={styles.textButton}
      onClick={() => { setError(""); void load(); refresh(); }}>刷新</button></p>}
    {view === "team" && <div className={styles.team}>
      <section className={styles.sheet} id="members" aria-labelledby="team-title">
        <div className={styles.head}>
          <h2 id="team-title">成员 <span className={styles.meta}>· {members.length} 人</span></h2>
          <button type="button" className="btn-secondary btn-compact" onClick={refresh} disabled={busy}>刷新成员</button>
        </div>
        {(!hrCount || !hasReviewer) && <p className={styles.notice}>
          {hrCount ? "还缺用人部门的核验人。" : "HR 加入后才能邀请用人部门。"}{" "}
          <a className={styles.linkAction} href="#invite"
            data-guide={activeCodes && !activeCodes.some(c => c.role === (hrCount ? "reviewer" : "hr"))
              ? hrCount && !options.length ? "department" : "invite" : undefined}
            onClick={() => setKind(hrCount ? "reviewer" : "hr")}>
            {hrCount ? "邀请核验人" : "邀请 HR"}
          </a>
        </p>}
        {members.map(m => {
          if (m.role === "owner") return <div key={m.membershipId} className={styles.line}>
            <strong>{m.displayName}</strong>
            <span className={styles.meta}>管理员 · 成员与分工</span>
          </div>;
          const hr = m.role === "hr";
          const role = hr ? "HR" : m.departmentName || "用人部门";
          const last = hr ? hrCount === 1 : !members.some(other =>
            other.role === "reviewer" && other.departmentName === m.departmentName && other.membershipId !== m.membershipId
          );
          const handover = hr
            ? "岗位将解除与该成员的关联。请安排其他 HR 认领待办、跟进面试与反馈。"
            : "进行中的投递将交回部门待办，请安排同部门成员认领并接手面试。";
          const impact = `停用后，该成员立即失去访问权限，未提交的评分草稿将被清除。${handover}`;
          return <details key={m.membershipId} name="member-management" className={styles.management}>
            <summary className={styles.line}>
              <strong>{m.displayName}</strong>
              <span className={styles.meta}>{role} · {hr ? "岗位、约面与反馈" : "核验与评分"}</span>
              <span className={styles.manage}>管理</span>
            </summary>
            <div className={styles.warning}>
              {last && <p>这是{hr ? "最后一名 HR" : "本部门最后一名核验人"}。紧急停用将暂停{hr ? "全部" : "本部门"}岗位的新投递。{" "}
                <a className={styles.linkAction} href="#invite" onClick={() => {
                  setKind(m.role === "hr" ? "hr" : "reviewer");
                  setName(m.departmentName ?? "");
                }}>先邀请替补</a>
              </p>}
              <p>{impact}</p>
              <button type="button" className="btn-danger-quiet" disabled={busy || working} onClick={() => {
                if (window.confirm(`确认停用【${m.displayName}】在【${enterpriseName}】的${role}身份？\n${impact}`)) deactivate(m.membershipId, m.displayName);
              }}>{`停用 ${m.displayName}`}</button>
            </div>
          </details>;
        })}
      </section>
      <JobAssignments key={[...options.map(o => o.id), ...members.map(m => m.membershipId)].join("-")} showHeading />
    </div>}
    {view === "invite" && <section className={styles.sheet} id="invite" aria-label="新建邀请">
      {!codes && !error && <p role="status" className={styles.meta}>正在读取邀请信息…</p>}
      {!hrCount && <p className={styles.notice}>HR 加入后才能邀请用人部门。{" "}
        <button type="button" className={styles.textButton} onClick={refresh} disabled={busy}>刷新成员</button>
      </p>}
      <form className={styles.row} onSubmit={change}>
        <label>分工
          <select className="field" value={role} disabled={working}
            onChange={e => setKind(e.target.value === "hr" ? "hr" : "reviewer")}>
            <option value="hr">HR</option>
            <option value="reviewer" disabled={!hrCount}>用人部门</option>
          </select>
        </label>
        {role === "reviewer" && <label className={styles.department}>部门名称
          <input className="field" list="department-names" data-guide={codes && !options.length && !name.trim() ? "department" : undefined} placeholder="例如技术部" autoComplete="off"
            value={name} required maxLength={60} disabled={working} onChange={e => setName(e.target.value)} />
          <datalist id="department-names">{options.map(d => <option key={d.id} value={d.name} />)}</datalist>
        </label>}
        <label>可加入人数
          <input className="field" type="number" min="1" max="500" required
            value={role === "hr" ? hrLimit : limit} disabled={working}
            onChange={e => role === "hr" ? setHrLimit(e.target.value) : setLimit(e.target.value)} />
        </label>
        <label>有效期
          <select className="field" value={hours} disabled={working} onChange={e => setHours(e.target.value)}>
            <option value="1">1 小时</option><option value="24">1 天</option><option value="168">7 天</option>
          </select>
        </label>
        <button className="btn" data-guide={!issued && !replacing && (role === "hr" ? !hrCount : !hasReviewer) ? "invite" : undefined} disabled={locked || !label}>{replacing ? "重新生成" : "生成加入码"}</button>
      </form>
      <p className={styles.meta}>{role === "hr" ? "可邀请多名 HR，默认 1 人。" : "同部门共用一个码，只处理本部门的投递。"}</p>
      {replacing && <p className={styles.notice}>重新生成后旧码立即失效，已加入的成员不受影响。</p>}
      {issued && <div className={styles.result} role="status">
        <p>{issued.departmentName ?? "HR"} · 加入码只在这里显示一次，请及时复制。</p>
        <div className={styles.line}>
          <code data-sensitive>{issued.code}</code>
          <button className="btn-secondary btn-compact" type="button" onClick={() => void copy(issued.code)}>复制加入码</button>
          <button type="button" className={styles.danger} onClick={() => { setIssued(null); setFeedback(""); }}>隐藏</button>
        </div>
      </div>}
    </section>}
    {view === "codes" && <section className={styles.sheet} id="codes" aria-labelledby="codes-title">
      <h2 id="codes-title" className="sr-only">已有加入码</h2>
      {(!!activeCodes?.length || !!pausedCodes?.length) && <p className={styles.meta}>停用后不能再用此码加入，现有成员不受影响。</p>}
      {!codes && !error && <p role="status" className={styles.meta}>正在读取加入码…</p>}
      {activeCodes?.length === 0 && !pausedCodes?.length && <div className={styles.empty}>
        <p>暂无有效的加入码。</p>
        <a className={styles.linkAction} href="/hr-team#invite">去邀请成员</a>
      </div>}
      {pausedCodes?.map(c => <div key={c.id} className={styles.line}>
        <strong>{c.departmentName} · 暂停使用</strong>
        <span className={styles.meta}>HR 加入后可继续使用，有效期至 {endTime(c.expiresAt)}</span>
        <button type="button" className={styles.danger} disabled={locked} onClick={e => void change(e, c)}>停用加入码</button>
      </div>)}
      {activeCodes?.map(c => <div key={c.id} className={styles.line}>
        <span><strong>{c.departmentName ?? "HR"}</strong> · {c.usedCount}/{c.maxUses} 人已加入</span>
        <span className={styles.meta}>{endTime(c.expiresAt)} 失效</span>
        <button type="button" className={styles.danger} disabled={locked} onClick={e => void change(e, c)}>停用加入码</button>
      </div>)}
      {pastCodes && pastCodes.length > 0 && <details className={styles.history}>
        <summary>历史邀请 · {pastCodes.length}</summary>
        {pastCodes.map(c => <div key={c.id} className={styles.line}>
          <span><strong>{c.departmentName ?? "HR"}</strong> · {c.usedCount}/{c.maxUses} 人已加入</span>
          <span className={styles.meta}>{c.status === "expired" ? "已到期" : c.status === "full" ? "人数已满" : "已停用"}</span>
          <span className={styles.meta}>{c.revokedAt ? "停用于 " + endTime(c.revokedAt) : "有效期至 " + endTime(c.expiresAt)}</span>
        </div>)}
      </details>}
    </section>}
  </>;
}
