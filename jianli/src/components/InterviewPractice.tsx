"use client";

import ConsentField from "./ConsentField";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import type { InterviewSession, PracticeSummary, PracticeTurn } from "@/lib/api/domain";
import { displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { interviewHref, skillPracticeOrigin } from "@/lib/report-navigation";
import { skillPracticeTarget } from "@/lib/skill-evidence";
import {
  activePracticeView, canSubmit, consentItems, draftKey, locatePracticeAnswerQuote, locatePracticeOriginAnswerQuote, newClientToken, openTurn, practiceIssueSources, practiceStatusLabel, practiceTurnSources,
  canRetryFeedback, generationPending, learnerText, practiceReviewRows, practiceKnowledgeCaption, practiceQuestion, practiceStrength,
  questionRetryNote, savedSubmission, tokenKey, turnLabel, turnNotice,
} from "@/lib/interview-practice";
import { useAuth } from "./AuthProvider";
import { ErrorNotice } from "./AccessGate";
import EditorialPageHeader from "./EditorialPageHeader";
import EvidenceSnippet from "./EvidenceSnippet";
import { SpeechDictationButton, SpeechReadButton } from "./InterviewVoiceControls";
import { appendDictatedText, buildQuestionSpeechText } from "@/lib/speech-practice";
import styles from "./InterviewPractice.module.css";

const MAX_ANSWER = 4000;
type AnswerQuote = NonNullable<ReturnType<typeof locatePracticeAnswerQuote>>;

function practicePending(session: InterviewSession | null) {
  return generationPending(session?.questionTask)
    || Boolean(session?.turns.some(turn => generationPending(turn.feedbackTask)));
}

function keyedPracticeItems<T>(items: readonly T[], identify: (item: T) => string) {
  const occurrences = new Map<string, number>();
  return items.map(item => {
    const identity = identify(item);
    const occurrence = (occurrences.get(identity) ?? 0) + 1;
    occurrences.set(identity, occurrence);
    return { item, key: `${occurrence}:${identity}` };
  });
}

/** A follow-up may repeat the generic label "追问"; it is metadata, not a focus point. */
function practiceFocusPoints(turn: PracticeTurn) {
  return turn.focus && !(turn.kind === "follow_up" && turn.focus.trim() === "追问")
    ? turn.focus.split(/[、；;\n]+/).map(point => point.trim()).filter(Boolean)
    : [];
}

export default function InterviewPractice({ id }: { id: string }) {
  const { user, status } = useAuth();
  const from = useSearchParams().get("from");
  if (status === "loading") return <p className={styles.loading}>正在确认账号…</p>;
  return <PracticeWorkspace key={`${user?.id ?? "anonymous"}:${id}`} id={id} userId={user?.id}
    from={user?.role === "student" ? from : null} />;
}

/** Revalidate a drawer return on refresh and direct entry. An untrusted URL
 * cannot select the report, job, or requirement used to load the practice. */
function useSkillReturn(session: InterviewSession | null, userId?: string, from?: string | null) {
  const [result, setResult] = useState<{ origin: string; target: ReturnType<typeof skillPracticeTarget> }>();
  const reportId = session?.reportId;
  const origin = reportId && session?.requirementId && userId
    ? skillPracticeOrigin(from, reportId, session.requirementId) : null;
  useEffect(() => {
    if (!origin || !userId || !reportId) return;
    let active = true;
    void api.getReport(reportId).then(report => skillPracticeTarget(report, userId, origin)).then(target => {
      if (active) setResult({ origin, target });
    }, () => {
      if (active) setResult({ origin, target: null });
    });
    return () => { active = false; };
  }, [origin, userId, reportId]);
  const target = result?.origin === origin ? result.target : null;
  return {
    checking: !!origin && result?.origin !== origin,
    target: target && target.jobId === session?.jobId ? target : null,
  };
}

function PracticeWorkspace({ id, userId, from }: { id: string; userId?: string; from?: string | null }) {
  const router = useRouter();
  const [session, setSession] = useState<InterviewSession | null>(null);
  const skillReturn = useSkillReturn(session?.id === id ? session : null, userId, from);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [progressError, setProgressError] = useState("");
  const [notice, setNotice] = useState("");
  const [answer, setAnswer] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<"start" | "restart" | number | null>(null);
  const [feedbackReadTurn, setFeedbackReadTurn] = useState<number | null>(null);
  const [selectedView, setSelectedView] = useState<"summary" | number | { answerRound: number } | null>(null);
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const answerBox = useRef<HTMLTextAreaElement>(null);
  const summaryAnswerButtons = useRef(new Map<number, HTMLButtonElement>());
  const restoreSummaryAnswerRound = useRef<number | null>(null);
  const answerRef = useRef(answer);
  answerRef.current = answer;
  const focusResumedAnswer = useRef(false);
  const draftKeyRef = useRef("");
  const active = useRef(false);
  const requestEpoch = useRef(0);

  const load = useCallback(async () => {
    const ticket = ++requestEpoch.current;
    try {
      const next = await api.getInterviewSession(id);
      if (active.current && ticket === requestEpoch.current) {
        setSession(next);
        setLoadError("");
        setProgressError("");
        setFeedbackReadTurn(null);
      }
      return next;
    } catch (error) {
      if (active.current && ticket === requestEpoch.current) {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) setSession(null);
        setLoadError(errorMessage(error));
      }
      return null;
    } finally {
      if (active.current && ticket === requestEpoch.current) setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    active.current = true;
    void load();
    return () => { active.current = false; };
  }, [load]);

  useEffect(() => {
    if (focusResumedAnswer.current) {
      focusResumedAnswer.current = false;
      answerBox.current?.focus();
    }
    if (selectedView === "summary" && restoreSummaryAnswerRound.current !== null) {
      summaryAnswerButtons.current.get(restoreSummaryAnswerRound.current)?.focus();
      restoreSummaryAnswerRound.current = null;
    }
  }, [selectedView]);

  const pending = practicePending(session);
  useEffect(() => {
    if (!pending || busy !== null) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const ticket = requestEpoch.current;
      let continuePolling = true;
      try {
        const next = await api.getInterviewSession(id);
        if (!current || ticket !== requestEpoch.current) return;
        continuePolling = practicePending(next);
        setSession(next);
        setLoadError("");
        setProgressError("");
      } catch (error) {
        if (!current || ticket !== requestEpoch.current) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          continuePolling = false;
          setSession(null);
          setLoadError(errorMessage(error));
          return;
        }
        setProgressError(`暂未读取到练习进度。${errorMessage(error)}`);
      } finally {
        // Manual reads can supersede the result without replacing this effect.
        if (current && continuePolling) timer = setTimeout(read, 1500);
      }
    };
    timer = setTimeout(read, 1000);
    return () => { current = false; clearTimeout(timer); };
  }, [busy, id, pending]);

  const current = openTurn(session);
  useEffect(() => {
    if (!userId || !session || !current) return;
    const key = draftKey(userId, session.id, current.turnIndex);
    if (draftKeyRef.current === key) return;
    draftKeyRef.current = key;
    try {
      const saved = window.sessionStorage.getItem(key) ?? "";
      answerRef.current = saved;
      setAnswer(saved);
    } catch {
      answerRef.current = "";
      setAnswer("");
    }
  }, [userId, session, current]);

  const updateAnswer = (value: string) => {
    answerRef.current = value;
    setAnswer(value);
    if (!userId || !session || !current) return;
    try { window.sessionStorage.setItem(draftKey(userId, session.id, current.turnIndex), value); } catch { /* private mode */ }
  };

  const start = async () => {
    const ticket = ++requestEpoch.current;
    setBusy("start");
    setActionError("");
    setNotice("");
    try {
      const next = await api.startInterviewSession(id, consent || Boolean(session?.consentAt));
      if (active.current && ticket === requestEpoch.current) setSession(next);
    } catch (error) {
      if (ticket !== requestEpoch.current) return;
      setActionError(errorMessage(error));
      await load();
    } finally {
      setBusy(null);
    }
  };

  const submit = async (turn: PracticeTurn) => {
    if (!userId || !session) return;
    const text = answer.trim();
    if (!text) { setActionError("请先输入回答"); return; }
    const key = tokenKey(userId, session.id, turn.turnIndex);
    let token = "";
    try { token = window.sessionStorage.getItem(key) || ""; } catch { /* private mode */ }
    if (!token) { token = newClientToken(); try { window.sessionStorage.setItem(key, token); } catch { /* private mode */ } }
    const ticket = ++requestEpoch.current;
    setBusy(turn.turnIndex);
    setSelectedView(turn.turnIndex);
    setActionError("");
    setNotice("正在提交回答…");
    const clearSavedDraft = () => {
      try {
        window.sessionStorage.removeItem(draftKey(userId, session.id, turn.turnIndex));
        window.sessionStorage.removeItem(key);
      } catch { /* private mode */ }
      answerRef.current = "";
      if (active.current) setAnswer("");
    };
    try {
      const next = await api.submitInterviewAnswer(session.id, turn.turnIndex, { answerText: text, clientToken: token });
      if (!active.current || ticket !== requestEpoch.current) return;
      setSession(next);
      if (savedSubmission(next, turn.turnIndex, text)) {
        clearSavedDraft();
        setNotice("");
      } else {
        setNotice("已保留你的输入，请核对服务器保存的回答。");
      }
    } catch (error) {
      if (ticket !== requestEpoch.current) return;
      const latest = await load();
      if (!active.current) return;
      const saved = savedSubmission(latest, turn.turnIndex, text);
      if (saved) {
        clearSavedDraft();
        setNotice(saved.feedback ? "已读取保存的点评。" : "");
      } else {
        setActionError(errorMessage(error));
        setNotice(latest ? "未确认这次回答已保存，输入仍保留。" : "暂时无法核对保存状态，输入仍保留。");
      }
    } finally {
      setBusy(null);
    }
  };

  const restartPractice = async () => {
    if (!session) return;
    setBusy("restart");
    setActionError("");
    let navigating = false;
    try {
      const { session: next } = await api.createInterviewSession(session.reportId, { requirementId: session.requirementId, restart: true });
      if (active.current) {
        if (next.reportId !== session.reportId || next.requirementId !== session.requirementId || next.jobId !== session.jobId) {
          setActionError("新练习与原报告不一致，请重新读取练习。");
          return;
        }
        navigating = true;
        router.push(interviewHref(next.id, skillReturn.target?.origin));
      }
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      if (!navigating) setBusy(null);
    }
  };

  const retry = async (turn: PracticeTurn) => {
    const ticket = ++requestEpoch.current;
    setBusy(turn.turnIndex);
    setSelectedView(turn.turnIndex);
    setActionError("");
    setNotice("正在重新生成点评…");
    try {
      const next = await api.retryInterviewFeedback(session!.id, turn.turnIndex);
      if (active.current && ticket === requestEpoch.current) {
        setSession(next);
        setFeedbackReadTurn(null);
      }
    } catch (error) {
      if (!active.current || ticket !== requestEpoch.current) return;
      const latest = await load();
      if (!active.current) return;
      const savedTurn = latest?.turns.find(item => item.turnIndex === turn.turnIndex);
      if (!latest) setFeedbackReadTurn(turn.turnIndex);
      if (savedTurn && canRetryFeedback(savedTurn)) {
        setActionError(`暂时无法重新生成点评。${errorMessage(error)}`);
      }
    } finally {
      if (active.current) {
        setNotice("");
        setBusy(null);
      }
    }
  };

  if (loading) return <p className={styles.loading}>正在读取练习…</p>;
  if (loadError && !session) return <ErrorNotice message={loadError} retry={() => void load()} />;
  if (!session) return <ErrorNotice message="练习不存在或无权访问" retry={() => void load()} />;

  const reportHref = skillReturn.target?.reportHref ?? `/reports/${session.reportId}#requirement-${session.requirementId}`;
  const returnLabel = skillReturn.target && !skillReturn.target.hash.startsWith("#requirement-") ? "返回原报告引用" : "返回原报告要求";
  const jobTitle = displayJobTitle(session.jobTitle, session.jobId);
  const openingAnswer = selectedView !== null && typeof selectedView === "object";
  const view = activePracticeView(session, openingAnswer ? selectedView.answerRound : selectedView);
  const turn = session.turns.find(item => item.turnIndex === view) ?? null;
  const issue = session.summary?.issueTrail?.find(item => item.issueId === selectedIssueId);
  const selectedIssue = view === "summary" ? issue : undefined;
  const answerQuote = issue ? locatePracticeAnswerQuote(issue, session.turns) : null;
  const originQuote = issue ? locatePracticeOriginAnswerQuote(issue, session.turns) : null;
  const openedQuote = openingAnswer && turn
    ? [answerQuote, originQuote].find(quote => quote?.turnIndex === turn.turnIndex) ?? null
    : null;
  const roundSources = turn ? practiceTurnSources(turn, session) : null;
  const busyIdle = busy === null;
  const canWriteAnswer = busyIdle && canSubmit(session, turn);
  const knowledgeOutdated = Boolean(session.knowledgeOutdated);
  const missingBasis = session.status === "draft" && !session.knowledge?.length &&
    !session.evidence?.some(item => item.provenance === "portfolio" && item.citationId);

  return <div className={`interview-practice-page ${styles.page}`}>
    {loadError && <ErrorNotice message={loadError} retry={() => void load()} />}
    <EditorialPageHeader kicker="智能捷聘 / 求职者端" title="面试练习"
      subtitle={jobTitle || "岗位名称未记录"}
      aside={missingBasis && !knowledgeOutdated ? undefined : skillReturn.checking ? <span role="status">正在核对原报告…</span> :
        <Link className="action-link" href={reportHref}>{returnLabel} <span aria-hidden="true">→</span></Link>} />
    <div className={styles.practiceNav}>
      <div className={styles.metaRow}>
        {!missingBasis && <span className={styles.status}>{practiceStatusLabel(session.status)}</span>}
        <p className={styles.requirement}>
          <span>岗位要求</span>
          <strong>{session.requirementTitle || session.skill}</strong>
        </p>
      </div>

      {!!session.turns.length && <fieldset className={styles.turnTrack} aria-label="练习视图">
        <ol className={styles.rounds} aria-label="面试轮次">
          {session.turns.map(item => <li key={item.turnIndex}>
            <button type="button" className={styles.roundButton} aria-pressed={view === item.turnIndex}
              data-answered={item.state !== "question"} onClick={() => setSelectedView(item.turnIndex)}>
              <span className={styles.roundMarker} aria-hidden="true">{item.state !== "question" && "✓"}</span>
              第 {item.turnIndex + 1} 轮
            </button>
          </li>)}
        </ol>
        {session.summary && <button type="button" aria-pressed={view === "summary"} onClick={() => {
          restoreSummaryAnswerRound.current = openingAnswer ? selectedView.answerRound : null;
          setSelectedView("summary");
        }}>练习小结</button>}
      </fieldset>}
    </div>

    <div className={styles.workspace}>
      {progressError && <ErrorNotice message={progressError} retry={() => void load()} />}
      {actionError && <ErrorNotice message={actionError} />}
      {notice && <p role="status" className={styles.notice} data-tone="working">{notice}</p>}

      {knowledgeOutdated && <section className={styles.consent} aria-labelledby="practice-knowledge-updated">
        <h2 id="practice-knowledge-updated">知识依据已更新，请重新开始练习</h2>
        <p>可以继续查看已保存的题目、回答和点评。开始新练习后，系统会用更新后的知识出题。</p>
        <div className={styles.actions}>
          <button type="button" className="btn" disabled={!busyIdle || skillReturn.checking} onClick={() => void restartPractice()}>
            {busy === "restart" ? "正在创建新练习…" : "重新开始练习"}
          </button>
          <button type="button" className="btn-quiet" disabled={!busyIdle} onClick={() => void load()}>读取当前保存状态</button>
        </div>
      </section>}

      {missingBasis && !knowledgeOutdated && <section className={styles.consent}>
        <h2>这项要求暂时缺少出题依据</h2>
        <div className={styles.actions}>
          {skillReturn.checking ? <span role="status">正在核对原报告…</span> : <Link className="btn" href={reportHref}>核对材料</Link>}
          <Link className="btn-secondary" href="/interview">换一项练习</Link>
        </div>
      </section>}
      {session.status === "draft" && !knowledgeOutdated && !missingBasis && <section className={styles.consent} aria-labelledby="practice-consent">
        <h2 id="practice-consent">开始练习</h2>
        <ConsentField title="面试练习授权" checked={consent} onChange={setConsent}>
          <p>本次向 DeepSeek 发送以下内容，用于生成这项要求的练习问题与点评。</p>
          <ul className={styles.consentList}>
            {consentItems(session).map(item => <li key={item}>{item}</li>)}
          </ul>
          <p>不发送简历全文、私人回答草稿或投递记录。</p>
        </ConsentField>
        <p>出题和点评会把相关材料与提交的回答发给 DeepSeek。</p>
        <div className={styles.actions}>
          <button type="button" className="btn" disabled={!consent || !busyIdle || knowledgeOutdated} onClick={() => void start()}>
            {busy === "start" ? "正在生成首问…" : "生成首问"}
          </button>
        </div>
        {session.failureReason && <p className={styles.notice} data-tone="failed">{session.failureReason}</p>}
      </section>}

      {generationPending(session.questionTask) && <p role="status" className={styles.notice} data-tone="working">
        {session.questionTask?.status === "running" ? "正在生成首问" : "等待生成首问"}
      </p>}

      {!!questionRetryNote(session) && <section className={styles.consent} aria-labelledby="practice-question-retry">
        <h2 id="practice-question-retry">首问还没有生成</h2>
        <p>{questionRetryNote(session)}</p>
        <p className={styles.hint}>发送范围已保存。可返回原报告查看判断和证据。</p>
        <div className={styles.actions}>
          <button type="button" className="btn" disabled={!busyIdle || knowledgeOutdated} onClick={() => void start()}>
            {busy === "start" ? "正在重新生成首问…" : "重试生成首问"}
          </button>
          <button type="button" className="btn-quiet" disabled={!busyIdle} onClick={() => void load()}>读取保存状态</button>
        </div>
      </section>}

      {turn && <ol className={styles.thread} aria-label="面试对话">
        {session.turns.map((round, index) => {
          if (round !== turn) return null;
          const roundFocus = practiceFocusPoints(round);
          const { context, prompt } = practiceQuestion(round.question);
          const nextRound = session.turns[index + 1];
          const isCurrent = round === current;
          const roundBusy = busy === round.turnIndex;
          return <li key={round.turnIndex} className={styles.threadItem}>
            <article id={`practice-turn-${round.turnIndex}`} className={styles.turn} aria-label={turnLabel(round)}>
              <section className={styles.prompt} aria-labelledby={`practice-interviewer-${round.turnIndex}`}>
                <div className={styles.promptHead}>
                  <h2 id={`practice-interviewer-${round.turnIndex}`}>AI 面试官 · {round.kind === "follow_up" ? "追问" : "首问"}</h2>
                  <span className={styles.turnState} data-saved={round.state !== "question"}>{round.state === "question" ? "待回答" : "回答已保存"}</span>
                  <SpeechReadButton text={buildQuestionSpeechText(round.question, round.focus)} label="朗读题目" />
                </div>
                {context && context.length <= 72 && <p className={styles.context}>{context}</p>}
                <p className={styles.question}>{prompt}</p>
                {((context && context.length > 72) || roundFocus.length > 0) && <details className={styles.questionDetails}>
                  <summary>{context && context.length > 72 ? "题目背景" : "查看关注点"}</summary>
                  {context && context.length > 72 && <p>{context}</p>}
                  {!!roundFocus.length && <div className={styles.focusRow}>
                    <span aria-hidden="true">关注点</span>
                    <ul className={styles.focus} aria-label="关注点">
                      {keyedPracticeItems(roundFocus, point => point).map(({ item, key }) => <li key={key}>{item}</li>)}
                    </ul>
                  </div>}
                </details>}
              </section>

              {!!round.answerText && <SavedPracticeAnswer answer={round.answerText} quote={openedQuote} failed={round.state === "failed"} />}

              {round.state !== "question" && !round.feedback && <div className={`${styles.actions} ${styles.turnActions}`}>
                <span role="status" className={styles.notice} data-tone={round.state === "failed" ? "failed" : "info"}>{feedbackReadTurn === round.turnIndex ? "暂时无法确认点评重试结果，请读取保存状态。" : turnNotice(round)}</span>
                {feedbackReadTurn !== round.turnIndex && canRetryFeedback(round) && <button type="button" className="btn-secondary" disabled={!busyIdle || knowledgeOutdated} onClick={() => void retry(round)}>{roundBusy ? "正在重试…" : "重试点评"}</button>}
                <button type="button" className="btn-quiet" disabled={!busyIdle} onClick={() => void load()}>读取保存状态</button>
              </div>}

              {round.feedback && <PracticeFeedbackReview feedback={round.feedback} next={nextRound} answer={round.answerText} />}

              {nextRound ? <button type="button" className={`btn ${styles.nextTurn}`} onClick={() => {
                focusResumedAnswer.current = nextRound === current;
                setSelectedView(nextRound.turnIndex);
              }}>{nextRound.state !== "question" ? `查看第 ${nextRound.turnIndex + 1} 轮` : nextRound.kind === "follow_up" ? "继续追问" : "回答下一题"} <span aria-hidden="true">→</span></button>
                : session.summary && <button type="button" className={`btn ${styles.nextTurn}`} onClick={() => setSelectedView("summary")}>查看练习小结 <span aria-hidden="true">→</span></button>}

              {isCurrent && <form className={styles.composer} aria-busy={roundBusy} onSubmit={event => {
                event.preventDefault();
                if (canWriteAnswer && answer.trim()) void submit(round);
              }}>
                <div className={styles.composerHeader}>
                  <label htmlFor={`practice-answer-${round.turnIndex}`}>你的回答</label>
                  <span className={styles.counter}>{answer.length} / {MAX_ANSWER} 字</span>
                </div>
                <textarea ref={answerBox} id={`practice-answer-${round.turnIndex}`} aria-describedby="practice-answer-hint"
                  className={styles.answerBox} value={answer} maxLength={MAX_ANSWER}
                  placeholder="用具体例子说明你的做法和验证方式。" disabled={!canWriteAnswer}
                  onChange={event => updateAnswer(event.target.value)} />
                <div className={styles.composerActions}>
                  <SpeechDictationButton disabled={!canWriteAnswer} onTextInput={() => answerBox.current?.focus()}
                    onTranscript={chunk => updateAnswer(appendDictatedText(answerRef.current, chunk, MAX_ANSWER))} />
                  <button type="submit" className="btn" disabled={!canWriteAnswer || !answer.trim()}>
                    {roundBusy ? "正在提交回答…" : "提交回答并获取点评"}
                  </button>
                </div>
                <p id="practice-answer-hint" className={styles.hint}>草稿仅保存在当前标签页。</p>
              </form>}

              {round === turn && roundSources && !!(roundSources.citations.length || roundSources.knowledge.length) &&
                <details className={styles.basisDetails}>
                  <summary className={styles.basisHeader}>{practiceSourceTitle(roundSources.kind)}</summary>
                  <div className={styles.basisContent}><PracticeSources source={roundSources} session={session} /></div>
                </details>}
            </article>
          </li>;
        })}
      </ol>}

      {view === "summary" && session.summary && <PracticeSummaryReview summary={session.summary}
        answers={session.turns.map(item => item.answerText).join("。")}
        selectedIssueId={selectedIssueId} onSelectIssue={setSelectedIssueId}
        quote={answerQuote} originQuote={originQuote} answerButtons={summaryAnswerButtons}
        onOpenAnswer={answerRound => setSelectedView({ answerRound })} />}

      {selectedIssue && <details className={styles.basisDetails} open>
        <summary className={styles.basisHeader}>问点依据</summary>
        <div className={styles.basisContent}>
          {practiceIssueSources(selectedIssue, session, answerQuote).map(source => <section className={styles.issueBasis} key={source.turnIndex} aria-label={`第 ${source.turnIndex + 1} 轮依据`}>
            <h3>第 {source.turnIndex + 1} 轮 · {source.basisId ? "问点引用" : "整轮点评依据"}</h3>
            {!source.basisId && <p className={styles.empty}>这一轮未保存针对该问点的单独引用。</p>}
            <PracticeSources source={source} session={session} />
          </section>)}
        </div>
      </details>}

      {view === "summary" && !knowledgeOutdated && <div className={styles.actions}>
        <button type="button" className="btn" disabled={!busyIdle || skillReturn.checking} onClick={() => void restartPractice()}>
          {busy === "restart" ? "正在创建新练习…" : "再练一次"}
        </button>
      </div>}
    </div>
  </div>;
}

