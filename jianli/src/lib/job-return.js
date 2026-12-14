// @ts-check

// A job id arrives as a navigation hint, never as authority. Only the shape the
// routes actually use is accepted; anything else is ignored instead of echoed.
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const CONTROL = /[\u0000-\u001f\u007f]/g;
const MAX_TITLE = 120;

/**
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
export function safeReturnJob(raw) {
  const value = raw?.trim();
  return value && JOB_ID.test(value) ? value : null;
}

/**
 * @param {string | null | undefined} raw
 * @returns {string}
 */
export function safeJobTitle(raw) {
  const value = raw?.replace(CONTROL, " ").replace(/\s+/g, " ").trim() ?? "";
  return value.slice(0, MAX_TITLE);
}

/**
 * Deep link from a job back into the material workspace with its return context.
 * @param {string} jobId
 * @param {string | null | undefined} [jobTitle]
 * @returns {string}
 */
export function portfolioJobReturnHref(jobId, jobTitle) {
  const params = new URLSearchParams({ returnJob: jobId });
  const title = safeJobTitle(jobTitle);
  if (title) params.set("jobTitle", title);
  return `/portfolio?${params}`;
}

/**
 * Deep link from the material workspace back to the same job, preselecting the
 * ready version so the job page keeps the choice the visitor just made.
 * @param {string} jobId
 * @param {string | null | undefined} [resumeVersionId]
 * @returns {string}
 */
export function jobReturnHref(jobId, resumeVersionId) {
  const base = `/jobs/${encodeURIComponent(jobId)}`;
  return resumeVersionId ? `${base}?${new URLSearchParams({ resumeVersionId })}` : base;
}

/**
 * The newest parsed resume version decides whether the return button is actionable.
 * @param {ReadonlyArray<{ versions: ReadonlyArray<{ id: string, status: string, versionNumber: number, createdAt: string }> }>} resumes
 * @returns {string | null}
 */
export function latestReadyResumeVersion(resumes) {
  const ready = resumes.flatMap(resume => resume.versions)
    .filter(version => version.status === "completed")
    .map(version => ({ id: version.id, number: version.versionNumber, at: Date.parse(version.createdAt) || 0 }))
    .sort((left, right) => right.at - left.at || right.number - left.number);
  return ready[0]?.id ?? null;
}

/** Query suffix that carries the return context across a parse-task page. */
/**
 * @param {string | null | undefined} jobId
 * @param {string | null | undefined} [jobTitle]
 * @returns {string}
 */
export function jobReturnQuery(jobId, jobTitle) {
  const safe = safeReturnJob(jobId);
  if (!safe) return "";
  const params = new URLSearchParams({ returnJob: safe });
  const title = safeJobTitle(jobTitle);
  if (title) params.set("jobTitle", title);
  return `?${params}`;
}
