import { request } from "@/lib/api/client";
import type { HrLevel } from "./recruitment";

export type StaffMember = {
  userId: string; displayName: string; role: "hr" | "reviewer";
  departmentId: string | null; departmentName: string | null;
};
export type Assignment = {
  jobId: string;
  enterpriseId: string;
  title: string;
  city?: string;
  employmentType?: string;
  status: string;
  departmentId: string | null;
  departmentName: string | null;
  hrId: string | null;
  staffingStatus?: import("@/lib/api/domain").JobSummary["staffingStatus"];
  version: number;
};
export type RequestState =
  | "queued" | "claimed" | "needs_update" | "invited" | "confirmed"
  | "reschedule" | "cancelled" | "revoked" | "completed";
export type RequestForm = {
  version: number;
  roundNumber: number;
  hrId?: string | null;
  format: "video" | "onsite" | "phone";
  durationMin: number;
  preferredSlots: string[];
  focusEvidenceIds: string[];
  internalNote: string;
  urgent: boolean;
};
export type TechnicalAxis = {
  requirementId: string; title: string; label: string; base: number | null;
};
export type RatingCard = {
  status: "pending" | "draft" | "submitted";
  interviewFinished?: boolean;
  reminderAvailableAt?: string | null;
  axes: { label: string; base: number | null; requirementId?: string; title?: string }[];
  scores: (number | null)[] | null;
  levels?: (HrLevel | null)[];
  note: string;
};
export type TeamRatings = { technical: RatingCard; hr: RatingCard };

export type RequestAction = {
  version: number;
  action: "claim" | "release" | "reassign" | "ask_update" | "update" | "invite" |
    "confirm" | "reschedule" | "decline" | "cancel" | "no_show" | "finish_interview" | "score" | "remind_score";
  hrId?: string;
  feedback?: string;
  preferredSlots?: string[];
  startsAt?: string;
  location?: string;
  candidateMessage?: string;
  scores?: (number | null)[];
  levels?: (HrLevel | null)[];
  submit?: boolean;
  ratingNote?: string;
};

export type MeetingRequest = Pick<RequestForm, "version" | "roundNumber" | "format" | "durationMin"> & {
  id: string;
  applicationId: string;
  jobId: string;
  jobTitle: string;
  status: RequestState;
  startsAt: string | null;
  location: string | null;
  candidateMessage?: string;
  createdAt: string;
  invitedAt?: string | null;
  confirmedAt?: string | null;
  cancellationReason?: "cancel" | "decline" | "no_show";
  suggestedAt?: string;
  // Only returned to authorized enterprise members.
  candidateName?: string;
  teamReview?: boolean;
  historyClaim?: boolean;
  interviewerId?: string;
  interviewerName?: string;
  departmentName?: string | null;
  assigneeHrId?: string | null;
  assigneeName?: string | null;
  preferredSlots?: string[];
  focusEvidenceIds?: string[];
  focusLabels?: string[];
  internalNote?: string;
  urgent?: boolean;
  feedback?: string;
  claimedAt?: string | null;
  overdue?: boolean;
  scores?: (number | null)[] | null;
  ratings?: TeamRatings | null;
  reminderAvailableAt?: string | null;
};
export type Stats = {
  total: number;
  queued: number;
  pendingSchedule: number;
  overdue: number;
  medianClaimMinutes: number | null;
  medianInviteMinutes: number | null;
  confirmed: number;
  firstPass: number;
};

function edit(body: unknown, method = "POST"): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export function draftRatingComment(applicationId: string, round: number, payload: {
  version: number; side: keyof TeamRatings; tags: string[]; externalAiConsent: true;
}) {
  return request<{ comment: string; model: string; taskId: string }>(
    "/applications/" + encodeURIComponent(applicationId) + "/rounds/" + round + "/rating-comment", edit(payload));
}
export function listRequests(applicationId?: string) {
  const query = applicationId ? "?applicationId=" + encodeURIComponent(applicationId) : "";
  return request<MeetingRequest[]>("/interview-requests" + query);
}
export function createRequest(applicationId: string, form: RequestForm) {
  return request<MeetingRequest>("/applications/" + encodeURIComponent(applicationId) + "/interview-requests", edit(form));
}
export function actRequest(id: string, payload: RequestAction) {
  return request<MeetingRequest | null>("/interview-requests/" + encodeURIComponent(id) + "/actions", edit(payload));
}
export function staff(enterpriseId: string) {
  return request<StaffMember[]>("/enterprises/" + encodeURIComponent(enterpriseId) + "/staff");
}
export function workspaceJobs() {
  return request<Assignment[]>("/workspace/jobs");
}
export function assignJob(jobId: string, payload: Pick<Assignment, "version" | "departmentId" | "hrId">) {
  return request<Assignment>("/workspace/jobs/" + encodeURIComponent(jobId), edit(payload, "PUT"));
}
export function requestStats() {
  return request<Stats>("/interview-requests/stats");
}
