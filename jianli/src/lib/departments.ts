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
  status: "active" | "expired" | "revoked" | "full";
};
export type ReviewTicket = {
  applicationId: string;
  jobId: string;
  jobTitle: string;
  departmentName: string;
  submittedAt: string;
  version: number;
  state: "available" | "mine";
};

function post<T>(url: string, data: object) {
  return request<T>(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data), cache: "no-store",
  });
}

export function joinTeam(code: string) {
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
export function reviewTickets() {
  return request<ReviewTicket[]>("/workspace/reviews", { cache: "no-store" });
}
export function claimReview(applicationId: string, version: number) {
  return post<ReviewTicket>(`/workspace/reviews/${encodeURIComponent(applicationId)}/claim`, { version });
}
export function transferReview(applicationId: string, version: number, reviewerId: string) {
  return post<{ transferred: boolean }>(`/workspace/reviews/${encodeURIComponent(applicationId)}/transfer`, { version, reviewerId });
}