function PracticeFeedbackReview({ feedback, next, answer }: {
  feedback: NonNullable<PracticeTurn["feedback"]>; next?: PracticeTurn; answer: string | null;
}) {
  const { strength, nextLabel, highlight, covered, missing, inconsistent, conflictDetails, suggestion } =
    practiceReviewRows(feedback, next, answer);
  const complete = !!(covered.length || missing.length || inconsistent.length || conflictDetails?.length || suggestion);
  const spoken = [strength, highlight && `${nextLabel}。${highlight}`].filter(Boolean).join(" ");
  return <section className={styles.feedback} aria-label="本轮点评">
    <div className={styles.promptHead}>
      <h3>回答点评</h3>
      {!!spoken && <SpeechReadButton text={spoken} label="朗读点评" />}
    </div>
    {strength && <div className={styles.takeaway}>
      <h4>讲得好的地方</h4>
      <p>{strength}</p>
    </div>}
    {highlight && <div className={styles.takeaway} data-conflict={!!feedback.inconsistent.length}>
      <h4>{nextLabel}</h4>
      <p>{highlight}</p>
    </div>}
    {complete && <details className={styles.diagnosis}>
      <summary>查看完整点评</summary>
      {covered.length > 0 && <div className={styles.feedbackBlock} data-kind="covered">
        <h4>已讲清</h4>
        <ul>{keyedPracticeItems(covered, line => line).map(({ item, key }) => <li key={key}>{learnerText(item)}</li>)}</ul>
      </div>}
      {missing.length > 0 && <div className={styles.feedbackBlock} data-kind="missing">
        <h4>待补充</h4>
        <ul>{keyedPracticeItems(missing, line => line).map(({ item, key }) => <li key={key}>{learnerText(item)}</li>)}</ul>
      </div>}
      {(!!conflictDetails?.length || inconsistent.length > 0) && <div className={styles.feedbackBlock} data-kind="inconsistent">
        <h4>需修正</h4>
        <ul>{conflictDetails?.length ? keyedPracticeItems(conflictDetails,
          conflict => JSON.stringify([conflict.basisId, conflict.answerQuote, conflict.reason]),
        ).map(({ item: conflict, key }) => {
          const file = feedback.citations.find(item => item.citationId === conflict.basisId);
          const principle = feedback.knowledge.find(item => item.knowledgeId === conflict.basisId);
          return <li key={key}>
            <q>{conflict.answerQuote}</q> {learnerText(conflict.reason) !== highlight && learnerText(conflict.reason)}
            {file && <p>{file.filePath.split("/").pop()} · 第 {file.lineStart}–{file.lineEnd} 行</p>}
            {principle && <p>{principle.title}</p>}
          </li>;
        }) : keyedPracticeItems(inconsistent, line => line).map(({ item, key }) => <li key={key}>{learnerText(item)}</li>)}</ul>
      </div>}
      {suggestion && <div className={styles.suggestion}><h4>改进建议</h4>{suggestion}</div>}
    </details>}
    {!complete && !strength && !highlight && <p className={styles.empty}>本轮没有详细点评。</p>}
  </section>;
}

