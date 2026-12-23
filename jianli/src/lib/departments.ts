import { request } from "@/lib/api/client";
import type { Workspace } from "@/lib/workspace";

export type Department = { id: string; name: string };
export type CodeSettings = {
  role: "hr" | "reviewer";
  departmentName: string | null;
  maxUses: number;
  validHours: number;
};
export type JoinCode = Omit<CodeSettings, "validHours"> & {
  id: string;
  departmentId: string | null;
  usedCount: number;
  expiresAt: string;
  revokedAt: string | null;
  status: "active" | "expired" | "revoked" | "full" | "paused";
};
export type ReviewTicket = {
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

function post<T>(url: string, data: object) {
  return request<T>(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data), cache: "no-store",
  });
}

type JoinPreview = Pick<Workspace, "name" | "role" | "departmentName">;

export function confirmJoin(preview: JoinPreview) {
  const name = preview.name?.trim().replace(/\s+/g, " ");
  const department = preview.departmentName?.trim().replace(/\s+/g, " ");
  const role = preview.role === "hr" && !department ? "HR" : preview.role === "reviewer" ? department : "";
  if (!name || !role) throw new Error("暂时无法核对企业和身份，请重新输入加入码。");
  return window.confirm(`你将以【${role}】身份加入【${name}】，确认加入？`);
}

export async function joinTeam(code: string) {
  const preview = await post<JoinPreview>("/enterprises/join/preview", { code });
  if (!confirmJoin(preview)) return null;
  return post<Workspace & { identityKey?: string | null }>("/enterprises/join", { code });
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
