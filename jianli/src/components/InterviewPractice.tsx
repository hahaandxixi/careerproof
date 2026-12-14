"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import type { InterviewSession, PracticeSummary, PracticeTurn } from "@/lib/api/domain";
import { displayJobTitle } from "@/lib/demo-display-identity.js";
import { practiceSessionHref, validatedSkillOrigin } from "@/lib/practice-bridge";
import { compactSourceLabel, sourceRelativePath } from "@/lib/source-label";
import {
  activePracticeView, canSubmit, consentItems, draftKey, locatePracticeAnswerQuote, locatePracticeOriginAnswerQuote, newClientToken, openTurn, practiceIssueSources, practiceStatusLabel, practiceTurnSources,
  canRetryFeedback, generationPending, practiceKnowledgeCaption, questionRetryNote, savedSubmission, tokenKey, turnLabel, turnNotice, visibleSummaryNextStep,
} from "@/lib/interview-practice";
import { useAuth } from "./AuthProvider";
import { ErrorNotice } from "./AccessGate";
import EditorialPageHeader from "./EditorialPageHeader";
import { SpeechDictationButton, SpeechReadButton } from "./InterviewVoiceControls";
import { appendDictatedText, buildFeedbackSpeechText, buildQuestionSpeechText } from "@/lib/speech-practice";
import styles from "./InterviewPractice.module.css";

const MAX_ANSWER = 4000;
type AnswerQuote = NonNullable<ReturnType<typeof locatePracticeAnswerQuote>>;
type IssueStatus = "covered" | "missing" | "inconsistent";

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