function SavedPracticeAnswer({ answer, quote, failed }: { answer: string; quote: AnswerQuote | null; failed: boolean }) {
  const mark = useRef<HTMLElement>(null);
  useEffect(() => { mark.current?.focus(); }, []);
  return <details className={styles.savedDetails} open={failed || !!quote}>
    <summary><strong>你的回答</strong></summary>
    <div className={styles.answerSaved}>{quote ? <>
      {answer.slice(0, quote.start)}<mark className={styles.answerMark} ref={mark} tabIndex={-1}>{quote.text}</mark>{answer.slice(quote.start + quote.text.length)}
    </> : answer}</div>
  </details>;
}

function PracticeSummaryReview({ summary, answers, selectedIssueId, onSelectIssue, quote, originQuote, answerButtons, onOpenAnswer }: {
  summary: PracticeSummary; answers: string; selectedIssueId: string | null; onSelectIssue(id: string | null): void;
  quote: AnswerQuote | null; originQuote: AnswerQuote | null;
  answerButtons: RefObject<Map<number, HTMLButtonElement>>; onOpenAnswer(turnIndex: number): void;
}) {
  const answerButton = (turnIndex: number) => <button type="button" ref={button => {
    if (button) answerButtons.current.set(turnIndex, button);
    else answerButtons.current.delete(turnIndex);
  }} onClick={() => onOpenAnswer(turnIndex)}>第 {turnIndex + 1} 轮原回答</button>;
  const issues = summary.issueTrail?.length ? summary.issueTrail : null;
  const covered = [...new Set(summary.covered.map(learnerText).filter(Boolean))];
  const highlight = practiceStrength(covered, answers);
  const remaining = covered.filter(point => point !== highlight);
  const suggestion = summary.nextStep?.trim() ? learnerText(summary.nextStep) : "";
  const nextStep = [...covered, ...summary.remaining, ...summary.inconsistent]
    .some(line => learnerText(line) === suggestion) ? "" : suggestion;
  const legacyItems = [
    ...summary.remaining.map(text => ({ text, state: "missing", status: "仍待补" })),
    ...summary.inconsistent.map(text => ({ text, state: "inconsistent", status: "需修正" })),
    ...(summary.resolvedIssues ?? []).map(issue => ({ text: issue.text, state: "covered", status: "已解决" })),
  ];
  return <section className={styles.summary} aria-label="练习小结">
    <header className={styles.summaryHeader}><h2>已回答 {summary.answeredTurns} 轮</h2></header>
    {!!covered.length && <div className={styles.takeaway}>
      <h3>讲清了什么</h3>
      {highlight && <p>{highlight}</p>}
      {remaining.length > 0 && <details className={styles.diagnosis}>
        <summary>展开查看 {remaining.length} 项说明</summary>
        <ul className={styles.summaryPoints}>{remaining.map(point => <li key={point}>{point}</li>)}</ul>
      </details>}
    </div>}
    {(issues?.length ?? legacyItems.length) > 0 ? <ul className={styles.issueTrail}>
      {issues ? issues.map(issue => {
        const resolved = Boolean(issue.answerQuote);
        const selected = selectedIssueId === issue.issueId;
        const state = resolved ? "covered" : issue.kind;
        const status = resolved ? "已解决" : issue.kind === "inconsistent" ? "需修正" : "仍待补";
        return <li key={issue.issueId}>
          <button type="button" className={styles.issueLine} aria-pressed={selected}
            onClick={() => onSelectIssue(selected ? null : issue.issueId)}>
            <strong>{learnerText(issue.origin.point || issue.origin.text)}</strong>
            <span className={styles.issueStatus} data-kind={state} data-resolved={resolved}>{status}</span>
          </button>
          {selected && (quote || originQuote) && <div className={styles.issueAnswer}>
            {quote && <>{answerButton(quote.turnIndex)}<blockquote><mark className={styles.answerMark}>{quote.text}</mark></blockquote></>}
            {originQuote && answerButton(originQuote.turnIndex)}
          </div>}
        </li>;
      }) : keyedPracticeItems(legacyItems, item => JSON.stringify([item.state, item.text])).map(({ item: { text, state, status }, key }) => <li key={key} className={styles.issueLine}>
        <strong>{learnerText(text)}</strong>
        <span className={styles.issueStatus} data-kind={state}>{status}</span>
      </li>)}
    </ul> : !covered.length && !nextStep && <p className={styles.empty}>本次点评没有记录待补问点。</p>}
    {nextStep && <div className={styles.takeaway}><h3>下一步</h3><p>{nextStep}</p></div>}
  </section>;
}

