import type { InterviewSession, PracticeGeneration, PracticeTurn, PracticeSummary } from "./api/domain.ts";

export type PracticeIssue = NonNullable<PracticeSummary["issueTrail"]>[number];

/** Adjust commentary only. Saved answers, quotes and evidence keep their original wording. */
export function learnerText(text: string) {
  return text.trim().replace(/(^|[。！？；，\n]\s*)(?:该)?(?:学生|候选人|求职者|面试者)(?=的回答|在回答|提出|提到|指出|解释|说明|回答|能|已|还|未|没有|没能|描述|给出|举|考虑|分析|认为|讲|把|将|尝试|使用|通过|选择|对|理解|明确|认识|正确|展示|用)/g, "$1你");
}

/** Split a clear lead-in only. A multi-part question stays together. */
export function practiceQuestion(question: string) {
  const text = question.trim();
  const split = text.match(/^([^？?]+?[。！\n])\s*((?:问题[：:]|请|如何|怎么|怎样|为什么|如果|假如|你会|你能|你打算|在这种情况下)[\s\S]+)$/);
  return split ? { context: split[1].trim(), prompt: split[2].trim() } : { context: "", prompt: text };
}

function firstSentence(text: string) {
  const line = learnerText(text);
  const sentence = line.match(/^[^。！？\n]+[。！？](?=[^”」’]|$)/)?.[0] ?? line;
  // A model can return a long worked example after one complete suggestion.
  // Keep the example in the full feedback and never cut a condition mid-clause.
  const lead = sentence.match(/^([^：:。！？\n]{8,50})[：:]\s*(?:例如|比如|举例)/)?.[1];
  return lead && sentence.length > 50 ? lead + "。" : sentence;
}

/** Keep literal restatements in the full review, not the spoken or visible highlight. */
export function practiceStrength(covered: string[], answer?: string | null) {
  const compact = (text: string) => text.replace(/\s+/g, "");
  const original = compact(answer ?? "");
  const points = covered.map(firstSentence).filter(point => {
    const quote = compact(point).replace(/^你(?:提到|指出|说|回答)(?:了|过)?[：:]?/, "")
      .replace(/^[“「"‘]|[。！？’”」"]+$/g, "");
    return quote && !original.includes(quote);
  });
  return points.find(point => point.length <= 50) ?? points[0] ?? "";
}

export function practiceFeedbackPreview(feedback: NonNullable<PracticeTurn["feedback"]>, next?: PracticeTurn, answer?: string | null) {
  const conflict = feedback.conflictDetails?.[0]?.reason || feedback.inconsistent[0];
  const followUp = next?.kind === "follow_up" ? practiceQuestion(next.question).prompt : "";
  const question = followUp.match(/^[^。！？\n]+？(?=\s*请)/)?.[0] ?? followUp;
  return {
    strength: practiceStrength(feedback.covered, answer),
    nextLabel: conflict ? "先核对这一点" : followUp ? (feedback.missing.length ? "再想一步" : "拓展练习") : "可以再补充",
    improvement: conflict ? firstSentence(conflict) : question || firstSentence(feedback.missing[0] || feedback.reviewSuggestion || ""),
  };
}

function samePoint(text: string) {
  return learnerText(text).replace(/\s+/g, "").replace(/[。！？.!?]+$/, "");
}

export function practiceReviewRows(feedback: NonNullable<PracticeTurn["feedback"]>, next: PracticeTurn | undefined, answer?: string | null) {
  const { strength, nextLabel, improvement } = practiceFeedbackPreview(feedback, undefined, answer);
  const { conflictDetails, reviewSuggestion } = feedback;
  const highlight = next && !feedback.missing.length && !feedback.inconsistent.length ? "" : improvement;
  const seen = new Set([strength, highlight].map(samePoint));
  function extra(line: string) {
    const point = samePoint(line);
    if (!point || seen.has(point)) return false;
    seen.add(point);
    return true;
  }
  const covered = feedback.covered.filter(extra);
  const missing = feedback.missing.filter(extra);
  const inconsistent = feedback.inconsistent.filter(extra);
  const suggestion = next?.state !== "question" && reviewSuggestion && extra(reviewSuggestion)
    ? learnerText(reviewSuggestion) : "";
  return { strength, nextLabel, highlight, covered, missing, inconsistent, conflictDetails, suggestion };
}

