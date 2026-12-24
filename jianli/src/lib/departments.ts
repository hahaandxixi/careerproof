import { bindApiSession, request } from "@/lib/api/client";
import type { Workspace } from "@/lib/workspace";

export type Department = { id: string; name: string };
export type CodeSettings = {
  role: "hr" | "reviewer";
  departmentName: string | null;
  validHours: number;
};
export type JoinCode = Omit<CodeSettings, "validHours"> & {
  id: string;
  departmentId: string | null;
  usedCount: number;
  maxUses: number;
  expiresAt: string;
  revokedAt: string | null;
  status: "active" | "expired" | "revoked" | "full" | "paused";
};
export type ReviewTicket = {
  coverage?: number;
  analysisState?: string;
  applicationId: string;
  candidateName?: string;
  jobId: string;
  jobTitle: string;
  departmentName: string;
  submittedAt: string;
  version: number;
  state: "available" | "mine";
  completed?: boolean;
};

/** Only compare assigned submissions against the same job's current requirements. */
export function rankedTickets(source: ReviewTicket[], top: number) {
  const active = source.filter(row => !row.completed);
  const pending = active.filter(row => !Number.isFinite(row.coverage));
  const rows = active.filter(row => Number.isFinite(row.coverage));
  rows.sort((a, b) => b.coverage! - a.coverage!
    || a.submittedAt.localeCompare(b.submittedAt)
    || a.applicationId.localeCompare(b.applicationId));
  return [...(top > 0 ? rows.slice(0, top) : rows), ...pending];
}

function post<T>(url: string, data: object, binding?: ReturnType<typeof bindApiSession>) {
  return request<T>(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data), cache: "no-store",
  }, true, "json", binding);
}

type JoinPreview = Pick<Workspace, "name" | "role" | "departmentName">;

export function confirmJoin(preview: JoinPreview) {
  const name = preview.name?.trim().replace(/\s+/g, " ");
  const department = preview.departmentName?.trim().replace(/\s+/g, " ");
  const role = preview.role === "hr" && !department ? "HR" : preview.role === "reviewer" ? department : "";
  if (!name || !role) throw new Error("无法核对企业和身份，请联系管理员重新邀请。");
  return window.confirm(`你将以【${role}】身份加入【${name}】，确认加入？`);
}

export function invitationLink(code: string, path: "/login" | "/register" = "/login") {
  return `${window.location.origin}${path}#invite=${encodeURIComponent(code)}`;
}

export async function joinTeam(code: string, userId: string) {
  const binding = bindApiSession(userId, "enterprise");
  const preview = await post<JoinPreview>("/enterprises/join/preview", { code }, binding);
  if (!confirmJoin(preview)) return null;
  return post<Workspace & { identityKey?: string | null }>("/enterprises/join", { code }, binding);
}
export function joinCodes() {
  return request<JoinCode[]>("/enterprises/join-codes", { cache: "no-store" });
}
export function issueCode(settings: CodeSettings) {
  return post<JoinCode & { code: string }>("/enterprises/join-codes", settings);
}
export function stopCode(id: string) {
  return post<JoinCode>(`/enterprises/join-codes/${encodeURIComponent(id)}/revoke`, {});
}
export function departments() {
  return request<Department[]>("/enterprises/departments", { cache: "no-store" });
}
export function reviewTickets(jobId?: string) {
  const path = jobId ? `/workspace/reviews?jobId=${encodeURIComponent(jobId)}` : "/workspace/reviews";
  return request<ReviewTicket[]>(path, { cache: "no-store" });
}
export function claimReview(applicationId: string, version: number) {
  return post<ReviewTicket>(`/workspace/reviews/${encodeURIComponent(applicationId)}/claim`, { version });
}
export function transferReview(applicationId: string, version: number, reviewerId: string) {
  return post<{ transferred: boolean }>(`/workspace/reviews/${encodeURIComponent(applicationId)}/transfer`, { version, reviewerId });
}
