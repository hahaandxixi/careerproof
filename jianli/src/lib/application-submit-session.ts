// 传智杯44：投递提交管线。忙碌期间单飞防重；失败后 busy 归零可直接重试，
// 发布式状态与 application-list-session 同风格，便于无 DOM 回归。
export interface ApplicationSubmitState {
  busy: boolean;
  // 空串表示当前没有需要展示的提示。
  notice: string;
  // 最近一次提交是否成功：决定提示的语义颜色（成功靛蓝/失败玫红）。
  done: boolean;
  // 服务器确认创建的投递 id；空串表示响应未带回可用 id（结果未知时不伪造，
  // 成功入口退回普通列表链接）。仅成功分支会写入。
  applicationId: string;
  receiptUnknown?: true;
  jobClosed?: true;
}

export function createApplicationSubmitSession(
  api: { submit(): Promise<{ id: string }>; errorMessage(error: unknown): string },
  publish: (value: ApplicationSubmitState) => void,
) {
  let inFlight = false;
  return {
    async submit() {
      if (inFlight) return;
      inFlight = true;
      publish({ busy: true, notice: "", done: false, applicationId: "" });
      try {
        const created = await api.submit();
        const applicationId = typeof created?.id === "string" ? created.id : "";
        inFlight = false;
        publish({ busy: false, notice: "投递已确认。企业可查看该次授权时固定的内容。", done: true, applicationId });
      } catch (error) {
        inFlight = false;
        const { status, code, message } = (error as { status?: number; code?: number; message?: string } | null) ?? {};
        // 4098 also covers active applications and report-version conflicts.
        if (status === 409 && message && (code === 4097 || (code === 4098 && message === "岗位已关闭，不能投递"))) {
          publish({ busy: false, notice: message, done: false, applicationId: "", jobClosed: true });
          return;
        }
        const unknown = status === undefined || status < 400 || status === 408 || status >= 500;
        // A lost response does not establish failure; never automatically send again.
        const notice = unknown
          ? `投递结果尚未确认：${api.errorMessage(error)}。请先到“求职工作台”查看；如需重试，将仍使用本次报告版本。`
          : api.errorMessage(error);
        publish({ busy: false, notice, done: false, applicationId: "", ...(unknown ? { receiptUnknown: true } : {}) });
      }
    },
  };
}
