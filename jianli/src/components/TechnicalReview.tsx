"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { ApplicationView } from "@/lib/api/client";
import type { MatchReport } from "@/lib/api/domain";
import { completedCount, completedLabel, interviewName, ratingStage } from "@/lib/interview-rounds";
import { displayJobTitle, identityLabel } from "@/lib/demo-display-identity.js";
import { scoreLabels } from "@/lib/recruitment";
import type { MeetingRequest } from "@/lib/scheduling";
import { CandidateProfile, CandidateRail, JobPortrait, MaterialEvidence, reviewQueueOrigin } from "./TechnicalEvidence";
import TechnicalHandoff from "./TechnicalHandoff";
import InterviewRatings, { RatingResults, useMeetings, useStarted, type RatingBuffer } from "./InterviewRatings";
import styles from "./TechnicalReview.module.css";

function History({ rounds }: { rounds: MeetingRequest[] }) {
  return <section className={styles.panel} id="technical-history" aria-label="历史评分">
    <div className={styles.header}><h2>面试评分</h2>
      {!!rounds.length && <span>{completedLabel(completedCount(rounds))}</span>}
    </div>
    {!rounds.length && <p className={styles.empty}>暂无已提交的评分</p>}
    {rounds.map((row, i) => {
      const both = row.ratings?.technical.status === "submitted" && row.ratings?.hr.status === "submitted";
      return <details key={row.id} className={styles.history}>
        <summary>{interviewName(row.roundNumber)}　{row.startsAt && new Date(row.startsAt).toLocaleDateString("zh-CN")}
          <span> · {both ? "双方已评分" : "历史记录"}</span></summary>
        {row.ratings ? <RatingResults ratings={row.ratings} previous={rounds[i - 1]?.ratings} /> :
          row.scores?.map((score, j) => <p key={j}>{scoreLabels[j]}　{score} 分</p>)}
        {row.internalNote && <p>核验意见　{row.internalNote}</p>}
      </details>;
    })}
  </section>;
}

export function ReviewerWorkspace({ jobId, selected, onSelect, children }: {
  jobId: string; selected: string; onSelect: (id: string) => void; children: ReactNode;
}) {
  return <div className={styles.review}>
    <div className={styles.layout}>
      <CandidateRail jobId={jobId} selected={selected} onSelect={onSelect} />
      <div className={styles.main} data-candidate-pane={selected}>{children}</div>
    </div>
  </div>;
}

