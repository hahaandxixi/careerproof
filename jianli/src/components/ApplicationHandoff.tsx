"use client";

import { useState } from "react";
import type { ApplicationView } from "@/lib/api/client";
import { canChangeHandoff } from "@/lib/application-handoff";
import { displayJobTitle, identityLabel } from "@/lib/demo-display-identity.js";

export default function ApplicationHandoff({ application, disabled, saving, onConfirm }: {
  application: ApplicationView;
  disabled: boolean;
  saving: boolean;
  onConfirm(): void;
}) {
  const [confirming, setConfirming] = useState(false);
  if (!canChangeHandoff(application)) return null;

  const revoke = application.transferredToHr;
  const action = revoke ? "撤销转交" : "转交 HR";
  const promptId = `handoff-${application.id}`;
  return <section aria-label="招聘交接" aria-busy={saving} className="space-y-3 border-y border-brand-line bg-[var(--paper-bg)] py-3 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="font-semibold text-brand-ink">招聘交接</h3>
        <p role="status" className="text-brand-secondary">
          {saving ? "正在更新交接状态…" : revoke ? "已转交 HR" : "未转交 HR"}
        </p>
      </div>
      <button type="button" className="btn-secondary" aria-expanded={confirming}
        aria-controls={confirming ? promptId : undefined} disabled={disabled || saving}
        onClick={() => setConfirming(value => !value)}>{confirming ? "取消" : action}</button>
    </div>
    {confirming && <div id={promptId} className="space-y-2 border-l-2 border-amber-500 bg-amber-50 px-3 py-3 leading-6 text-amber-950">
      <p className="break-words font-semibold">
        {identityLabel(application.candidateName, application.candidateId)} · {displayJobTitle(application.jobTitle, application.jobId)}
      </p>
      <p>{revoke
        ? "撤销后，本企业 HR 将无法继续查看这份投递。未完成的面试将取消，求职者端会显示已取消。已完成的面试记录保留。"
        : "转交后，本企业 HR 可查看这份投递并安排面试。转交不会自动发送面试邀请。"}</p>
      <button type="button" className="btn" disabled={disabled || saving} aria-describedby={promptId}
        onClick={onConfirm}>确认{action}</button>
    </div>}
  </section>;
}
