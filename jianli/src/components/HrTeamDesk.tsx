"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { bindApiSession, errorMessage, request } from "@/lib/api/client";
import { displayOrganizationName, identityLabel } from "@/lib/demo-display-identity.js";
import { useAuth } from "./AuthProvider";
import { ErrorNotice } from "./AccessGate";
import HrTeamPanel, { type TeamAction, type TeamData } from "./HrTeamPanel";

const headers = { "Content-Type": "application/json" };

async function teamRequest(accountId: string, signal: AbortSignal, action?: TeamAction) {
  const session = bindApiSession(accountId, "enterprise");
  const id = encodeURIComponent;
  let data: TeamData;
  if (!action) {
    data = await request<TeamData>("/enterprises/hr-team", { cache: "no-store", signal }, true, "json", session);
  } else if (action.kind === "invite") {
    data = await request<TeamData>(`/enterprises/${id(action.enterpriseId)}/hr-invitations`,
      { method: "POST", headers, body: JSON.stringify({ userId: action.userId }), signal }, true, "json", session);
  } else if (action.kind === "decision") {
    data = await request<TeamData>(`/enterprises/hr-invitations/${id(action.invitationId)}/decision`,
      { method: "POST", headers, body: JSON.stringify({ decision: action.decision }), signal }, true, "json", session);
  } else {
    data = await request<TeamData>(`/enterprises/${id(action.enterpriseId)}/hr-members/${id(action.membershipId)}/deactivate`,
      { method: "POST", headers, body: "{}", signal }, true, "json", session);
  }
  session.assertCurrent();
  if (data.accountId !== accountId) throw new Error("企业账号已变化，请刷新后核对。");
  const group = <T extends { enterpriseId: string; name: string }>(row: T) =>
    ({ ...row, name: displayOrganizationName(row.name, row.enterpriseId) });
  const person = <T extends { userId: string; displayName: string }>(row: T) =>
    ({ ...row, displayName: identityLabel(row.displayName, row.userId) || "未填写姓名" });
  return { accountId, invitations: data.invitations.map(group), joined: data.joined.map(group),
    owned: data.owned.map(row => ({ ...group(row), members: row.members.map(person), pending: row.pending.map(person) })) };
}

export default function HrTeamDesk() {
  const { user, reload } = useAuth();
  const accountId = user?.id;
  const [team, setTeam] = useState<TeamData>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const refreshing = useRef(false);
  const update = useCallback(async (action?: TeamAction, background = false) => {
    if (!background && refreshing.current) {
      active.current?.abort();
      active.current = null;
    }
    if (!accountId || active.current) return false;
    const controller = new AbortController();
    active.current = controller;
    refreshing.current = background;
    if (!background) setBusy(true);
    setError("");
    try {
      const result = await teamRequest(accountId,
        AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]), action);
      if (controller.signal.aborted) return false;
      if (document.visibilityState !== "visible") return false;
      setTeam(result);
      if (action?.kind === "decision" && action.decision === "accept") void reload();
      return true;
    } catch (reason) {
      if (!controller.signal.aborted) {
        setTeam(undefined);
        setError(action ? `请刷新核对操作结果，避免重复提交。${errorMessage(reason)}` : errorMessage(reason));
      }
      return false;
    } finally {
      if (active.current === controller) {
        active.current = null;
        refreshing.current = false;
        setBusy(false);
      }
    }
  }, [accountId, reload]);

  useEffect(() => {
    const hide = () => {
      setTeam(undefined);
      active.current?.abort();
      active.current = null;
    };
    const read = () => {
      if (document.visibilityState === "visible") void update();
      else hide();
    };
    read();
    document.addEventListener("visibilitychange", read);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", read);
    window.addEventListener("focus", read);
    return () => {
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", read);
      window.removeEventListener("focus", read);
      active.current?.abort();
      active.current = null;
    };
  }, [update]);

  // Do not disable or blur an input during a periodic access check. An explicit
  // user action takes precedence and writes always recheck the membership.
  const loaded = Boolean(team);
  useEffect(() => {
    if (!loaded) return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void update(undefined, true);
    }, 15_000);
    return () => window.clearInterval(interval);
  }, [loaded, update]);

  return <div className="mx-auto max-w-5xl space-y-4 py-5">
    <div className="flex items-center justify-end gap-4 text-sm">
      {team?.accountId === accountId && !!team?.joined.length && <Link className="btn-secondary" href="/recruitment" prefetch={false}>进入招聘工作台</Link>}
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => void update()}>刷新成员</button>
    </div>
    {error ? <ErrorNotice message={error} /> : team && team.accountId === accountId
      ? <HrTeamPanel team={team} busy={busy} onAction={update} />
      : <p role="status">正在核对成员和邀请…</p>}
  </div>;
}
