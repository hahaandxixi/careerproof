// 传智杯44：投递展示口径。状态/回复文案与“下一动作”集中在这里，
// 供 ApplicationList 卡片与回归测试共用；文案不把查看或下载推断为录用进展。
export const APPLICATION_STATUS_TEXT: Record<string, string> = {
  submitted: "已投递",
  viewed: "企业已查看",
  downloaded: "简历下载已交付",
  replied: "企业已回复",
  withdrawn: "已撤回授权",
};

export const APPLICATION_REPLY_TEXT: Record<string, string> = {
  interview: "面试邀请",
  continue: "继续沟通",
  declined: "暂不推进",
};

// 每种状态给求职者一个此刻能执行的下一步，只说动作，不复述状态。
export const APPLICATION_NEXT_ACTION: Record<string, string> = {
  submitted: "等待企业查看，稍后可刷新状态。",
  viewed: "等待企业回复即可。",
  downloaded: "等待企业回复即可，无需重复投递。",
  replied: "阅读企业回复并按其内容跟进。",
  withdrawn: "如需继续该岗位，可重新确认授权后再次投递。",
};

export function applicationStatusText(status: string): string {
  return APPLICATION_STATUS_TEXT[status] ?? status;
}

export function applicationReplyText(kind: string): string {
  return APPLICATION_REPLY_TEXT[kind] ?? kind;
}

export function applicationReplyInfo(item: { replyKind?: string | null; events?: readonly { type: string; at: string }[] }) {
  const event = (item.events ?? []).filter(value => value.type === "replied" && Number.isFinite(Date.parse(value.at)))
    .reduce<{ at: string } | null>((latest, value) => !latest || Date.parse(value.at) > Date.parse(latest.at) ? value : latest, null);
  return { kind: item.replyKind ? applicationReplyText(item.replyKind) : "回复类型未记录", at: event?.at ?? null };
}

export const RESULT_LABELS = {
  passed: "面试通过", declined: "面试未通过", closed_without_interview: "未进入面试 · 已结束",
} as const;

export function latestApplicationAction<T extends {
  status: string;
  replyText?: string | null;
  finalResult?: { kind: keyof typeof RESULT_LABELS; at: string } | null;
  events?: { type: string; at: string }[];
}>(items: readonly T[]): T | undefined {
  let best: T | undefined;
  let latest = -Infinity;
  for (const item of items) {
    if (item.status === "withdrawn" || item.events?.some(event => event.type === "withdrawn")) continue;
    if (!item.finalResult && !(item.status === "replied" && item.replyText?.trim())) continue;
    const at = item.finalResult ? item.finalResult.at : applicationReplyInfo(item).at;
    const time = Date.parse(at ?? "");
    if (!best || time > latest) {
      best = item;
      latest = Number.isFinite(time) ? time : -Infinity;
    }
  }
  return best;
}

export function applicationNextAction(status: string): string {
  return APPLICATION_NEXT_ACTION[status] ?? "刷新投递状态获取最新进展。";
}