function locateSavedAnswerQuote(turns: PracticeTurn[], turnIndex: number, quote: string | null | undefined) {
  if (!quote?.trim()) return null;
  const turn = turns.find(item => item.turnIndex === turnIndex);
  if (!turn?.answerText) return null;
  const start = turn.answerText.indexOf(quote);
  if (start < 0 || start !== turn.answerText.lastIndexOf(quote)) return null;
  return { turnIndex, start, text: quote };
}

export function locatePracticeAnswerQuote(issue: PracticeIssue, turns: PracticeTurn[]) {
  if (issue.turnIndex == null) return null;
  let quote = issue.answerQuote;
  // A resolved issue can still carry a previous round's conflict.
  if (quote == null && issue.kind === "inconsistent" && issue.issueId.startsWith(`${issue.turnIndex}:inconsistent:`)) {
    quote = issue.conflict?.answerQuote;
  }
  return locateSavedAnswerQuote(turns, issue.turnIndex, quote);
}

export function locatePracticeOriginAnswerQuote(issue: PracticeIssue, turns: PracticeTurn[]) {
  const origin = /^(\d+):inconsistent:\d+$/.exec(issue.origin.issueId);
  if (!origin || issue.turnIndex == null) return null;
  const turnIndex = Number(origin[1]);
  return turnIndex < issue.turnIndex
    ? locateSavedAnswerQuote(turns, turnIndex, issue.origin.conflict?.answerQuote)
    : null;
}

export function practiceKnowledgeCaption(source: Pick<InterviewSession["knowledge"][number], "sourceLabel" | "sourceVersion" | "section">) {
  const version = source.sourceVersion.trim();
  const sections = source.section.split("·").map(part => part.trim()).filter(Boolean);
  const label = source.sourceLabel.trim();
  const repeatedLabel = version && sections.length && label === `${version} 文档：${sections.at(-1)}`;
  return [...new Set([repeatedLabel ? "" : label, version, ...sections].filter(Boolean))].join(" · ");
}

export function issueOriginIndex(issue: PracticeIssue) {
  return Number(issue.origin.issueId.split(":")[0]);
}

export function issueBasisId(issue: PracticeIssue, turnIndex: number) {
  return turnIndex === issueOriginIndex(issue) ? issue.origin.conflict?.basisId : issue.answerQuote ? undefined : issue.conflict?.basisId;
}

export function activePracticeView(session: InterviewSession, selected: "summary" | number | null) {
  if (selected === "summary" && session.summary) return selected;
  if (typeof selected === "number" && session.turns.some(turn => turn.turnIndex === selected)) return selected;
  if (session.status === "completed" && session.summary && session.summary.answeredTurns > 0) return "summary";
  return selectedPracticeTurn(session, null)?.turnIndex ?? null;
}

export function practiceIssueSources(issue: PracticeIssue, session: InterviewSession, answerQuote: ReturnType<typeof locatePracticeAnswerQuote>) {
  const origin = issueOriginIndex(issue);
  const sources = [...new Set([origin, issue.turnIndex ?? origin])].map(turnIndex => {
    const turn = session.turns.find(entry => entry.turnIndex === turnIndex);
    const basisId = issueBasisId(issue, turnIndex);
    const citations = turn?.feedback?.citations ?? [];
    const knowledge = turn?.feedback?.knowledge ?? [];
    return {
      turnIndex, basisId, kind: "feedback" as const,
      citations: basisId ? citations.filter(item => item.citationId === basisId) : citations,
      knowledge: basisId ? knowledge.filter(item => item.knowledgeId === basisId) : knowledge,
    };
  });
  const [originSource, followUpSource] = sources;
  if (followUpSource && !originSource.basisId && !followUpSource.basisId
    && (followUpSource.citations.length || followUpSource.knowledge.length)
    && answerQuote?.turnIndex === followUpSource.turnIndex) {
    return [followUpSource, originSource];
  }
  return sources;
}

export const PRACTICE_DRAFT_PREFIX = "careerproof.interview.draft";
export const PRACTICE_TOKEN_PREFIX = "careerproof.interview.token";

/** Drafts are scoped to one account and one session, so switching accounts never
 * restores someone else's unsent answer. */
export function draftKey(userId: string, sessionId: string, turnIndex: number) {
  return `${PRACTICE_DRAFT_PREFIX}.${userId}.${sessionId}.${turnIndex}`;
}

export function tokenKey(userId: string, sessionId: string, turnIndex: number) {
  return `${PRACTICE_TOKEN_PREFIX}.${userId}.${sessionId}.${turnIndex}`;
}

export function newClientToken(): string {
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `practice-${random}`;
}

