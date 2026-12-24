import type { InterviewRound } from "./recruitment";
import type { MeetingRequest, TeamRatings } from "./scheduling";

export function interviewName(roundNumber: number) {
  const names = ["一面", "二面", "三面", "四面", "五面", "六面", "七面", "八面", "九面", "十面"];
  return names[roundNumber - 1] ?? `第 ${roundNumber} 次面试`;
}

// An old time on a reschedule request is no longer an appointment.
export function appointmentTime(row?: MeetingRequest | null) {
  if (!row?.startsAt || (row.status !== "invited" && row.status !== "confirmed")) return null;
  const time = Date.parse(row.startsAt);
  return Number.isFinite(time) ? time : null;
}

const dayTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short", hour12: false });
const endTime = new Intl.DateTimeFormat("zh-CN", { timeStyle: "short", hour12: false });

export function appointmentRange(row: MeetingRequest) {
  const start = appointmentTime(row);
  if (start === null) return "";
  const from = dayTime.format(start);
  if (!(row.durationMin > 0)) return from;
  const end = start + row.durationMin * 60_000;
  return from + "–" + (new Date(start).toDateString() === new Date(end).toDateString() ? endTime : dayTime).format(end);
}

type RoundProgress = Pick<InterviewRound, "roundNumber" | "startsAt" | "status" | "ratings">;

function isComplete(round: { status: string; ratings?: TeamRatings | null }) {
  if (round.status !== "completed" && round.status !== "submitted") return false;
  // 历史面试和求职者视图只有轮次状态。能看到两张评分表时，必须双方交齐。
  return !round.ratings || (round.ratings.technical.status === "submitted" && round.ratings.hr.status === "submitted");
}

// 单次投递只计已完成的轮次。预约和请求可能同时返回同一轮。
export function completedCount(rounds: readonly { roundNumber: number; status: string; ratings?: TeamRatings | null }[]) {
  return new Set(rounds
    .filter(isComplete)
    .map(round => round.roundNumber)
  ).size;
}

export function completedLabel(count: number) {
  return count > 0 ? `已完成 ${count} 轮` : null;
}

// A submitted card can predate the explicit finish action. An old draft cannot stand in for it.
export function interviewLocked(ratings?: TeamRatings | null) {
  return !!ratings && [ratings.technical, ratings.hr].some(card =>
    card.interviewFinished === true || card.status === "submitted");
}

// A reminder for one round must never open the next round's form.
export function outdatedScoreLink(applicationId: string, roundNumber?: number) {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location?.search);
  if (!params.has("round")) return false;
  return params.get("applicationId") !== applicationId || params.get("round") !== String(roundNumber);
}

export function ratingStage(ratings?: TeamRatings | null, department?: string | null) {
  if (ratings?.technical.status === "submitted") {
    return ratings.hr.status === "submitted" ? "已完成" : "待 HR 评分";
  }
  return ratings?.hr.status === "submitted" ? `待${department || "用人部门"}评分` : "待评分";
}

// The roster can omit both cards until the first interviewer confirms the
// end. The team flag distinguishes that case from a legacy single HR round.
export function hrFinishDue(round: RoundProgress, teamReview: boolean | undefined, now: number) {
  return !!teamReview && (round.status === "pending" || round.status === "draft")
    && Date.parse(round.startsAt) <= now && round.ratings?.hr.status !== "submitted"
    && !interviewLocked(round.ratings);
}

export function roundLabel(round: RoundProgress, now = Date.now(), teamReview = false, department?: string | null) {
  if (hrFinishDue(round, teamReview, now)) return "待确认结束";
  switch (round.status) {
    case "cancelled": return "已取消";
    case "submitted": return round.ratings ? ratingStage(round.ratings, department) : "已提交";
    case "draft": return round.ratings ? ratingStage(round.ratings, department) : "评分草稿";
    case "pending": return Date.parse(round.startsAt) > now ? "待面试" : "待评分";
  }
}

export function rosterProgress(rounds: readonly RoundProgress[], now = Date.now(), teamReview = false, department?: string | null) {
  const last = rounds.at(-1);
  if (!last) return "尚未预约";
  const summary = completedLabel(completedCount(rounds));
  if (isComplete(last)) return summary;
  const stage = `${interviewName(last.roundNumber)} · ${roundLabel(last, now, teamReview, department)}`;
  return summary ? `${stage} · ${summary}` : stage;
}
