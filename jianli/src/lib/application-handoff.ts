import type { ApplicationView } from "./api/client";

type ReviewedApplication = ApplicationView & { workflowVersion: number; transferredToHr: boolean };

export function canChangeHandoff(application: ApplicationView): application is ReviewedApplication {
  const { canTransfer, transferredToHr, workflowVersion, report, status } = application;
  return canTransfer === true && typeof transferredToHr === "boolean" &&
    typeof workflowVersion === "number" && Number.isSafeInteger(workflowVersion) && workflowVersion >= 0 &&
    ["viewed", "downloaded", "replied"].includes(status) &&
    !!report && report.id === application.reportId && report.jobId === application.jobId;
}

type WriteHandoff = (path: string, options: RequestInit) => Promise<ApplicationView>;
export type HandoffResult = "confirmed" | "conflict" | "unavailable" | "unknown";

export async function updateApplicationHandoff(application: ApplicationView, write: WriteHandoff): Promise<HandoffResult> {
  if (!canChangeHandoff(application)) return "unavailable";
  const { id, jobId, reportId, workflowVersion: version } = application;
  const transferred = !application.transferredToHr;
  try {
    const receipt = await write(`/applications/${encodeURIComponent(id)}/handoff`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version, transferred }),
    });
    // A write receipt is a summary. Only the board's authorized refresh can restore the fixed report.
    if (receipt.id !== id || receipt.jobId !== jobId || receipt.reportId !== reportId || receipt.status === "withdrawn") {
      return "unavailable";
    }
    return receipt.transferredToHr === transferred && (receipt.workflowVersion ?? -1) > version
      ? "confirmed" : "unknown";
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status === 409) return "conflict";
    if (status && [401, 403, 404, 410].includes(status)) return "unavailable";
    return "unknown";
  }
}