export function practiceStatusLabel(status: InterviewSession["status"] | undefined) {
  if (status === "draft") return "等待确认发送范围";
  if (status === "completed") return "练习已完成";
  if (status === "in_progress") return "练习进行中";
  return "正在加载";
}

export function turnLabel(turn: Pick<PracticeTurn, "kind" | "turnIndex">) {
  return turn.kind === "follow_up" ? "追问" : `第 ${turn.turnIndex + 1} 问`;
}

export function openTurn(session: InterviewSession | null): PracticeTurn | null {
  if (!session || session.status !== "in_progress") return null;
  return session.turns.find(turn => turn.state === "question") ?? null;
}

export function selectedPracticeTurn(session: InterviewSession, selectedIndex: number | null) {
  return session.turns.find(turn => turn.turnIndex === selectedIndex) ?? openTurn(session) ?? session.turns.at(-1) ?? null;
}

export function practiceTurnSources(turn: PracticeTurn | null, session: Pick<InterviewSession, "evidence" | "knowledge">) {
  if (!turn) {
    return { kind: "session", citations: session.evidence, knowledge: session.knowledge } as const;
  }
  if (turn.feedback) {
    return { kind: "feedback", citations: turn.feedback.citations, knowledge: turn.feedback.knowledge } as const;
  }
  return {
    kind: turn.kind === "follow_up" ? "first-related" : "question",
    citations: turn.citations,
    knowledge: turn.knowledge,
  } as const;
}

export function canSubmit(session: InterviewSession | null, turn: PracticeTurn | null) {
  return !!session && !!turn && session.status === "in_progress" && turn.state === "question" && !session.knowledgeOutdated;
}

export function consentItems(session: InterviewSession): string[] {
  const files = Array.from(new Set(session.evidence.map(item => item.filePath.split("/").pop() || item.filePath)));
  const items = ["当前问题", "你在本轮输入的回答", "点评所需的前轮问答与待核对项"];
  items.push(files.length ? `相关材料片段（${files.join("、")}，共 ${session.evidence.length} 处）` : "当前要求的岗位原文");
  if (session.knowledge.length) items.push(`技术知识条目（${session.knowledge.length} 条标题与原理）`);
  return items;
}

/** Saved state decides what is shown; an unknown network result never re-asks. */
export function turnNotice(turn: PracticeTurn) {
  if (turn.state === "failed") return turn.failureReason?.replace(/回答已保存[，。]?/, "") || "点评未生成";
  if (turn.state === "answered") {
    if (!turn.feedbackTask) return "点评尚未生成";
    return turn.feedbackTask.status === "running" ? "正在生成点评" : "等待点评";
  }
  return "";
}

export function feedbackStatusLabel(turn: PracticeTurn) {
  if (turn.feedback) return "点评已生成";
  if (generationPending(turn.feedbackTask)) return turn.feedbackTask?.status === "running" ? "正在生成点评" : "点评等待处理";
  if (turn.state === "failed" || turn.feedbackTask?.status === "failed") return "点评未生成";
  return turn.state === "question" ? "待点评" : "点评尚未生成";
}

export function canRetryFeedback(turn: PracticeTurn) {
  return turn.state === "failed" || (turn.state === "answered" && !turn.feedbackTask);
}

/** Consent was recorded but no question was saved (model failure): the page must offer a
 * retry for the first question instead of showing an empty practice. */
export function questionRetryNote(session: InterviewSession) {
  if (session.status === "draft" || session.turns.length || generationPending(session.questionTask)) return "";
  return session.failureReason || "首问还没有生成，可以重新生成。";
}

export function summaryLine(summary: InterviewSession["summary"]) {
  if (!summary) return "";
  return `本次共完成 ${summary.answeredTurns} 轮回答；小结不改变报告判断、技能等级与投递快照。`;
}


export function visibleSummaryNextStep(summary: InterviewSession["summary"], turn: PracticeTurn | null) {
  const nextStep = summary?.nextStep;
  const normalize = (value?: string) => value?.trim().replace(/\s+/g, " ");
  return normalize(nextStep) !== normalize(turn?.feedback?.reviewSuggestion) ? nextStep || "" : "";
}

export function generationPending(task?: PracticeGeneration | null) {
  return task?.status === "pending" || task?.status === "running";
}

export function savedSubmission(session: InterviewSession | null, turnIndex: number, answer: string) {
  const turn = session?.turns.find(item => item.turnIndex === turnIndex);
  return turn?.answerText === answer ? turn : null;
}
