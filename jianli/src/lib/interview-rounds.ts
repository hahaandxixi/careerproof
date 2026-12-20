/** 轮次按投递分别记录。重发邀请、改期和草稿都不代表已面试。 */
export function interviewName(roundNumber: number) {
  const names = ["一面", "二面", "三面", "四面", "五面", "六面", "七面", "八面", "九面", "十面"];
  return names[roundNumber - 1] ?? `第 ${roundNumber} 次面试`;
}

export function completedCount(rounds: readonly { roundNumber: number; status: string }[]) {
  return new Set(rounds
    .filter(round => round.status === "completed" || round.status === "submitted")
    .map(round => round.roundNumber)
  ).size;
}
