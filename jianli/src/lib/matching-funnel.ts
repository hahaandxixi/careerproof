// A tab keeps the current attempt for up to an hour. Material, account, job
// and request IDs are local joins only. They never leave in a counter request.
type Kind = "resume" | "project";
type Step = "start" | "authenticated" | "submitted" | "parsed" | "upload_failed" |
  "parse_failed" | "matched" | "empty" | "match_failed" | "job_open" | "report_ready" | "applied";
type Journey = {
  id: string; at: number; owner?: string; seen: Step[]; kind?: Kind; request?: string;
  version?: string; jobs: string[]; reports: string[];
};
type Observation = { journeyId: string; step: Step; kind?: Kind; at: number };
type State = { active?: Journey; pending: Observation[] };
const key = "cp.match.attempt.v2";
const maxAge = 60 * 60 * 1000;
let student: string | undefined;
let sending: Promise<void> | undefined;
let retryAfter = 0;

export function closeAttempt() {
  retryAfter = 0;
  try { sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
}

function read(): State {
  if (typeof window !== "undefined") {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw) {
        const state = JSON.parse(raw) as State;
        const cutoff = Date.now() - maxAge;
        if (state.active && state.active.at <= cutoff) delete state.active;
        state.pending = state.pending.filter(item => item.at > cutoff);
        return state;
      }
    } catch { /* Measurement cannot block the form. */ }
  }
  return { pending: [] };
}

function save(state: State) {
  try { sessionStorage.setItem(key, JSON.stringify(state)); return true; }
  catch { return false; }
}

async function sendPending() {
  // Ack in order. If an earlier event is lost, later steps cannot become
  // an invisible journey without a start. The API deduplicates replays.
  while (Date.now() >= retryAfter) {
    const event = read().pending[0];
    if (!event) return;
    const { journeyId, step, kind } = event;
    try {
      const response = await fetch("/backend/api/v1/matching-funnel/events", {
        method: "POST", credentials: "same-origin", cache: "no-store", keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ journeyId, step, kind }),
      });
      const state = read();
      const first = state.pending[0];
      // An in-flight response from an old session must never dequeue a new user's step.
      if (first?.journeyId !== journeyId || first.step !== step) continue;
      if (response.status === 429) {
        retryAfter = Date.now() + (Number(response.headers.get("Retry-After")) || 1) * 1000;
        return;
      }
      if (!response.ok) return;
      state.pending.shift();
      if (step === "applied" && state.active?.id === journeyId) delete state.active;
      if (!save(state)) return;
    } catch { return; } // Resume on the next step, reconnect or page visit.
  }
}

export function flushMatchEvents(): Promise<void> {
  sending ??= sendPending().finally(() => { sending = undefined; });
  return sending;
}

function mark(attempt: Journey, step: Step) {
  const state = read();
  state.active = attempt;
  if (!attempt.seen.includes(step)) {
    attempt.seen.push(step);
    state.pending.push({
      journeyId: attempt.id, step, at: attempt.at,
      kind: step === "start" || step === "authenticated" ? undefined : attempt.kind,
    });
  }
  if (save(state)) void flushMatchEvents();
}

export function beginMatch(signedIn: boolean) {
  if (typeof window === "undefined" || !window.crypto?.randomUUID) return;
  const attempt: Journey = {
    id: window.crypto.randomUUID(), at: Date.now(), seen: [], jobs: [], reports: [],
    owner: signedIn ? student : undefined,
  };
  mark(attempt, "start");
  if (signedIn) mark(attempt, "authenticated");
}

export function matchIdentity(role: string | null, userId?: string) {
  const state = read();
  const attempt = state.active;
  student = role === "student" ? userId : undefined;
  if (role && role !== "student" || (attempt?.owner && attempt.owner !== student)
    || (!role && attempt?.seen.includes("authenticated"))) {
    closeAttempt();
    return;
  }
  if (attempt && role === "student") {
    attempt.owner = student;
    mark(attempt, "authenticated");
  }
}

export function startFromQuickLink(signedIn: boolean) {
  if (!read().active) beginMatch(signedIn);
}

export function submittedMaterial(kind: Kind, requestId: string) {
  let attempt = read().active;
  if (!attempt || (attempt.request && attempt.request !== requestId)) {
    beginMatch(true);
    attempt = read().active;
  }
  if (!attempt) return;
  mark(attempt, "authenticated");
  attempt.kind = kind;
  attempt.request = requestId;
  mark(attempt, "submitted");
  return attempt.id;
}

export function uploadOutcome(attemptId: string | undefined, version?: string, error?: unknown) {
  const state = read();
  const attempt = state.active;
  if (!attempt || attempt.id !== attemptId) return;
  if (version) {
    attempt.version = version;
    save(state);
  } else {
    const status = (error as { status?: number } | undefined)?.status;
    // A disconnected client may already have committed an upload. Only a
    // definite rejection counts as failed, not a timeout or a 5xx response.
    if (status && status >= 400 && status < 500 && status !== 408) mark(attempt, "upload_failed");
  }
}

export function parseOutcome(version: string, success: boolean) {
  const attempt = read().active;
  if (attempt && attempt.version === version) mark(attempt, success ? "parsed" : "parse_failed");
}

export function matchingOutcome(versions: string[], found: number | null) {
  const attempt = read().active;
  if (!attempt?.version || !versions.includes(attempt.version) || !attempt.seen.includes("parsed")) return;
  mark(attempt, found === null ? "match_failed" : found > 0 ? "matched" : "empty");
}

export function matchedJob(job: string, versions: string[]) {
  const attempt = read().active;
  if (!attempt?.version || !versions.includes(attempt.version) || !attempt.seen.includes("matched")) return;
  if (!attempt.jobs.includes(job)) attempt.jobs.push(job);
  mark(attempt, "job_open");
}

export function matchedReport(id: string, job: string, versions: string[]) {
  const attempt = read().active;
  if (!attempt?.version || !versions.includes(attempt.version) || !attempt.jobs.includes(job)) return;
  if (!attempt.reports.includes(id)) attempt.reports.push(id);
  mark(attempt, "report_ready");
}

export function appliedReport(id: string) {
  const attempt = read().active;
  if (attempt?.reports.includes(id)) mark(attempt, "applied");
}
