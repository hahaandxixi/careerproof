import type { InterviewSession } from "./api/domain";
import { skillEvidenceReturnHref } from "./report-navigation";

type Requirement = Pick<InterviewSession, "reportId" | "requirementId">;
export type PracticeLinkContext = Requirement & { jobId: string; from: string };

// Only reconstitute the existing skill navigation state. Never pass an arbitrary
// redirect, answer, material text or consent flag through a practice link.
export function validatedSkillOrigin(value: string | undefined | null, target: Requirement): string | null {
  if (!value?.startsWith("/skills?") || value.length > 2048 || value.includes("#")) return null;
  const query = new URLSearchParams(value.slice("/skills?".length));
  if (query.get("report") !== target.reportId || query.get("requirement") !== target.requirementId) return null;
  return skillEvidenceReturnHref(query);
}

export function practiceHref(target: PracticeLinkContext) {
  const from = validatedSkillOrigin(target.from, target);
  if (!from || !/^[\w-]{1,200}$/.test(target.jobId)) return "/interview";
  const query = new URLSearchParams({ job: target.jobId, from });
  return `/interview?${query}`;
}

export function readPracticeEntry(search: Pick<URLSearchParams, "get">): PracticeLinkContext | null {
  const jobId = search.get("job");
  const source = search.get("from");
  if (!jobId || !/^[\w-]{1,200}$/.test(jobId) || !source?.startsWith("/skills?") ||
      source.length > 2048 || source.includes("#")) return null;
  const params = new URLSearchParams(source.slice("/skills?".length));
  const from = skillEvidenceReturnHref(params);
  if (!from) return null;
  return { jobId, reportId: params.get("report")!, requirementId: params.get("requirement")!, from };
}

export function practiceSessionHref(session: Requirement & { id: string }, skillOrigin?: string | null) {
  const from = validatedSkillOrigin(skillOrigin, session);
  const route = `/interview/${encodeURIComponent(session.id)}`;
  return from ? `${route}?${new URLSearchParams({ from })}` : route;
}