// The server can flatten a fenced example into one line. Only mask explicit
// model fences; saved answers, quoted answers and skill names stay verbatim.
function coachText(value: string) {
  return value.replace(/(`{3}|~{3})[\s\S]*?(?:\1|$)/g, "（代码块已隐藏）");
}

/** A follow-up may repeat the generic label "追问"; it is metadata, not a focus point. */
function practiceFocusPoints(turn: PracticeTurn) {
  return turn.focus && !(turn.kind === "follow_up" && turn.focus.trim() === "追问")
    ? coachText(turn.focus).split(/[、；;\n]+/).map(point => point.trim()).filter(Boolean)
    : [];
}

type PracticeProps = { id: string; skillOrigin?: string };

export default function InterviewPractice({ id, skillOrigin }: PracticeProps) {
  const { user, status } = useAuth();
  if (status === "loading") return <p className={styles.loading}>正在确认账号…</p>;
  return <PracticeWorkspace key={`${user?.id ?? "anonymous"}:${id}`} id={id} userId={user?.id} skillOrigin={skillOrigin} />;
}

function PracticeWorkspace({ id, userId, skillOrigin }: PracticeProps & { userId?: string }) {
  const router = useRouter();
  const [session, setSession] = useState<InterviewSession | null>(null);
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
  const [issueFilter, setIssueFilter] = useState<IssueStatus | null>(null);
  const answerBox = useRef<HTMLTextAreaElement>(null);
  const summaryHeading = useRef<HTMLHeadingElement>(null);
  const summaryAnswerButtons = useRef(new Map<number, HTMLButtonElement>());
  const restoreSummaryAnswerRound = useRef<number | null>(null);
  const answerRef = useRef(answer);
  answerRef.current = answer;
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
    if (selectedView !== "summary") return;
    const index = restoreSummaryAnswerRound.current;
    const target = index !== null ? summaryAnswerButtons.current.get(index) : summaryHeading.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
    restoreSummaryAnswerRound.current = null;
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
          setActionError("新练习与原岗位、报告或要求不一致，已保留本次练习。");
          return;
        }
        navigating = true;
        router.push(practiceSessionHref(next, skillOrigin));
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
        setActionError(`暂时无法重新生成点评，回答已保存。${errorMessage(error)}`);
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

  const reportHref = practiceReportHref(session);
  const skillHref = validatedSkillOrigin(skillOrigin, session);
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
  const canWriteAnswer = busyIdle && canSubmit(session, current);
  const knowledgeOutdated = Boolean(session.knowledgeOutdated);
  const retryNote = questionRetryNote(session);
  const practiceStatus = generationPending(session.questionTask) ? "等待首问" : practiceStatusLabel(session.status);

  const showSummary = () => {
    restoreSummaryAnswerRound.current = openingAnswer ? selectedView.answerRound : null;
    setSelectedView("summary");
  };

  return <div className={`interview-practice-page ${styles.page}`} onKeyDown={event => {
    if (event.key === "Escape" && openingAnswer && !event.defaultPrevented) {
      event.preventDefault();
      showSummary();
    }
  }}>
    {loadError && <ErrorNotice message={loadError} retry={() => void load()} />}
    <EditorialPageHeader kicker="职证 / 求职者端" title="面试练习"
      subtitle={jobTitle || "岗位名称未记录"}
      aside={<>
        {skillHref && <Link className="action-link" href={skillHref} replace>← 返回技能全景</Link>}
        <Link className="action-link" href={reportHref}>返回原报告要求 <span aria-hidden="true">→</span></Link>
      </>} />
    <div className={styles.metaRow}>
      {!retryNote && <span className={styles.status}>{practiceStatus}</span>}
      <p className={styles.requirement}>
        <span>本项岗位要求</span>
        <strong>{session.requirementTitle || session.skill}</strong>
      </p>
    </div>

    {!!session.turns.length && <fieldset className={styles.turnTrack} aria-label="练习视图">
      <ol className={styles.rounds} aria-label="面试轮次">
        {session.turns.map(item => <li key={item.turnIndex}>
          <button type="button" className={styles.roundButton} aria-pressed={view === item.turnIndex}
            data-answered={item.state !== "question"} onClick={() => {
              setSelectedView(item === current ? null : item.turnIndex);
              requestAnimationFrame(() => {
                if (!active.current) return;
                const target = document.getElementById(`practice-turn-${item.turnIndex}`);
                target?.focus({ preventScroll: true });
                target?.scrollIntoView({ block: "start" });
              });
            }}>
            <span className={styles.roundMarker} aria-hidden="true">{item.state !== "question" && "✓"}</span>
            第 {item.turnIndex + 1} 轮
          </button>
        </li>)}
      </ol>
      {session.summary && <button type="button" aria-pressed={view === "summary"} onClick={showSummary}>练习小结</button>}
    </fieldset>}

    <div className={styles.workspace}>
      {progressError && <ErrorNotice message={progressError} retry={() => void load()} />}
      {actionError && <ErrorNotice message={actionError} />}
      {notice && <p role="status" className={styles.notice} data-tone="working">{notice}</p>}

      {knowledgeOutdated && <section className={styles.consent} aria-labelledby="practice-knowledge-updated">
        <h2 id="practice-knowledge-updated">知识依据已更新，请重新开始练习</h2>
        <p>可以继续查看已保存的题目、回答和点评。开始新练习后，系统会用更新后的知识出题。</p>
        <div className={styles.actions}>
          <button type="button" className="btn" disabled={!busyIdle} onClick={() => void restartPractice()}>
            {busy === "restart" ? "正在创建新练习…" : "重新开始练习"}
          </button>
          <button type="button" className="btn-quiet" disabled={!busyIdle} onClick={() => void load()}>读取当前保存状态</button>
        </div>
      </section>}

      {session.status === "draft" && !knowledgeOutdated && <section className={styles.consent} aria-labelledby="practice-consent">
        <h2 id="practice-consent">开始前确认发送范围</h2>
        <p>生成首问和点评需要调用模型。以下是发送范围，简历全文、私人草稿和投递记录不会发送。</p>
        <ul className={styles.consentList}>
          {consentItems(session).map(item => <li key={item}>{item}</li>)}
        </ul>
        <label className={styles.check}>
          <input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />
          <span>我已了解并同意把上述内容发送给模型，用于生成这一项要求的练习问题与点评。</span>
        </label>
        <div className={styles.actions}>
          <button type="button" className="btn" disabled={!consent || !busyIdle || knowledgeOutdated} onClick={() => void start()}>
            {busy === "start" ? "正在生成首问…" : "同意并生成首问"}
          </button>
          <span className={styles.hint}>不同意也可以返回报告继续核对材料，不会产生模型调用。</span>
        </div>
        {session.failureReason && <p className={styles.notice} data-tone="failed">{coachText(session.failureReason)}</p>}
      </section>}

      {generationPending(session.questionTask) && <p role="status" className={styles.notice} data-tone="working">
        {session.questionTask?.status === "running" ? "正在生成首问" : "已保存发送确认，等待生成首问"}
      </p>}

      {!!retryNote && <section className={styles.consent} aria-labelledby="practice-question-retry">
        <h2 id="practice-question-retry">首问还没有生成</h2>
        {session.failureReason && !/^首问(还没有|未)生成[。.]?$/.test(session.failureReason) &&
          <p className={styles.notice} data-tone="failed">{coachText(retryNote)}</p>}
        <p className={styles.hint}>重试会再次调用模型。读取保存状态不会生成问题。</p>
        <details className={styles.basisDetails}>
          <summary className={styles.basisHeader}>核对发送范围</summary>
          <ul className={styles.consentList}>
            {consentItems(session).map(item => <li key={item}>{item}</li>)}
          </ul>
          <p>简历全文、私人草稿和投递记录不会发送。</p>
        </details>
        <div className={styles.actions}>
          <button type="button" className="btn" disabled={!busyIdle || knowledgeOutdated} onClick={() => void start()}>
            {busy === "start" ? "正在重新生成首问…" : "重试生成首问"}
          </button>
          <button type="button" className="btn-quiet" disabled={!busyIdle} onClick={() => void load()}>读取保存状态</button>
        </div>
      </section>}

      {view === "summary" && session.summary && <PracticeSummaryReview summary={session.summary}
        nextStep={visibleSummaryNextStep(session.summary, session.turns.at(-1) ?? null)}
        heading={summaryHeading} filter={issueFilter} onFilter={next => { setIssueFilter(next); setSelectedIssueId(null); }}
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
        <button type="button" className="btn" disabled={!busyIdle} onClick={() => void restartPractice()}>
          {busy === "restart" ? "正在创建新练习…" : "再练一次"}
        </button>
      </div>}

      {!!session.turns.length && <ol className={styles.thread} aria-label="面试对话">
        {session.turns.map((round, index) => {
          const roundFocus = practiceFocusPoints(round);
          const nextRound = session.turns[index + 1];
          const isCurrent = round === current;
          const roundBusy = busy === round.turnIndex;
          return <li key={round.turnIndex} className={styles.threadItem} data-selected={view === round.turnIndex || undefined}>
            <article id={`practice-turn-${round.turnIndex}`} tabIndex={-1} className={styles.turn} aria-label={turnLabel(round)}>
              <header className={styles.turnHead}>
                <h2><span className={styles.turnRound}>第 {round.turnIndex + 1} 轮</span>{round.kind === "follow_up" ? "追问" : "首问"}</h2>
                <span className={styles.turnState} data-saved={round.state !== "question"}>{round.state === "question" ? "待回答" : "回答已保存"}</span>
              </header>

              <section className={styles.interviewer} aria-labelledby={`practice-interviewer-${round.turnIndex}`}>
                <div className={styles.interviewerMark} aria-hidden="true">AI</div>
                <div className={styles.prompt}>
                  <div className={styles.promptHead}>
                    <h3 id={`practice-interviewer-${round.turnIndex}`}>AI 面试官</h3>
                    <SpeechReadButton text={buildQuestionSpeechText(coachText(round.question), coachText(round.focus || ""))} label="朗读题目" />
                  </div>
                  <p className={styles.question}>{coachText(round.question)}</p>
                  {!!roundFocus.length && <div className={styles.focusRow}>
                    <span aria-hidden="true">关注点</span>
                    <ul className={styles.focus} aria-label="关注点">
                      {keyedPracticeItems(roundFocus, point => point).map(({ item, key }) => <li key={key}>{item}</li>)}
                    </ul>
                  </div>}
                </div>
              </section>

              {!!round.answerText && <SavedPracticeAnswer answer={round.answerText} openInitially quote={round === turn ? openedQuote : null} />}
              {round === turn && openingAnswer && <button className={styles.returnSummary} type="button" onClick={showSummary}>
                ← 返回练习小结
              </button>}

              {round.state !== "question" && !round.feedback && <div className={`${styles.actions} ${styles.turnActions}`}>
                <span role="status" className={styles.notice} data-tone={round.state === "failed" ? "failed" : "info"}>{feedbackReadTurn === round.turnIndex ? "暂时无法确认点评重试结果，请读取保存状态。" : coachText(turnNotice(round))}</span>
                {feedbackReadTurn !== round.turnIndex && canRetryFeedback(round) && <button type="button" className="btn-secondary" disabled={!busyIdle || knowledgeOutdated} onClick={() => void retry(round)}>{roundBusy ? "正在重试…" : "重试点评"}</button>}
                <button type="button" className="btn-quiet" disabled={!busyIdle} onClick={() => void load()}>读取保存状态</button>
              </div>}

              {round.feedback && <section className={styles.feedback} aria-label="本轮点评">
                <div className={styles.voiceRow}>
                  <h3>回答诊断</h3>
                  <SpeechReadButton text={buildFeedbackSpeechText({
                    covered: round.feedback.covered.map(coachText),
                    missing: round.feedback.missing.map(coachText),
                    inconsistent: round.feedback.inconsistent.map(coachText),
                    reviewSuggestion: coachText(round.feedback.reviewSuggestion || ""),
                  })} label="朗读点评" />
                </div>
                <Distribution counts={{ covered: round.feedback.covered.length, missing: round.feedback.missing.length, inconsistent: round.feedback.inconsistent.length }} />
                <div className={styles.diagnosis}>
                  {!!round.feedback.covered.length && <div className={styles.feedbackBlock} data-kind="covered">
                    <h4>✓ 已讲清 · {round.feedback.covered.length}</h4>
                    <ul>{keyedPracticeItems(round.feedback.covered, line => line).map(({ item, key }) => <li key={key}>{coachText(item)}</li>)}</ul>
                  </div>}
                  {!!round.feedback.missing.length && <div className={styles.feedbackBlock} data-kind="missing">
                    <h4>○ 待补充 · {round.feedback.missing.length}</h4>
                    <ul>{keyedPracticeItems(round.feedback.missing, line => line).map(({ item, key }) => <li key={key}>{coachText(item)}</li>)}</ul>
                  </div>}
                  {!!round.feedback.inconsistent.length && <div className={styles.feedbackBlock} data-kind="inconsistent">
                    <h4>! 需修正 · {round.feedback.inconsistent.length}</h4>
                    <ul>{round.feedback.conflictDetails?.length ? keyedPracticeItems(round.feedback.conflictDetails,
                      conflict => JSON.stringify([conflict.basisId, conflict.answerQuote, conflict.reason]),
                    ).map(({ item: conflict, key }) => {
                      const file = round.feedback?.citations.find(item => item.citationId === conflict.basisId);
                      const principle = round.feedback?.knowledge.find(item => item.knowledgeId === conflict.basisId);
                      return <li key={key}>
                        <q>{conflict.answerQuote}</q> {coachText(conflict.reason)}
                        {file && <p>{file.filePath.split("/").pop()} · 第 {file.lineStart}–{file.lineEnd} 行</p>}
                        {principle && <p>{principle.title}</p>}
                      </li>;
                    }) : keyedPracticeItems(round.feedback.inconsistent, line => line).map(({ item, key }) => <li key={key}>{coachText(item)}</li>)}</ul>
                  </div>}
                </div>
                {!round.feedback.covered.length && !round.feedback.inconsistent.length && !round.feedback.missing.length &&
                  <p className={styles.empty}>本轮点评没有保存诊断条目。</p>}
                {!!round.feedback.reviewSuggestion && <div className={styles.suggestion}><strong>改进建议</strong> {coachText(round.feedback.reviewSuggestion)}</div>}
              </section>}

              {nextRound && <p className={styles.transition}>
                <span aria-hidden="true">↓</span> 第 {round.turnIndex + 2} 轮 · {nextRound.kind === "follow_up" ? "追问" : "下一问"}
              </p>}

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
                <p id="practice-answer-hint" className={styles.hint}>可直接输入并提交回答。草稿按账号暂存在此标签页，提交后先保存回答，再生成点评。</p>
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
    </div>
  </div>;
}

function SavedPracticeAnswer({ answer, openInitially, quote }: { answer: string; openInitially: boolean; quote: AnswerQuote | null }) {
  const [defaultOpen] = useState(openInitially || !!quote);
  const mark = useRef<HTMLElement>(null);
  useEffect(() => {
    const target = mark.current;
    if (!target) return;
    const details = target.closest("details");
    if (details) details.open = true;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "center" });
  }, [quote?.start, quote?.text]);
  return <details className={styles.savedDetails} open={defaultOpen}>
    <summary><strong>你的回答</strong><span>已保存 · 可收起</span></summary>
    <div className={styles.answerSaved}>{quote ? <>
      {answer.slice(0, quote.start)}<mark className={styles.answerMark} ref={mark} tabIndex={-1}>{quote.text}</mark>{answer.slice(quote.start + quote.text.length)}
    </> : answer}</div>
  </details>;
}

const issueTypes: IssueStatus[] = ["covered", "missing", "inconsistent"];
const issueLabels = { covered: "已解决", missing: "仍待补", inconsistent: "需修正" };
type Counts = Record<IssueStatus, number>;

function Distribution({ counts, summary = false }: { counts: Counts; summary?: boolean }) {
  const nonempty = issueTypes.filter(type => counts[type] > 0);
  if (!nonempty.length) return null;
  const labels = summary ? issueLabels : { covered: "已讲清", missing: "待补充", inconsistent: "需修正" };
  return <div className={styles.distribution} role="img"
    aria-label={(summary ? "小结问点分布" : "本轮点评分布") + "，" + nonempty.map(type => `${labels[type]} ${counts[type]} 项`).join("，")}>
    {nonempty.map(type => <span key={type} data-kind={type} style={{ flexGrow: counts[type] }} />)}
  </div>;
}

function PracticeSummaryReview({ summary, selectedIssueId, onSelectIssue, quote, originQuote, answerButtons, onOpenAnswer, heading, filter, onFilter, nextStep }: {
  summary: PracticeSummary; nextStep: string; selectedIssueId: string | null; onSelectIssue(id: string | null): void;
  heading: RefObject<HTMLHeadingElement | null>; filter: IssueStatus | null; onFilter(value: IssueStatus | null): void;
  quote: AnswerQuote | null; originQuote: AnswerQuote | null;
  answerButtons: RefObject<Map<number, HTMLButtonElement>>; onOpenAnswer(turnIndex: number): void;
}) {
  const answerButton = (turnIndex: number) => <button type="button" ref={button => {
    if (button) answerButtons.current.set(turnIndex, button);
    else answerButtons.current.delete(turnIndex);
  }} onClick={() => onOpenAnswer(turnIndex)}>第 {turnIndex + 1} 轮原回答</button>;
  const items: { id?: string; text: string; state: IssueStatus }[] = summary.issueTrail?.length
    ? summary.issueTrail.map(issue => ({
      id: issue.issueId, text: issue.origin.point || issue.origin.text, state: issue.answerQuote ? "covered" : issue.kind,
    })) : [
      ...summary.remaining.map(text => ({ text, state: "missing" as const })),
      ...summary.inconsistent.map(text => ({ text, state: "inconsistent" as const })),
      ...(summary.resolvedIssues ?? []).map(issue => ({ text: issue.text, state: "covered" as const })),
    ];
  const counts: Counts = { covered: 0, missing: 0, inconsistent: 0 };
  for (const item of items) counts[item.state]++;
  const visible = filter && counts[filter] ? items.filter(item => item.state === filter) : items;
  return <section className={styles.summary} aria-label="练习小结">
    <header className={styles.summaryHeader}><h2 ref={heading} tabIndex={-1}>练习小结</h2><span>已回答 {summary.answeredTurns} 轮</span></header>
    <Distribution counts={counts} summary />
    {issueTypes.filter(type => counts[type]).length > 1 && <div className={styles.issueFilters} role="group" aria-label="筛选复盘问点">
      <button type="button" aria-pressed={filter === null} onClick={() => onFilter(null)}>全部 {items.length}</button>
      {issueTypes.map(type => counts[type] > 0 && <button type="button" key={type} aria-pressed={filter === type}
        onClick={() => onFilter(type === filter ? null : type)}>
        <span data-kind={type} aria-hidden="true" />{issueLabels[type]} {counts[type]}
      </button>)}
    </div>}
    {items.length > 0 ? <ul className={styles.issueTrail}>
      {keyedPracticeItems(visible, item => item.id ?? JSON.stringify([item.state, item.text])).map(({ item: { id, state, text }, key }) => {
        const selected = selectedIssueId === id;
        const caption = <><strong>{coachText(text)}</strong>
          <span className={styles.issueStatus} data-kind={state} data-resolved={state === "covered"}>{issueLabels[state]}</span></>;
        return <li key={key}>
          {id ? <button type="button" className={styles.issueLine} aria-pressed={selected}
            onClick={() => onSelectIssue(selected ? null : id)}>{caption}</button> : <div className={styles.issueLine}>{caption}</div>}
          {selected && (quote || originQuote) && <div className={styles.issueAnswer}>
            {quote && <>{answerButton(quote.turnIndex)}<blockquote><mark className={styles.answerMark}>{quote.text}</mark></blockquote></>}
            {originQuote && answerButton(originQuote.turnIndex)}
          </div>}
        </li>;
      })}
    </ul> : <p className={styles.empty}>本次点评没有记录待补问点。</p>}
    {nextStep && <p className={styles.suggestion}><strong>下一步</strong> {coachText(nextStep)}</p>}
  </section>;
}

function practiceReportHref(session: InterviewSession) {
  return `/reports/${encodeURIComponent(session.reportId)}#requirement-${encodeURIComponent(session.requirementId)}`;
}

function practiceSourceTitle(kind: ReturnType<typeof practiceTurnSources>["kind"]) {
  if (kind === "feedback") return "本轮点评依据";
  if (kind === "first-related") return "首问关联依据";
  return "本轮题目依据";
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
        const label = compactSourceLabel(item, session.materials);
        const path = sourceRelativePath(item);
        const material = session.materials.find(entry => entry.kind === "project" && entry.id === item.projectVersionId);
        const reference = item.provenance === "reference" || material?.materialRole === "reference";
        return <li className={styles.evidenceItem} key={`${item.citationId}:${index}`}>
          <strong>{label.fileName} · 第 {item.lineStart}{item.lineEnd === item.lineStart ? "" : `–${item.lineEnd}`} 行</strong>
          <span>{label.material} · {reference ? "第三方参考，不计评级" : item.provenance === "portfolio" ? "本人材料" : "报告材料"}</span>
          {(item.citationId || label.fileName !== path) && <p className={styles.sourcePath}>
            {[item.citationId, label.fileName !== path ? path : null].filter(Boolean).join(" · ")}
          </p>}
        </li>;
      })}
    </ul> : !knowledge.length && <p className={styles.empty}>{source.basisId ? "未找到此问点保存的引用。" : kind === "feedback" ? "本轮点评没有保存依据。" : "没有保存对应的依据。"}</p>}
    {!!citations.length && <Link className="action-link" href={practiceReportHref(session)}>核对原报告要求 <span aria-hidden="true">→</span></Link>}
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


