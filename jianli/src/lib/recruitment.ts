import type { TeamRatings } from "./scheduling";
import { displayJobTitle, identityLabel } from "./demo-display-identity.js";

export const recruitmentSteps = {
  preview: "候选人",
  schedule: "面试预约",
  score: "面试评分",
  results: "面试结果",
  feedback: "反馈与汇报",
  archive: "材料归档",
} as const;
export type RecruitmentStep = keyof typeof recruitmentSteps;

export function recruitmentStep(hash: string): RecruitmentStep {
  const step = hash.replace(/^#/, "");
  return Object.hasOwn(recruitmentSteps, step) ? step as RecruitmentStep : "preview";
}

export const scoreLabels = ["底层软素质", "心理成熟度与稳定性", "学习与适应潜力", "成果与价值契合"] as const;
export const roundStatus = {
  pending: "待评分", draft: "评分草稿", submitted: "已提交", cancelled: "已取消",
} as const;

export const finalResultLabels = {
  passed: "面试通过",
  declined: "面试未通过",
  closed_without_interview: "未面试结束",
} as const;

export type FinalResultKind = keyof typeof finalResultLabels;

export interface InterviewRound {
  roundNumber: number;
  startsAt: string;
  location: string;
  status: keyof typeof roundStatus;
  scores: (number | null)[] | null;
  ratings?: TeamRatings | null;
}

export function roundLabel(round: InterviewRound, now = Date.now()) {
  if (round.status === "pending" && Date.parse(round.startsAt) > now) return "待面试";
  if (round.ratings && round.status === "draft") {
    if (round.ratings.hr.status === "submitted") return "待用人部门评分";
    if (round.ratings.technical.status === "submitted") return "待 HR 评分";
    return "评分中";
  }
  return roundStatus[round.status];
}

export interface RecruitmentEntry {
  applicationId: string;
  candidateId: string;
  jobId: string;
  name: string;
  jobTitle: string;
  version: number;
  archived: boolean;
  teamReview?: boolean;
  awaitingInterviewStart?: boolean;
  finalResult?: { kind: FinalResultKind; at: string } | null;
  rounds: InterviewRound[];
  replyKind: string | null;
  replyText: string | null;
  reviewed: boolean;
}

export function displayEntry(entry: RecruitmentEntry): RecruitmentEntry {
  return {
    ...entry,
    name: identityLabel(entry.name, entry.candidateId) || "未填写姓名",
    jobTitle: displayJobTitle(entry.jobTitle, entry.jobId) || "未命名岗位",
    rounds: [...entry.rounds].sort((a, b) => a.roundNumber - b.roundNumber),
  };
}

export const recruitmentPageSize = 25;

export interface RecruitmentPageQuery {
  page: number;
  pageSize?: number;
  q?: string;
  jobId?: string;
  applicationId?: string;
}

export interface RecruitmentViewQuery {
  applicationId?: string;
  page: number;
  q: string;
  jobId: string;
}

export interface RecruitmentPageInfo {
  total: number;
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
  return round?.status === "submitted" && Array.isArray(scores) &&
    scores.length === scoreLabels.length && scores.every(scoreValid)
    ? scores : null;
}

export function validTeamRatings(round?: InterviewRound) {
  const ratings = round?.ratings;
  if (round?.status !== "submitted" || !ratings || ratings.hr.axes.length !== 4) return false;
  return [ratings.technical, ratings.hr].every(card =>
    card.status === "submitted" && card.axes.length > 0 &&
    card.scores?.length === card.axes.length && card.scores.every(scoreValid));
}

export function comparisonRows(entries: RecruitmentEntry[], selected: ReadonlySet<string>, roundNumber: number) {
  return entries.filter(item => selected.has(item.applicationId)).map(item => {
    const round = item.rounds.find(value => value.roundNumber === roundNumber);
    return {
      applicationId: item.applicationId,
      name: item.name,
      jobTitle: item.jobTitle,
      status: round?.status ?? ("not_scheduled" as const),
      scores: submittedScores(round),
      ...(validTeamRatings(round) ? { ratings: round?.ratings } : {}),
    };
  });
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
        if (!validTeamRatings(round) && submittedScores(round) === null) return "invalid";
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
  if (entry.archived || entry.finalResult || entry.awaitingInterviewStart) return [];
  switch (inspectRounds(entry.rounds)) {
    case "uninterviewed": return ["closed_without_interview"];
    case "interviewed": return ["passed", "declined"];
    default: return [];
  }
}

export function canExportScores(entry: RecruitmentEntry): boolean {
  return entry.archived && entry.finalResult?.kind !== "closed_without_interview" &&
    entry.rounds.some(round => validTeamRatings(round) || submittedScores(round) !== null);
}

export function archiveStep(
  entry: RecruitmentEntry,
): "archived" | "invalid" | "score" | "schedule" | "feedback" | "ready" {
  if (entry.archived) return "archived";
  const state = inspectRounds(entry.rounds);
  if (state === "invalid") return "invalid";
  if (entry.finalResult) {
    const { kind } = entry.finalResult;
    if (kind === "closed_without_interview" && state === "uninterviewed") return "ready";
    if ((kind === "passed" || kind === "declined") && state === "interviewed") return "ready";
    return "invalid";
  }
  if (state === "unfinished") return "score";
  if (state === "uninterviewed") return "schedule";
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