export default function TechnicalReview({ application, report, disabled, onRefresh, children, buffer, legacyHandoff }: {
  application: ApplicationView; report: MatchReport; disabled: boolean;
  onRefresh: () => Promise<void>; children: ReactNode; buffer: RatingBuffer; legacyHandoff?: ReactNode;
}) {
  const { rows, error, refresh, completed, current } = useMeetings(application.id, application.workflowVersion, !legacyHandoff, buffer);
  const started = useStarted(current?.startsAt);
  const axes = application.technicalAxes?.length ? application.technicalAxes : report.items.map(item => ({
    requirementId: item.requirementId, label: item.skill || item.requirementTitle,
    title: item.requirementTitle || item.skill, base: null,
  }));
  const [chosen, setChosen] = useState("");
  const [notice, setNotice] = useState("");
  const selectedId = axes.find(axis => axis.requirementId === chosen)?.requirementId ?? axes[0]?.requirementId ?? "";
  const nextRound = (completed.at(-1)?.roundNumber ?? 0) + 1;
  const scoring = !!current && !!(current.ratings || current.scores) && started && !application.finalResult && !!buffer[2] &&
    (current.status === "invited" || current.status === "confirmed") && current.interviewerId === buffer[2];
  const waiting = current?.ratings?.technical.status === "submitted";
  const needsFinish = scoring && current?.ratings && !waiting && !current.ratings.technical.interviewFinished;
  const state = application.finalResult ? "已结束" : application.reviewDecision ? "待 HR 反馈" : scoring && current
    ? needsFinish ? "待确认结束" : ratingStage(current.ratings)
    : current?.startsAt ? "已安排面试" : current ? "已转交 HR"
    : completedLabel(completedCount(completed)) ?? (application.transferredToHr ? "已转交 HR" : "待核验");
  const ready = !!rows;
  useEffect(() => {
    if (!ready) return;
    const target = window.location?.hash?.slice(1);
    if (target && ["technical-score", "technical-handoff", "technical-history"].includes(target)) {
      document.getElementById(target)?.scrollIntoView?.({ block: "start" });
    }
  }, [scoring, ready]);

  function chooseRequirement(id: string) {
    setChosen(id);
    const element = typeof document !== "undefined" ? document.getElementById("technical-evidence") : null;
    element?.scrollIntoView?.({ block: "start" });
  }
  function update(text?: string) {
    setNotice(text || (current ? "面试安排已更新。" : "已通知 HR 约面。"));
    refresh();
    void onRefresh();
  }
  const handoff = legacyHandoff ?? (rows && !application.finalResult && <TechnicalHandoff
    key={current ? `${current.id}:${current.status}:${current.version}` : nextRound}
    application={application} disabled={disabled} current={current} nextRound={nextRound} scoring={scoring} started={started}
    onChange={update} />);
  const feedbackDue = !current && !!completed.length && application.canRecommend;
  const historyOnly = !current && completed.length > 0 && !feedbackDue;
  const target = historyOnly ? "technical-history" : "technical-handoff";
  const action = current ? "面试安排"
    : historyOnly ? "查看评分" : feedbackDue ? "提交本轮意见" : application.reviewDecision ? "查看意见" : "填写核验意见";
  const cancelled = rows?.filter(row => row.status === "cancelled") ?? [];
  const changed = application.requirementComparison?.status === "changed" &&
    <p role="status">岗位要求已更新，仍按投递时的要求核验。</p>;
  const cancelledBlock = !!cancelled.length && <details className={styles.cancelled}>
    <summary>已取消的安排</summary>
    {cancelled.map(row => <p key={row.id}>
      {interviewName(row.roundNumber)} · {new Date(row.createdAt).toLocaleDateString("zh-CN")} 发起 · {
        row.cancellationReason === "decline" ? "求职者已放弃" : row.cancellationReason === "no_show" ? "未出席" : "企业已取消"
      }</p>)}
  </details>;

  const origin = reviewQueueOrigin();
  const queue = origin.startsWith("job-") ? `/jobs/${encodeURIComponent(application.jobId)}/applications` : "/";
  return <article className={styles.detail}>
    <header className={styles.title}>
      <h1><span className={styles.candidateName}>{identityLabel(application.candidateName, application.candidateId)}</span> · {needsFinish ? "面试" : scoring ? "面试评分" : "技术核验"}</h1>
      <div><a href={`${queue}#${origin.endsWith("rating") ? "rating" : "mine"}`} className="action-link">返回待办</a>
        {!scoring && (handoff || historyOnly) && <button className={historyOnly ? "btn-secondary" : "btn"} type="button" onClick={() => {
          const section = document.getElementById(target);
          if (historyOnly) {
            const rounds = section?.querySelectorAll("details");
            const latest = rounds?.item(rounds.length - 1);
            if (latest) latest.open = true;
          }
          section?.scrollIntoView?.({ block: "start" });
        }}>{action} ↓</button>}
      </div>
    </header>
        {scoring && current ? <>
          {changed}
          {notice && <p role="status" className={styles.saved}>{notice}</p>}
          <section className={styles.scoreView} id="technical-score" tabIndex={-1} aria-label={needsFinish ? "查看面试" : "技术评分"}>
            <div className={styles.scoreHead}>
              <div>
                <h2>{interviewName(current.roundNumber)} · {needsFinish ? "待确认结束" : waiting ? "已提交评分" : "独立评分"}</h2>
                {!needsFinish && !waiting && <p>双方交齐才算完成本轮。</p>}
              </div>
              {!needsFinish && <span className={styles.badge}>{state}</span>}
            </div>
            <div className={styles.scoring}>
              <div className={styles.panel}>
                <MaterialEvidence axes={axes} application={application} report={report}
                  scoring onChoose={chooseRequirement} chosen={selectedId} />
                {handoff && <section id="technical-handoff" className={styles.handoffSection}>{handoff}</section>}
              </div>
              <section className={styles.panel} aria-label={needsFinish ? "确认面试结束" : "填写技术评分"}>
                <InterviewRatings key={current.id} meeting={current} side="technical" buffer={buffer} busy={disabled}
                  onEvidence={chooseRequirement}
                  onRecheck={lost => { refresh(); if (lost) void onRefresh(); }}
                  onSaved={() => { setNotice(""); refresh(); void onRefresh(); }} />
              </section>
            </div>
          </section>
          {!!completed.length && <History rounds={completed} />}
          {cancelledBlock}
          <section className={styles.tools}>{children}</section>
        </> : <>
          <div className={styles.header}>
            <p>{displayJobTitle(application.jobTitle, application.jobId)}</p>
            <span className={styles.badge}>{feedbackDue ? "待提交本轮意见" : state}</span>
          </div>
          {changed}
          {error ? <p role="alert">{error} <button className="action-link" type="button" onClick={refresh}>重新读取</button></p>
            : !rows && <p role="status">正在读取面试安排…</p>}
          {notice && <p role="status" className={styles.saved}>{notice}</p>}
          <div className={styles.stack} id="technical-review">
            <div className={styles.panel}>
              <MaterialEvidence axes={axes} application={application} report={report}
                scoring={false} onChoose={setChosen} chosen={selectedId} />
              <details className={styles.reference}>
                <summary>查看个人档案和岗位画像</summary>
                <div className={styles.profile}>
                  <CandidateProfile application={application} report={report} state={feedbackDue ? "待提交本轮意见" : state} />
                  <JobPortrait axes={axes} onChoose={chooseRequirement} selectedId={selectedId} />
                </div>
              </details>
              <section id="technical-handoff">{handoff}</section>
            </div>
          </div>
          {rows && !!completed.length && <History rounds={completed} />}
          {cancelledBlock}
          <section className={styles.tools}>{children}</section>
        </>}
  </article>;
}
