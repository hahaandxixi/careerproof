import { archiveStep, completeLevels, type HrLevel, type RecruitmentEntry } from "./recruitment";

// Local comparison only. HTTP writes still use the server's application version.
function reviewKey(entry: RecruitmentEntry, ...facts: (string | number | null | undefined)[]) {
  return JSON.stringify([
    entry.applicationId, entry.candidateId, entry.jobId, entry.version, entry.name, entry.jobTitle, ...facts,
  ]);
}

export function scoreReview(
  entry: RecruitmentEntry, roundNumber: number, values: (HrLevel | null)[], note = "",
): { key: string; levels: HrLevel[] } | null {
  if (entry.archived || entry.finalResult || !Number.isInteger(roundNumber) || roundNumber < 1) return null;
  const rounds = entry.rounds.filter(round => round.roundNumber === roundNumber);
  if (rounds.length !== 1) return null;
  const [round] = rounds;
  if (round.status !== "pending" && round.status !== "draft") return null;
  if (!completeLevels(values)) return null;
  const key = reviewKey(entry, roundNumber, round.startsAt, round.location, round.status, ...values, note);
  return { key, levels: values };
}

export function archiveReview(
  entry: RecruitmentEntry,
): { key: string; kind: "final" | "reply" | "reply_waiting" } | null {
  if (archiveStep(entry) !== "ready") return null;
  // Only the server knows whether all submitted rounds have started.
  const kind = entry.finalResult ? "final" : entry.awaitingInterviewStart === true ? "reply_waiting" : "reply";
  const key = reviewKey(entry, kind, entry.finalResult?.kind, entry.finalResult?.at, entry.finalResult?.message, entry.replyKind);
  return { key, kind };
}
