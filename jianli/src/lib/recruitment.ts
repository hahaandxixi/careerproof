import type { TeamRatings } from "./scheduling";
import { roundLabel } from "./interview-rounds.ts";
import { displayJobTitle, identityLabel } from "./demo-display-identity.js";

export const recruitmentSteps = {
  preview: "候选人",
  schedule: "面试预约",
  score: "面试评分",
  results: "结果与反馈",
  feedback: "结果与反馈",
  archive: "归档查询",
} as const;
export type RecruitmentStep = keyof typeof recruitmentSteps;

export const recruitmentStages = {
  verify: "待核验",
  arrange: "待约面",
  interview: "待面试",
  rate: "面试确认与评分",
  feedback: "待反馈",
  archived: "已归档",
} as const;
export type RecruitmentStage = keyof typeof recruitmentStages;

export function recruitmentStep(hash: string): RecruitmentStep {
  const step = hash.replace(/^#/, "");
  return Object.hasOwn(recruitmentSteps, step) ? step as RecruitmentStep : "preview";
}

export const scoreLabels = ["底层软素质", "心理成熟度与稳定性", "学习与适应潜力", "成果与价值契合"] as const;
export const hrLabels = ["沟通与协作", "压力与应变", "学习与适应", "责任与价值观"] as const;
export const hrLevels = ["较差", "正常", "良好", "优秀"] as const;
export type HrLevel = typeof hrLevels[number];
export type HrReview = { levels: (HrLevel | null)[]; note: string };

export function isHrLevel(value: unknown): value is HrLevel {
  return hrLevels.some(level => level === value);
}

export function completeLevels(values: unknown): values is HrLevel[] {
  return Array.isArray(values) && values.length === hrLabels.length && hrLabels.every((_, i) => isHrLevel(values[i]));
}

export const finalResultLabels = {
  passed: "面试通过",
  declined: "面试未通过",
  closed_without_interview: "未进入面试 · 已结束",
} as const;

export type FinalResultKind = keyof typeof finalResultLabels;

export interface InterviewRound {
  interviewReport?: {
    comment: string; model?: string; taskId?: string; ratings?: TeamRatings;
    confirmedAt?: string; startsAt?: string; reviewer?: string; company?: string; job?: string; candidate?: string;
  };
  roundNumber: number;
  startsAt: string;
  location: string;
  status: "pending" | "draft" | "submitted" | "cancelled";
  scores: (number | null)[] | null;
  ratings?: TeamRatings | null;
  hrReview?: HrReview;
}

export interface RecruitmentEntry {
  departmentName?: string | null;
  directResume?: boolean;
  stage?: RecruitmentStage;
  applicationId: string;
  candidateId: string;
  jobId: string;
  name: string;
  jobTitle: string;
  version: number;
  archived: boolean;
  teamReview?: boolean;
  managedByAnotherHr?: boolean;
  assignedHrName?: string;
  awaitingHrClaim?: boolean;
  awaitingInterviewStart?: boolean;
  reviewDecision?: FinalResultKind | null;
  finalResult?: { kind: FinalResultKind; at: string; message?: string } | null;
  rounds: InterviewRound[];
  replyKind: string | null;
  replyText: string | null;
  reviewed: boolean;
}

export function displayEntry(entry: RecruitmentEntry): RecruitmentEntry {
  // The team progress row is already anonymized. Never resolve its name
  // against the demo identity table or carry a previous owner's assessment.
  if (entry.managedByAnotherHr) return {
    applicationId: entry.applicationId, jobId: entry.jobId, version: entry.version,
    jobTitle: displayJobTitle(entry.jobTitle, entry.jobId) || "未命名岗位",
    name: entry.candidateId ? "已隐藏姓名" : entry.name, candidateId: "",
    managedByAnotherHr: true, departmentName: entry.departmentName, assignedHrName: entry.assignedHrName, awaitingHrClaim: entry.awaitingHrClaim,
    archived: entry.archived, stage: entry.stage, teamReview: entry.teamReview,
    rounds: [], reviewed: false, replyKind: null, replyText: null,
  };
  return {
    ...entry,
    name: identityLabel(entry.name, entry.candidateId) || "未填写姓名",
    jobTitle: displayJobTitle(entry.jobTitle, entry.jobId) || "未命名岗位",
    rounds: [...entry.rounds].sort((a, b) => a.roundNumber - b.roundNumber),
  };
}

export const recruitmentPageSize = 25;

export interface RecruitmentPageQuery {
  mine?: boolean;
  stage?: RecruitmentStage;
  page: number;
  pageSize?: number;
  q?: string;
  jobId?: string;
  applicationId?: string;
}

export interface RecruitmentViewQuery {
  mine?: boolean;
  stage?: RecruitmentStage;
  applicationId?: string;
  page: number;
  q: string;
  jobId: string;
}

// Only navigation metadata survives a trip to another page. Always re-read the
// authorized roster, even when a candidate was selected before leaving.
export function recruitmentContext(value: unknown) {
  const saved = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const stage = typeof saved.stage === "string" && Object.hasOwn(recruitmentStages, saved.stage)
    ? saved.stage as RecruitmentStage : undefined;
  const page = Number(saved.page);
  const view: RecruitmentViewQuery = {
    page: Number.isInteger(page) && page > 0 && page <= 1_000_000 ? page : 1,
    q: typeof saved.q === "string" ? saved.q.slice(0, 200) : "",
    jobId: typeof saved.jobId === "string" ? saved.jobId : "",
    ...(typeof saved.mine === "boolean" ? { mine: saved.mine } : {}),
    ...(stage ? { stage } : {}),
  };
  const tops: Partial<Record<RecruitmentStep, number>> = {};
  if (saved.tops && typeof saved.tops === "object") {
    for (const [name, offset] of Object.entries(saved.tops)) {
      if (Object.hasOwn(recruitmentSteps, name) && Number.isFinite(offset) && offset > 0) {
        tops[name as RecruitmentStep] = offset;
      }
    }
  }
  return {
    view, picked: typeof saved.picked === "string" ? saved.picked : "", tops,
    openedVersion: typeof saved.openedVersion === "number" && Number.isSafeInteger(saved.openedVersion) &&
      saved.openedVersion > 0 ? saved.openedVersion : null,
    scroll: typeof saved.scroll === "number" && saved.scroll > 0 ? saved.scroll : 0,
  };
}

export interface RecruitmentPageInfo {
  total: number;
  visibleMaterialCount?: number;
  page: number;
  pageSize: number;
}

export interface RecruitmentJobOption {
  id: string;
  title: string;
}

export interface RecruitmentAccessPageInfo extends RecruitmentPageInfo {
  versions: Record<string, number>;
}

export function rosterPageMatches(
  entries: RecruitmentEntry[],
  expected: RecruitmentPageInfo,
  access: RecruitmentAccessPageInfo,
) {
  if (access.total !== expected.total || access.page !== expected.page ||
      access.pageSize !== expected.pageSize) return false;
  const keys = Object.keys(access.versions);
  return entries.length === keys.length && entries.every(entry =>
    Object.hasOwn(access.versions, entry.applicationId) &&
    access.versions[entry.applicationId] === entry.version);
}

export function rosterPageRevoked(
  entries: RecruitmentEntry[],
  expected: RecruitmentPageInfo,
  access: RecruitmentAccessPageInfo,
) {
  return access.total < expected.total ||
    entries.some(entry => !Object.hasOwn(access.versions, entry.applicationId)) ||
    Object.keys(access.versions).length < entries.length;
}

export function mergeJobOptions(
  serverJobs: RecruitmentJobOption[] | undefined,
  previous: RecruitmentJobOption[],
  entries: RecruitmentEntry[],
): RecruitmentJobOption[] {
  const byId = new Map<string, string>();
  const add = (id: string, title: string) => {
    if (!id || byId.has(id)) return;
    byId.set(id, displayJobTitle(title, id) || "未命名岗位");
  };
  if (serverJobs) {
    for (const job of serverJobs) add(job.id, job.title);
  } else {
    for (const job of previous) add(job.id, job.title);
  }
  for (const entry of entries) add(entry.jobId, entry.jobTitle);
  return [...byId].map(([id, title]) => ({ id, title }));
}

export function filterEntries(entries: RecruitmentEntry[], jobId: string, query: string) {
  const text = query.trim().toLocaleLowerCase();
  return entries.filter(item =>
    (!jobId || item.jobId === jobId) &&
    (!text || [item.name, item.jobTitle].some(value => value.toLocaleLowerCase().includes(text))),
  );
}

export function scoreValid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

export function submittedScores(round?: InterviewRound) {
  const scores = round?.scores;
  return round?.status === "submitted" && !round.ratings && !round.hrReview && Array.isArray(scores) &&
    scores.length === scoreLabels.length && scores.every(scoreValid)
    ? scores : null;
}

export function validTeamRatings(round?: InterviewRound) {
  const ratings = round?.ratings;
  if (round?.status !== "submitted" || !ratings || round.hrReview || round.scores != null) return false;
  const { technical, hr } = ratings;
  if (technical.status !== "submitted" || hr.status !== "submitted" || hr.axes.length !== hrLabels.length ||
      !technical.axes.length || technical.levels != null || technical.scores?.length !== technical.axes.length ||
      !technical.scores.every(scoreValid)) return false;
  return hr.levels != null
    ? hr.scores == null && completeLevels(hr.levels)
    : hr.scores?.length === hr.axes.length && hr.scores.every(scoreValid);
}

export function submittedHrReview(round?: InterviewRound) {
  return round?.status === "submitted" && round.scores == null && !round.ratings &&
    completeLevels(round.hrReview?.levels) ? round.hrReview : null;
}

export function comparisonRows(entries: RecruitmentEntry[], selected: ReadonlySet<string>, roundNumber: number) {
  return entries.filter(item => !item.managedByAnotherHr && selected.has(item.applicationId)).map(item => {
    const round = item.rounds.find(value => value.roundNumber === roundNumber);
    return {
      applicationId: item.applicationId,
      name: item.name,
      jobTitle: item.jobTitle,
      status: round?.status ?? ("not_scheduled" as const),
      stage: round ? roundLabel(round, Date.now(), item.teamReview, item.departmentName) : "尚未安排",
      scores: submittedScores(round),
      ...(submittedHrReview(round) ? { hrReview: round?.hrReview } : {}),
      ...(validTeamRatings(round) ? { ratings: round?.ratings } : {}),
    };
  });
}

// The roster includes masked team progress. Only an accessible, started
// appointment with an outstanding HR card belongs in the scoring queue.
export function hrScoreDue(entry: RecruitmentEntry, now: number) {
  if (entry.archived || entry.managedByAnotherHr || entry.awaitingHrClaim || entry.finalResult) return false;
  const round = entry.rounds.at(-1);
  return !!round && (round.status === "pending" || round.status === "draft") &&
    Date.parse(round.startsAt) <= now && round.ratings?.hr.status !== "submitted";
}

export function editableRound(entry: RecruitmentEntry) {
  if (entry.archived || entry.finalResult) return null;
  const last = entry.rounds.at(-1);
  if (!last) return 1;
  return last.status === "submitted" ? last.roundNumber + 1 : last.roundNumber;
}

function inspectRounds(rounds: InterviewRound[]) {
  if (!Array.isArray(rounds)) return "invalid";
  let needsScore = false;
  let hasSubmitted = false;
  for (const round of rounds) {
    switch (round?.status) {
      case "submitted":
        if (!validTeamRatings(round) && !submittedHrReview(round) && submittedScores(round) === null) return "invalid";
        hasSubmitted = true;
        break;
      case "pending":
      case "draft":
        needsScore = true;
        break;
      case "cancelled":
        if (round.scores !== null) return "invalid";
        break;
      default:
        return "invalid";
    }
  }
  if (needsScore) return "unfinished";
  return hasSubmitted ? "interviewed" : "uninterviewed";
}

export function finalResultOptions(entry: RecruitmentEntry): FinalResultKind[] {
  if (entry.archived || entry.finalResult || entry.awaitingInterviewStart ||
      entry.managedByAnotherHr || entry.awaitingHrClaim) return [];
  if (entry.teamReview && entry.stage && entry.stage !== "feedback") return [];
  switch (inspectRounds(entry.rounds)) {
    case "uninterviewed":
      // An invitation cancelled before scheduling has a feedback stage but no round.
      return !entry.teamReview || entry.reviewDecision === "closed_without_interview" ||
        (!entry.reviewDecision && (entry.rounds.at(-1)?.status === "cancelled" ||
          (!entry.rounds.length && entry.stage === "feedback"))) ? ["closed_without_interview"] : [];
    case "interviewed": {
      if (!entry.teamReview) return ["passed", "declined"];
      const decision = entry.reviewDecision;
      const last = entry.rounds.findLast(round => round.status === "submitted");
      if (!validTeamRatings(last) || (decision !== "passed" && decision !== "declined")) return [];
      const confirmed = entry.rounds.every(r => r.status !== "submitted" || r.interviewReport?.confirmedAt);
      return confirmed ? ["passed", "declined"] : entry.directResume ? [] : [decision];
    }
    default: return [];
  }
}

export function canClaimFeedback(entry: RecruitmentEntry) {
  return entry.managedByAnotherHr === true && entry.awaitingHrClaim === true &&
    entry.stage === "feedback" && !entry.archived && !entry.finalResult;
}

export function canExportScores(entry: RecruitmentEntry): boolean {
  return !entry.managedByAnotherHr && entry.archived && entry.finalResult?.kind !== "closed_without_interview" &&
    entry.rounds.some(round => validTeamRatings(round) || submittedHrReview(round) || submittedScores(round) !== null);
}

export function archiveStep(
  entry: RecruitmentEntry,
): "archived" | "invalid" | "score" | "schedule" | "feedback" | "ready" {
  if (entry.archived) return "archived";
  if (entry.managedByAnotherHr || entry.awaitingHrClaim) return "invalid";
  const state = inspectRounds(entry.rounds);
  if (state === "invalid") return "invalid";
  if (entry.finalResult) {
    const { kind } = entry.finalResult;
    if (kind === "closed_without_interview" && state === "uninterviewed") return "ready";
    if ((kind === "passed" || kind === "declined") && state === "interviewed") return "ready";
    return "invalid";
  }
  if (state === "unfinished") return "score";
  if (state === "uninterviewed") {
    return entry.teamReview && finalResultOptions(entry).length ? "feedback" : "schedule";
  }
  if (entry.teamReview) return "feedback";
  return entry.replyKind ? "ready" : "feedback";
}

export function readyToArchive(entry: RecruitmentEntry): boolean {
  return archiveStep(entry) === "ready";
}

export function localDateTime(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

export function readAppointment(date: string, time: string, place: string, now = Date.now()) {
  const local = `${date}T${time}`;
  const start = new Date(local);
  const location = place.trim();
  if (!Number.isFinite(start.getTime()) || localDateTime(start) !== local || start.getTime() <= now) {
    return { error: "请选择晚于当前时间的面试日期和时间。" } as const;
  }
  if (!location || location.length > 120) return { error: "请填写 1 至 120 个字的面试地点。" } as const;
  return { startsAt: start.toISOString(), location } as const;
}

export function readScores(values: string[], submit: boolean) {
  const scores = values.map(value => value.trim() ? Number(value) : null);
  if (scores.length !== scoreLabels.length || scores.some(value => value !== null && !scoreValid(value))) {
    return { error: "每项请填写 0 至 100 的整数。" } as const;
  }
  if (submit && scores.includes(null)) return { error: "填完四项评分后才能提交。" } as const;
  if (scores.every(value => value === null)) return { error: "至少填写一项评分后再保存草稿。" } as const;
  return { scores } as const;
}