function practiceSourceTitle(kind: ReturnType<typeof practiceTurnSources>["kind"]) {
  if (kind === "feedback") return "点评依据";
  if (kind === "first-related") return "第一题的依据";
  return "出题依据";
}

function PracticeSources({ source, session }: {
  source: ReturnType<typeof practiceTurnSources> & { basisId?: string };
  session: InterviewSession;
}) {
  const { kind, citations, knowledge } = source;
  return <div className={styles.basis}>
    {kind === "first-related" && <p className={styles.empty}>本轮沿用首问保存的依据。</p>}
    {citations.length ? <ul className={styles.evidenceList}>
      {citations.map((item, index) => {
        const material = session.materials.find(entry => entry.id === item.projectVersionId);
        const segments = item.filePath.split(/[/\\]/);
        const filename = segments.at(-1) || item.filePath;
        const path = segments[0] === item.projectVersionId ? segments.slice(1).join("/") : item.filePath;
        return <li className={styles.evidenceItem} key={item.citationId || `${item.filePath}:${item.lineStart}:${index}`}>
          <details open={index === 0 ? true : undefined}>
            <summary>
              <strong>{filename} · 第 {item.lineStart}{item.lineEnd === item.lineStart ? "" : `–${item.lineEnd}`} 行</strong>
              <span>{material && <>{displayMaterialTitle(material.title, material.id)} · 第 {material.versionNumber} 版 · </>}{item.provenance === "reference" ? "第三方参考，不计评级" : item.provenance === "portfolio" ? "本人材料" : "报告材料"}</span>
            </summary>
            {item.snippet ? <div className={styles.sourceSnippet}><EvidenceSnippet evidence={item} materials={session.materials} showContextNote={false} theme="dark"/></div>
              : <p className={styles.empty}>没有保存源码片段。</p>}
            {filename !== path && <p className={styles.sourcePath}>{path}</p>}
          </details>
        </li>;
      })}
    </ul> : !knowledge.length && <p className={styles.empty}>{source.basisId ? "未找到此问点保存的引用。" : kind === "feedback" ? "本轮点评没有保存依据。" : "没有保存对应的依据。"}</p>}
    {!!knowledge.length && <section className={styles.basisGroup}>
      <h3>技术知识</h3>
      <ul className={styles.knowledgeList}>
        {knowledge.map(item => <li key={item.knowledgeId}>
          <strong>{item.title}</strong>
          <span>{practiceKnowledgeCaption(item)}</span>
          <details><summary>出处详情</summary><span>{item.document}{item.sourceLocator ? ` · ${item.sourceLocator}` : ""}</span></details>
        </li>)}
      </ul>
    </section>}
  </div>;
}


