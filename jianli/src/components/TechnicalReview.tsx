"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import type { ApplicationView } from "@/lib/api/client";
import type { MatchReport } from "@/lib/api/domain";
import { completedCount, completedLabel, interviewName, ratingStage } from "@/lib/interview-rounds";
import { scoreLabels } from "@/lib/recruitment";
import type { MeetingRequest } from "@/lib/scheduling";
import { CandidateProfile, CandidateRail, JobPortrait, MaterialEvidence } from "./TechnicalEvidence";
import TechnicalHandoff from "./TechnicalHandoff";
import InterviewRatings, { RatingResults, useMeetings, useStarted, type RatingBuffer } from "./InterviewRatings";
import styles from "./TechnicalReview.module.css";

function History({ rounds }: { rounds: MeetingRequest[] }) {
  return <section className={styles.panel} id="technical-history">
    <div className={styles.header}><h2>面试评分</h2>
      {!!rounds.length && <span>{completedLabel(completedCount(rounds))}</span>}
    </div>
    {!rounds.length && <p className={styles.empty}>暂无已提交的评分</p>}
    {rounds.map((row, i) => <details key={row.id} open={i === rounds.length - 1} className={styles.history}>
      <summary>{interviewName(row.roundNumber)}　{row.startsAt && new Date(row.startsAt).toLocaleDateString("zh-CN")}
        <span> · {row.ratings ? "双方已评分" : "历史记录"}</span></summary>
      {row.ratings ? <RatingResults ratings={row.ratings} previous={rounds[i - 1]?.ratings} /> :
        row.scores?.map((score, j) => <p key={j}>{scoreLabels[j]}　{score} 分</p>)}
      {row.internalNote && <p>核验意见　{row.internalNote}</p>}
    </details>)}
  </section>;
}

export default function TechnicalReview({ application, report, disabled, onRefresh, children, buffer }: {
  application: ApplicationView; report: MatchReport; disabled: boolean;
  onRefresh: () => Promise<void>; children: ReactNode; buffer: RatingBuffer;
}) {
  const { rows, error, refresh, completed, current } = useMeetings(application.id, application.workflowVersion);
  const started = useStarted(current?.startsAt);
  const axes = application.technicalAxes ?? [];
  const [chosen, setChosen] = useState("");
  const [notice, setNotice] = useState("");
  const nextRound = (completed.at(-1)?.roundNumber ?? 0) + 1;
  const scoring = !!(current?.ratings || current?.scores) && started && !application.finalResult;
  const waiting = current?.ratings?.technical.status === "submitted";
  const state = application.finalResult ? "已结束" : scoring && current
    ? `${interviewName(current.roundNumber)} · ${ratingStage(current.ratings)}`
    : current?.startsAt ? "已安排面试" : current ? "已转交 HR" : completedLabel(completedCount(completed)) ?? "待核验";
  useEffect(() => {
    if (scoring && window.location.hash === "#technical-score") {
      document.getElementById("technical-score")?.scrollIntoView({ block: "start" });
    }
  }, [scoring]);

  function showEvidence(id: string) {
    setChosen(id);
    document.getElementById("technical-evidence")?.scrollIntoView({ block: "nearest" });
  }
  function update(text: string) {
    setNotice(text);
    refresh();
    void onRefresh();
  }
  const handoff = rows && !application.finalResult && <TechnicalHandoff
    key={current ? current.id + current.status : nextRound}
    application={application} disabled={disabled} current={current} nextRound={nextRound} scoring={scoring}
    onChange={() => update(current ? "面试安排已更新。" : "已转交 HR，等待发送面试邀请。")} />;
  const target = scoring ? "technical-score" : current ? "technical-handoff" : completed.length ? "technical-history" : "technical-evidence";
  const action = scoring ? waiting ? "查看评分" : "填写技术评分" : current ? "面试安排" : completed.length ? "查看评分" : "核验与转交";
  return <article className={styles.review}>
    <header className={styles.title}>
      <h1>候选人画像与技术核验</h1>
      <div><Link href="/#mine" className="action-link">返回待办</Link>
        <button className="btn" type="button" onClick={() => document.getElementById(target)?.scrollIntoView({ block: "start" })}>{action} ↓</button>
      </div>
    </header>
    <div className={styles.layout}>
      <CandidateRail application={application} state={state} />
      <div className={styles.main}>
        <div className={styles.profile}>
          <CandidateProfile application={application} report={report} state={state}/>
          {rows && !scoring && <JobPortrait axes={axes} onChoose={showEvidence} partial={application.partialShare} />}
        </div>
        {application.requirementComparison?.status === "changed" &&
          <p role="status">岗位要求后来有变动，这里按投递时的要求核验。</p>}
        {error ? <p role="alert">{error} <button className="action-link" type="button" onClick={refresh}>重新读取</button></p>
          : !rows ? <p role="status">正在读取面试安排…</p>
          : !scoring && <History rounds={completed} />}
        {notice && <p role="status" className={styles.saved}>{notice}</p>}
        <div className={scoring ? styles.scoring : styles.stack} id="technical-score">
          <div className={styles.panel}>
            <MaterialEvidence key={current?.id ?? "review"} axes={axes} application={application} report={report}
              scoring={scoring} onChoose={setChosen} chosen={chosen} />
            <section id="technical-handoff">
              {!current && completed.length > 0 && handoff ? <details className={styles.again}>
                <summary>请 HR 安排{interviewName(nextRound)}</summary>{handoff}
              </details> : handoff}
            </section>
          </div>
          {scoring && current && <section className={styles.panel}>
            <InterviewRatings key={current.id} meeting={current} side="technical" buffer={buffer} busy={disabled}
              onEvidence={showEvidence} onSaved={() => update("技术评分已保存。")} />
          </section>}
        </div>
        {scoring && !!completed.length && <History rounds={completed} />}
        {rows?.some(row => row.status === "cancelled") && <details className={styles.cancelled}>
          <summary>已取消的安排</summary>
          {rows.filter(row => row.status === "cancelled").map(row => <p key={row.id}>
            {interviewName(row.roundNumber)} · {new Date(row.createdAt).toLocaleDateString("zh-CN")} 发起</p>)}
        </details>}
        <section className={styles.tools}>{children}</section>
      </div>
    </div>
  </article>;
}
