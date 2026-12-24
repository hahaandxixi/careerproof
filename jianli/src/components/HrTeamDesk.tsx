"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, bindApiSession, errorMessage, request } from "@/lib/api/client";
import { displayOrganizationName, identityLabel } from "@/lib/demo-display-identity.js";
import { readWorkspace, saveWorkspace, type Workspace } from "@/lib/workspace";
import { useAuth } from "./AuthProvider";
import { ErrorNotice } from "./AccessGate";
import JobAssignments from "./JobAssignments";
import HrTeamPanel, { type Member } from "./HrTeamPanel";

type Roster = { accountId: string; owned: { enterpriseId: string; members: Member[] }[] };
type Page = { userId: string; workspace: Workspace | null; canManage: boolean; members: Member[] };

export default function HrTeamDesk() {
  const { user } = useAuth();
  const accountId = user?.id;
  const [data, setData] = useState<Page>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);

  const update = useCallback(async (remove?: { company: string; member: string; displayName: string }, background = false) => {
    if (!accountId) return;
    if (active.current) {
      if (!remove) return;
      active.current.abort();
    }
    const controller = new AbortController();
    active.current = controller;
    if (!background) setBusy(true);
    setError("");
    try {
      const session = bindApiSession(accountId, "enterprise");
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const rows = await api.listEnterprises();
      signal.throwIfAborted();
      session.assertCurrent();
      const saved = readWorkspace(accountId);
      const workspace = rows.find(r => r.id === saved?.id && r.role === saved.role)
        ?? (rows.length === 1 ? rows[0] : null);
      const canManage = workspace?.role === "owner" || (workspace?.role === "hr" && workspace.canManageTeam === true);
      if (remove && (!canManage || workspace.id !== remove.company)) {
        throw new Error("企业身份已变化，请刷新。");
      }
      saveWorkspace(accountId, workspace);
      let members: Member[] = [];
      if (canManage) {
        let result: Roster;
        if (remove) {
          const path = `/enterprises/${encodeURIComponent(remove.company)}/hr-members/${encodeURIComponent(remove.member)}/deactivate`;
          try {
            result = await request<Roster>(path, { method: "POST", signal }, true, "json", session);
          } catch (reason) {
            if (!(reason instanceof ApiError && reason.status === 409 && reason.code === 4097)) throw reason;
            controller.signal.throwIfAborted();
            session.assertCurrent();
            if (!window.confirm(`${reason.message}\n\n确认紧急停用【${remove.displayName}】？`)) return;
            session.assertCurrent();
            result = await request<Roster>(`${path}?confirmLastMember=true`, {
              method: "POST", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
            }, true, "json", session);
          }
        } else {
          result = await request<Roster>("/enterprises/hr-team", { cache: "no-store", signal }, true, "json", session);
        }
        controller.signal.throwIfAborted();
        const org = result.owned.find(item => item.enterpriseId === workspace.id);
        if (!org || result.accountId !== accountId) throw new Error("企业身份已变化，请刷新。");
        members = org.members.map(m => ({ ...m, displayName: identityLabel(m.displayName, m.userId) || "未填写姓名" }));
      }
      if (document.visibilityState === "visible") setData({ userId: accountId, workspace, canManage, members });
    } catch (reason) {
      if (!controller.signal.aborted) {
        setData(undefined);
        setError(errorMessage(reason));
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [accountId]);

  useEffect(() => {
    const hide = () => {
      active.current?.abort();
      active.current = null;
      setData(undefined);
    };
    const check = () => {
      if (document.visibilityState === "visible") void update();
      else hide();
    };
    check();
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", check);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void update(undefined, true);
    }, 30_000);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", check);
      active.current?.abort();
      active.current = null;
    };
  }, [update]);

  if (error) return <ErrorNotice message={error} retry={() => void update()} />;
  if (!data || data.userId !== accountId) return <p role="status">正在确认企业身份…</p>;
  const { workspace, canManage, members } = data;
  if (!workspace) return <Link className="btn" href="/?switch=1">进入企业空间</Link>;
  if (workspace.role === "reviewer") return <Link className="btn" href="/">查看部门待办</Link>;
  return <div className="mx-auto max-w-6xl space-y-6 py-5">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <p className="text-sm text-slate-600">{displayOrganizationName(workspace.name, workspace.id)}</p>
        {!canManage && <h1 className="page-title mt-1">岗位分工</h1>}
      </div>
    </header>
    {canManage ?
      <HrTeamPanel key={workspace.id} accountId={accountId} enterpriseName={workspace.name} members={members} busy={busy}
        refresh={() => void update()} deactivate={(member, displayName) => void update({ company: workspace.id, member, displayName })} />
      : <JobAssignments />}
  </div>;
}
