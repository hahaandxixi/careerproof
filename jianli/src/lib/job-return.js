// @ts-check

// A job id arrives as a navigation hint, never as authority. Only the shape the
// routes actually use is accepted; anything else is ignored instead of echoed.
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const CONTROL = /[\u0000-\u001f\u007f]/g;
const MAX_TITLE = 120;
const MAX_PROJECT_VERSIONS = 10;
const JOB_RETURN_BLOCKERS = [
  "sourceReport", "sourceRequirement", "growthTask", "returnPlan", "returnTask",
  "uploadedKind", "recommendationJob", "recommendationPlan",
];

/**
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
export function safeReturnJob(raw) {
  const value = raw?.trim();
  return value && JOB_ID.test(value) ? value : null;
}

/**
 * @param {unknown} raw
 * @returns {string | null}
 */
function safeVersionId(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  return value && VERSION_ID.test(value) ? value : null;
}

/**
 * Version ids arrive as navigation hints; accept only the shape the routes use,
 * deduplicate, cap like the job page, and drop anything else.
 * @param {string | string[] | null | undefined} raw
 * @returns {string[]}
 */
export function safeProjectVersionIds(raw) {
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  /** @type {string[]} */
  const ids = [];
  for (const value of values) {
    const safe = safeVersionId(value);
    if (safe && !ids.includes(safe)) ids.push(safe);
    if (ids.length === MAX_PROJECT_VERSIONS) break;
  }
  return ids;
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
 * @param {string[] | null | undefined} [projectVersionIds]
 * @returns {string}
 */
export function portfolioJobReturnHref(jobId, jobTitle, projectVersionIds) {
  const params = new URLSearchParams({ returnJob: jobId, add: "resume" });
  const title = safeJobTitle(jobTitle);
  if (title) params.set("jobTitle", title);
  for (const id of safeProjectVersionIds(projectVersionIds)) params.append("projectVersionId", id);
  return `/portfolio?${params}`;
}

/**
 * Deep link from the material workspace back to the same job, preselecting the
 * ready version and the job's previously chosen project versions. A valid ready
 * version also lands on the matching section, above the report actions.
 * @param {string} jobId
 * @param {string | null | undefined} [resumeVersionId]
 * @param {string[] | null | undefined} [projectVersionIds]
 * @returns {string}
 */
export function jobReturnHref(jobId, resumeVersionId, projectVersionIds) {
  const base = `/jobs/${encodeURIComponent(jobId)}`;
  const resume = safeVersionId(resumeVersionId);
  const projects = safeProjectVersionIds(projectVersionIds);
  if (!resume && !projects.length) return base;
  const params = new URLSearchParams();
  if (resume) params.set("resumeVersionId", resume);
  for (const id of projects) params.append("projectVersionId", id);
  return `${base}?${params}${resume ? "#job-match" : ""}`;
}

/**
 * Only an explicit job hand-off without report, growth or plan context may
 * return a first resume upload to the same job.
 * @param {Pick<URLSearchParams, "get" | "getAll" | "has"> | null | undefined} query
 * @returns {{ jobId: string, jobTitle: string, projectVersionIds: string[], key: string } | null}
 */
export function jobResumeReturnTarget(query) {
  if (!query || query.get("add") !== "resume") return null;
  if (JOB_RETURN_BLOCKERS.some(key => query.has(key))) return null;
  const jobId = safeReturnJob(query.get("returnJob"));
  if (!jobId) return null;
  const projectVersionIds = safeProjectVersionIds(query.getAll("projectVersionId"));
  return {
    jobId,
    jobTitle: safeJobTitle(query.get("jobTitle")),
    projectVersionIds,
    key: `${jobId}:${projectVersionIds.join(",")}`,
  };
}

/**
 * Explicit CTA from a ready library upload to its matching jobs.
 * @param {string} kind
 * @param {string | null | undefined} versionId
 * @returns {string | null}
 */
export function materialMatchHref(kind, versionId) {
  if (kind !== "resume" && kind !== "project") return null;
  const safe = safeVersionId(versionId);
  if (!safe) return null;
  const params = new URLSearchParams({ match: "1", [kind === "resume" ? "resumeVersionId" : "projectVersionId"]: safe });
  return `/recommendations?${params}`;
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
