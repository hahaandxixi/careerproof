"use client";

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { errorMessage, type ApplicationView } from "@/lib/api/client";
import {
  actRequest,
  createRequest,
  listRequests,
  staff,
  workspaceJobs,
  type MeetingRequest,
  type RequestAction,
  type RequestForm,
  type RequestState,
  type StaffMember,
} from "@/lib/scheduling";
import { interviewLocked, interviewName, completedCount, completedLabel } from "@/lib/interview-rounds";
import styles from "./ReviewInterview.module.css";

export type RequestDialogDraft = {
  format: RequestForm["format"];
  durationMin: string;
  slots: string[];
  slotInput: string;
  focusIds: string[];
  internalNote: string;
  urgent: boolean;
};

export type ReviewInterviewStore = {
  key: string;
  dialogOpen: boolean;
  dialogDraft: RequestDialogDraft | null;
  dialogError: string;
  scoreDrafts: Record<string, string[]>;
  scoreTouched: Record<string, boolean>;
  notice: string;
  error: string;
};

export function createReviewInterviewStore(): ReviewInterviewStore {
  return {
    key: "",
    dialogOpen: false,
    dialogDraft: null,
    dialogError: "",
    scoreDrafts: {},
    scoreTouched: {},
    notice: "",
    error: "",
  };
}

const ACTIVE_STATUSES: readonly RequestState[] = [
  "queued",
  "claimed",
  "needs_update",
  "invited",
  "confirmed",
  "reschedule",
];
const POLL_MS = 15_000;
const MAX_SLOTS = 20;
const SCORE_METRICS = [
  "底层软素质",
  "心理成熟度与稳定性",
  "学习与适应潜力",
  "成果与价值契合",
] as const;

export const INTERVIEW_STATUS_LABELS: Record<RequestState, string> = {
  queued: "待 HR 认领",
  claimed: "已交给 HR",
  needs_update: "待补充时间",
  invited: "邀请已发出",
  confirmed: "面试已安排",
  reschedule: "待改期",
  cancelled: "已取消",
  revoked: "已撤回",
  completed: "已完成",
};

const FORMAT_LABELS: Record<RequestForm["format"], string> = {
  video: "视频面试",
  onsite: "现场面试",
  phone: "电话面试",
};

const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "long",
  day: "numeric",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  return dateTimeFormatter.format(new Date(time));
}

function makeShortcutSlot(dayOffset: number, hour: number): string {
  const date = new Date();
  date.setDate(date.getDate() + dayOffset);
  date.setHours(hour, 0, 0, 0);
  return date.toISOString();
}

function parseSlotInput(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  const time = Date.parse(text);
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString();
}

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values)).sort();
}

function normalizeServerScores(scores: (number | null)[] | null | undefined): string[] {
  const values = Array.isArray(scores) ? scores : [];
  return [0, 1, 2, 3].map(index => {
    const value = values[index];
    return value === null || value === undefined ? "" : String(value);
  });
}

export function defaultRoundNumber(
  application: ApplicationView,
  requests: readonly MeetingRequest[] = [],
): number {
  const appointmentRounds = (application.appointments ?? [])
    .map(item => item.roundNumber)
    .filter(round => Number.isInteger(round) && round > 0);

  const valid = requests.filter(
    request => request.applicationId === application.id &&
      Number.isInteger(request.roundNumber) && request.roundNumber > 0,
  );
  if (!valid.length) return Math.max(0, ...appointmentRounds) + 1;
  const highest = Math.max(...valid.map(request => request.roundNumber));
  const latest = valid
    .filter(request => request.roundNumber === highest)
    .sort((a, b) => Date.parse(b.createdAt || "") - Date.parse(a.createdAt || "") || b.id.localeCompare(a.id))[0];
  return latest && (latest.status === "cancelled" || latest.status === "revoked")
    ? highest
    : highest + 1;
}

function createDialogDraft(): RequestDialogDraft {
  return {
    format: "video",
    durationMin: "45",
    slots: [],
    slotInput: "",
    focusIds: [],
    internalNote: "",
    urgent: false,
  };
}

function statusForError(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

export default function ReviewInterview({
  application,
  disabled = false,
  onRefreshSelected,
  onActiveChange,
  stateStore,
}: {
  application: ApplicationView;
  disabled?: boolean;
  onRefreshSelected?: () => Promise<unknown> | void;
  onActiveChange?: (active: boolean) => void;
  stateStore?: ReviewInterviewStore;
}) {
  const localStoreRef = useRef<ReviewInterviewStore | null>(null);
  if (!localStoreRef.current) localStoreRef.current = createReviewInterviewStore();
  const store = stateStore ?? localStoreRef.current;
  const storeKey = `${application.id}:${application.reportId}`;
  if (store.key !== storeKey) {
    store.key = storeKey;
    store.dialogOpen = false;
    store.dialogDraft = null;
    store.dialogError = "";
    store.scoreDrafts = {};
    store.scoreTouched = {};
    store.notice = "";
    store.error = "";
  }

  const applicationId = application.id;
  const withdrawn = application.status === "withdrawn";
  const workflowVersion = application.workflowVersion;
  const report = application.report &&
    application.report.id === application.reportId &&
    application.report.jobId === application.jobId
    ? application.report
    : undefined;
  const focusMap = new Map<string, { id: string; label: string }>();
  for (const item of report?.items ?? []) {
    const id = item?.requirementId;
    if (typeof id !== "string" || !id || focusMap.has(id)) continue;
    focusMap.set(id, {
      id,
      label: item.requirementTitle || item.skill || id,
    });
  }
  const focusOptions = Array.from(focusMap.values());
  const focusLabelMap = new Map(focusOptions.map(option => [option.id, option.label]));

  const mountedRef = useRef(false);
  const [requests, setRequests] = useState<MeetingRequest[] | null>(null);
  const [requestsError, setRequestsError] = useState("");
  const [accessLost, setAccessLost] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const loadGeneration = useRef(0);

  const [open, setOpen] = useState<boolean>(() => store.dialogOpen && !!store.dialogDraft);
  const [draft, setDraft] = useState<RequestDialogDraft | null>(() => store.dialogDraft ?? null);
  const [dialogError, setDialogErrorState] = useState<string>(() => store.dialogError || "");
  const [notice, setNoticeState] = useState<string>(() => store.notice || "");
  const [actionError, setActionErrorState] = useState<string>(() => store.error || "");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [acting, setActing] = useState<RequestAction["action"] | null>(null);
  const actingRef = useRef(false);
  const [scoreDrafts, setScoreDrafts] = useState<Record<string, string[]>>(
    () => ({ ...store.scoreDrafts }),
  );
  const [scoreError, setScoreError] = useState("");
  const [slotError, setSlotError] = useState("");
  const [timePanel, setTimePanel] = useState<{
    requestId: string;
    mode: "update" | "reschedule";
  } | null>(null);
  const [extraSlots, setExtraSlots] = useState<string[]>([]);
  const [extraSlotInput, setExtraSlotInput] = useState("");
  const [timeError, setTimeError] = useState("");
  const [cancelConfirmId, setCancelConfirmId] = useState<string | null>(null);
  const [staffLoad, setStaffLoad] = useState<{
    state: "idle" | "loading" | "ready" | "empty" | "error";
    hrs: StaffMember[];
    error: string;
  }>({ state: "idle", hrs: [], error: "" });
  const [staffRetry, setStaffRetry] = useState(0);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const dialogFocusReturn = useRef<HTMLElement | null>(null);
  const closeDialogRef = useRef<() => void>(() => {});
  const onRefreshRef = useRef(onRefreshSelected);
  onRefreshRef.current = onRefreshSelected;
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  function updateNotice(value: string) {
    store.notice = value;
    setNoticeState(value);
  }
  function updateActionError(value: string) {
    store.error = value;
    setActionErrorState(value);
  }
  function updateDialogError(value: string) {
    store.dialogError = value;
    setDialogErrorState(value);
  }
  function patchDraft(patch: Partial<RequestDialogDraft>) {
    setDraft(previous => {
      if (!previous) return previous;
      const next = { ...previous, ...patch };
      store.dialogDraft = next;
      return next;
    });
  }

  async function refreshAndReload() {
    try {
      await onRefreshRef.current?.();
    } catch {
      // The board owns authorization failures; the request list below still reloads.
    }
    if (mountedRef.current) setReloadTick(value => value + 1);
  }

  async function handleActionFailure(error: unknown, options?: { keepDialog?: boolean }) {
    const status = statusForError(error);
    if (status !== null && [401, 403, 404, 410].includes(status)) {
      setRequests([]);
      setRequestsError("当前投递授权已变化，无法继续读取约面信息。");
      setAccessLost(true);
      store.scoreDrafts = {};
      store.scoreTouched = {};
      setScoreDrafts({});
      store.dialogOpen = false;
      store.dialogDraft = null;
      setOpen(false);
      setDraft(null);
      updateNotice("");
      updateActionError("当前投递授权已变化，已清除约面信息。");
      if (!options?.keepDialog) updateDialogError("当前投递授权已变化。");
      await refreshAndReload();
      return;
    }
    if (status === 409) {
      const message = "约面记录或投递状态已更新，正在刷新当前候选人，请核对后再操作。";
      if (options?.keepDialog) updateDialogError(message);
      else updateActionError(message);
      await refreshAndReload();
      return;
    }
    const message = errorMessage(error) || "操作失败，请稍后重试。";
    if (options?.keepDialog) updateDialogError(message);
    else updateActionError(message);
  }

  // Only read interview requests after this opened report mounts. Poll with cleanup
  // and clear displayed request data when authorization or the application version changes.
  useEffect(() => {
    if (withdrawn) {
      setRequests([]);
      setRequestsError("");
      setAccessLost(true);
      store.scoreDrafts = {};
      store.scoreTouched = {};
      setScoreDrafts({});
      setOpen(false);
      store.dialogOpen = false;
      store.dialogDraft = null;
      setDraft(null);
      setTimePanel(null);
      setCancelConfirmId(null);
      store.notice = "";
      store.error = "";
      setNoticeState("");
      setActionErrorState("");
      return;
    }
    let cancelled = false;
    const generation = ++loadGeneration.current;
    setRequests(null);
    setRequestsError("");
    setAccessLost(false);
    async function fetchRequests() {
      try {
        const result = await listRequests(applicationId);
        if (cancelled || generation !== loadGeneration.current) return;
        const rows = (Array.isArray(result) ? result : []).filter(
          item => item && item.applicationId === applicationId,
        );
        setRequests(rows);
        setRequestsError("");
        setAccessLost(false);
      } catch (error) {
        if (cancelled || generation !== loadGeneration.current) return;
        const status = statusForError(error);
        if (status !== null && [401, 403, 404, 410].includes(status)) {
          setRequests([]);
          setRequestsError("当前投递授权已变化，无法继续读取约面信息。");
          setAccessLost(true);
          store.scoreDrafts = {};
          store.scoreTouched = {};
          setScoreDrafts({});
        } else {
          setRequestsError(errorMessage(error) || "暂时无法读取约面进度，请稍后重试。");
        }
      }
    }
    void fetchRequests();
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void fetchRequests();
    }, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [applicationId, withdrawn, workflowVersion, reloadTick, store]);

  const sortedRequests = [...(requests ?? [])].sort((a, b) =>
    (b.roundNumber - a.roundNumber) ||
    (Date.parse(b.createdAt || "") - Date.parse(a.createdAt || "")) ||
    b.id.localeCompare(a.id),
  );
  const historyRequests = [...(requests ?? [])].sort((a, b) =>
    (a.roundNumber - b.roundNumber) ||
    (Date.parse(a.createdAt || "") - Date.parse(b.createdAt || "")) ||
    a.id.localeCompare(b.id),
  );
  const activeRequest = sortedRequests.find(request => ACTIVE_STATUSES.includes(request.status)) ?? null;
  const requestsLoaded = requests !== null;
  const hasActiveRequest = !!activeRequest;
  const completedInterviews = completedCount([...(requests ?? []), ...(application.appointments ?? [])]);
  const nextRoundNumber = defaultRoundNumber(application, requests ?? []);

  useEffect(() => {
    onActiveChangeRef.current?.(withdrawn ? false : requestsLoaded ? hasActiveRequest : false);
  }, [withdrawn, requestsLoaded, hasActiveRequest]);
  useEffect(() => {
    if (!requests) return;
    let changed = false;
    for (const request of requests) {
      if (store.scoreTouched[request.id]) continue;
      const server = normalizeServerScores(request.scores);
      const current = store.scoreDrafts[request.id];
      if (!current || current.some((value, index) => value !== server[index])) {
        store.scoreDrafts[request.id] = server;
        changed = true;
      }
    }
    if (changed) setScoreDrafts({ ...store.scoreDrafts });
  }, [requests, store]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setStaffLoad({ state: "loading", hrs: [], error: "" });
    (async () => {
      try {
        const assignments = await workspaceJobs();
        if (cancelled) return;
        const assignment = (Array.isArray(assignments) ? assignments : [])
          .find(item => item && item.jobId === application.jobId);
        if (!assignment || !assignment.enterpriseId) {
          setStaffLoad({ state: "empty", hrs: [], error: "" });
          return;
        }
        const members = await staff(assignment.enterpriseId);
        if (cancelled) return;
        const hrs = (Array.isArray(members) ? members : [])
          .filter(member => member && member.role === "hr" && typeof member.userId === "string" && member.userId);
        if (!hrs.length) {
          setStaffLoad({ state: "empty", hrs: [], error: "" });
          return;
        }
        setStaffLoad({ state: "ready", hrs, error: "" });
      } catch (error) {
        if (cancelled) return;
        setStaffLoad({
          state: "error",
          hrs: [],
          error: errorMessage(error) || "暂时无法读取 HR 名单，请稍后重试。",
        });
      }
    })();
    return () => { cancelled = true; };
  }, [open, staffRetry, application.jobId, store]);

  function closeDialog(restoreFocus = true) {
    if (!store.dialogOpen) return;
    store.dialogOpen = false;
    store.dialogDraft = null;
    store.dialogError = "";
    setOpen(false);
    setDraft(null);
    setDialogErrorState("");
    setStaffLoad({ state: "idle", hrs: [], error: "" });
    setSlotError("");
    setTimePanel(null);
    setExtraSlots([]);
    setExtraSlotInput("");
    setTimeError("");
    setCancelConfirmId(null);
    const target = dialogFocusReturn.current ?? triggerRef.current;
    dialogFocusReturn.current = null;
    if (restoreFocus && target && typeof target.focus === "function") target.focus();
  }
  closeDialogRef.current = closeDialog;

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus?.();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeDialogRef.current();
    };
    if (typeof document !== "undefined") document.addEventListener("keydown", onKeyDown);
    return () => {
      if (typeof document !== "undefined") document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function openDialog() {
    if (disabled || submittingRef.current || actingRef.current) return;
    const active = typeof document !== "undefined" ? document.activeElement as HTMLElement | null : null;
    dialogFocusReturn.current = triggerRef.current ?? active;
    const next = store.dialogDraft ?? createDialogDraft();
    store.dialogOpen = true;
    store.dialogDraft = next;
    store.dialogError = "";
    setDialogErrorState("");
    setDraft(next);
    setOpen(true);
    updateNotice("");
    updateActionError("");
    setSlotError("");
    setTimePanel(null);
    setCancelConfirmId(null);
  }

  function handleDialogKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
      return;
    }
    if (event.key !== "Tab") return;
    const root = dialogRef.current;
    if (!root || typeof root.querySelectorAll !== "function") return;
    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [href], [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(element => element.tabIndex !== -1);
    if (!focusable.length) {
      event.preventDefault();
      root.focus?.();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === root)) {
      event.preventDefault();
      last.focus?.();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus?.();
    }
  }

  function addDraftSlot(slotValue?: string) {
    if (!draft) return;
    const raw = slotValue ?? draft.slotInput;
    const parsed = parseSlotInput(raw);
    if (!parsed) {
      setSlotError("请选择有效的日期和时间。");
      return;
    }
    if (Date.parse(parsed) <= Date.now()) {
      setSlotError("请选择将来的时间。");
      return;
    }
    if (draft.slots.length >= MAX_SLOTS && !draft.slots.includes(parsed)) {
      setSlotError(`最多填写 ${MAX_SLOTS} 个可选时段。`);
      return;
    }
    setSlotError("");
    if (draft.slots.includes(parsed)) {
      patchDraft({ slotInput: "" });
      return;
    }
    patchDraft({ slots: uniqueSorted([...draft.slots, parsed]), slotInput: "" });
  }

  function removeDraftSlot(slot: string) {
    if (!draft) return;
    patchDraft({ slots: draft.slots.filter(value => value !== slot) });
  }

  function toggleFocusId(id: string) {
    if (!draft) return;
    const next = draft.focusIds.includes(id)
      ? draft.focusIds.filter(value => value !== id)
      : [...draft.focusIds, id];
    patchDraft({ focusIds: next });
  }

  function addExtraSlot(slotValue?: string) {
    const raw = slotValue ?? extraSlotInput;
    const parsed = parseSlotInput(raw);
    if (!parsed) {
      setTimeError("请选择有效的日期和时间。");
      return;
    }
    if (Date.parse(parsed) <= Date.now()) {
      setTimeError("请选择将来的时间。");
      return;
    }
    if (extraSlots.length >= MAX_SLOTS && !extraSlots.includes(parsed)) {
      setTimeError(`最多填写 ${MAX_SLOTS} 个可选时段。`);
      return;
    }
    setTimeError("");
    setExtraSlots(uniqueSorted([...extraSlots, parsed]));
    setExtraSlotInput("");
  }

  function removeExtraSlot(slot: string) {
    setExtraSlots(previous => previous.filter(value => value !== slot));
  }

  function buildCreatePayload(): { payload: RequestForm | null; error: string } {
    if (!draft) return { payload: null, error: "请填写约面信息。" };
    const durationMin = Number(draft.durationMin);
    if (!String(draft.durationMin).trim() || !Number.isInteger(durationMin) || durationMin < 15 || durationMin > 180) {
      return { payload: null, error: "面试时长需为 15–180 分钟的整数。" };
    }
    if (draft.format !== "video" && draft.format !== "onsite" && draft.format !== "phone") {
      return { payload: null, error: "请选择面试形式。" };
    }
    if (typeof workflowVersion !== "number" || !Number.isSafeInteger(workflowVersion)) {
      return { payload: null, error: "暂时无法确认当前投递版本，请刷新后重试。" };
    }
    if (staffLoad.state !== "ready" || !staffLoad.hrs.length) {
      return { payload: null, error: "本企业暂未配置可用的 HR，请先配置 HR 后再约面。" };
    }
    const allowedFocus = new Set(focusOptions.map(option => option.id));
    const focusEvidenceIds = Array.from(new Set(draft.focusIds)).filter(id => allowedFocus.has(id));
    return {
      payload: {
        version: workflowVersion,
        roundNumber: nextRoundNumber,
        hrId: staffLoad.hrs.length === 1 ? staffLoad.hrs[0].userId : null,
        format: draft.format,
        durationMin,
        preferredSlots: uniqueSorted(draft.slots),
        focusEvidenceIds,
        internalNote: draft.internalNote.trim(),
        urgent: draft.urgent,
      },
      error: "",
    };
  }

  async function submitCreate() {
    if (disabled || submittingRef.current || actingRef.current) return;
    const { payload, error } = buildCreatePayload();
    if (!payload) {
      updateDialogError(error);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    updateDialogError("");
    try {
      await createRequest(application.id, payload);
      store.dialogOpen = false;
      store.dialogDraft = null;
      store.dialogError = "";
      dialogFocusReturn.current = null;
      if (mountedRef.current) {
        setOpen(false);
        setDraft(null);
        setStaffLoad({ state: "idle", hrs: [], error: "" });
        setSlotError("");
      }
      updateActionError("");
      updateNotice("已通知 HR。正式邀请将由 HR 发送。");
      await refreshAndReload();
    } catch (failure) {
      if (!mountedRef.current) return;
      await handleActionFailure(failure, { keepDialog: true });
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  }

  async function runAction(
    request: MeetingRequest,
    payload: Omit<RequestAction, "version">,
    successMessage: string,
  ) {
    if (disabled || actingRef.current || submittingRef.current) return;
    if (typeof workflowVersion !== "number" || !Number.isSafeInteger(workflowVersion)) {
      updateActionError("暂时无法确认当前投递版本，请刷新后重试。");
      return;
    }
    actingRef.current = true;
    setActing(payload.action);
    updateActionError("");
    try {
      await actRequest(request.id, { version: workflowVersion, ...payload } as RequestAction);
      store.notice = successMessage;
      store.error = "";
      if (mountedRef.current) {
        setNoticeState(successMessage);
        setActionErrorState("");
        setTimePanel(null);
        setExtraSlots([]);
        setExtraSlotInput("");
        setTimeError("");
        setCancelConfirmId(null);
        setScoreError("");
      }
      await refreshAndReload();
    } catch (failure) {
      if (!mountedRef.current) return;
      await handleActionFailure(failure);
    } finally {
      actingRef.current = false;
      if (mountedRef.current) setActing(null);
    }
  }

  function submitTimePanel(request: MeetingRequest) {
    if (!timePanel) return;
    const existing = uniqueSorted(request.preferredSlots ?? []);
    const additions = uniqueSorted(extraSlots);
    const combined = uniqueSorted([...existing, ...additions]);
    if (timePanel.mode === "update") {
      const newSlots = additions.filter(slot => !existing.includes(slot));
      if (!newSlots.length) {
        setTimeError("请至少添加一个新的可约时间。");
        return;
      }
      void runAction(
        request,
        { action: "update", preferredSlots: combined },
        "已补充可约时间并通知 HR 继续安排。",
      );
      return;
    }
    if (!combined.length) {
      setTimeError("请先添加至少一个可约时间。");
      return;
    }
    void runAction(
      request,
      { action: "reschedule", preferredSlots: combined },
      "已提交改期时间，等待 HR 重新发出邀请。",
    );
  }

  function changeScore(requestId: string, index: number, value: string) {
    const previous = store.scoreDrafts[requestId] ?? ["", "", "", ""];
    const next = [...previous];
    next[index] = value;
    store.scoreTouched[requestId] = true;
    store.scoreDrafts[requestId] = next;
    setScoreDrafts({ ...store.scoreDrafts });
    setScoreError("");
  }

  function parseScoreValues(requestId: string, requireAll: boolean): {
    scores: (number | null)[] | null;
    error: string;
  } {
    const raw = scoreDrafts[requestId] ?? normalizeServerScores(undefined);
    const scores: (number | null)[] = [];
    for (let index = 0; index < 4; index++) {
      const text = (raw[index] ?? "").trim();
      if (!text) {
        if (requireAll) {
          return { scores: null, error: `请填写「${SCORE_METRICS[index]}」评分。` };
        }
        scores.push(null);
        continue;
      }
      if (!/^\d+$/.test(text)) {
        return { scores: null, error: `「${SCORE_METRICS[index]}」需为 0–100 的整数。` };
      }
      const value = Number(text);
      if (!Number.isSafeInteger(value) || value < 0 || value > 100) {
        return { scores: null, error: `「${SCORE_METRICS[index]}」需在 0–100 之间。` };
      }
      scores.push(value);
    }
    return { scores, error: "" };
  }

  function submitScores(request: MeetingRequest, submit: boolean) {
    if (request.ratings) return;
    const parsed = parseScoreValues(request.id, submit);
    if (!parsed.scores) {
      setScoreError(parsed.error);
      return;
    }
    if (submit && parsed.scores.some(value => value === null)) {
      setScoreError("提交前请完成四项评分。");
      return;
    }
    setScoreError("");
    void runAction(
      request,
      { action: "score", scores: parsed.scores, submit },
      submit ? "评分已提交，本轮面试已完成。" : "评分草稿已保存，尚未提交。",
    );
  }

  const locked = disabled || submitting || !!acting;

  function renderSlotEditor(options: {
    inputValue: string;
    onInputChange: (value: string) => void;
    onAdd: (value?: string) => void;
    slots: string[];
    onRemove: (slot: string) => void;
    error: string;
  }) {
    return (
      <>
        <div className={styles.inlineRow}>
          <label>
            添加可约时间
            <input
              type="datetime-local"
              className="field"
              value={options.inputValue}
              disabled={locked}
              onChange={event => options.onInputChange(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn-secondary"
            disabled={locked}
            onClick={() => options.onAdd()}
          >
            添加时间
          </button>
        </div>
        <div className={styles.shortcuts} aria-label="快捷添加可约时间">
          <span>快捷：</span>
          {[
            ["明天 10:00", 1, 10],
            ["明天 14:00", 1, 14],
            ["后天 10:00", 2, 10],
          ].map(([label, day, hour]) => (
            <button
              key={String(label)}
              type="button"
              className={styles.shortcutButton}
              disabled={locked}
              onClick={() => options.onAdd(makeShortcutSlot(Number(day), Number(hour)))}
            >
              {label}
            </button>
          ))}
        </div>
        {options.slots.length > 0 && (
          <ul className={styles.chipList} aria-label="已添加的可约时间">
            {options.slots.map(slot => (
              <li key={slot} className={styles.chip}>
                <span>{formatDateTime(slot)}</span>
                <button
                  type="button"
                  disabled={locked}
                  aria-label={`移除时间 ${formatDateTime(slot)}`}
                  onClick={() => options.onRemove(slot)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {options.error && <p role="alert" className={styles.error}>{options.error}</p>}
      </>
    );
  }

  function renderDialog() {
    if (!open || !draft) return null;
    const titleId = `review-interview-dialog-title-${application.id}`.replace(/[^a-zA-Z0-9_-]/g, "");
    const descriptionId = `${titleId}-description`;
    const submitDisabled = locked || staffLoad.state !== "ready";
    const dialogNode = (
      <div
        className={styles.backdrop}
        onMouseDown={event => {
          if (event.target === event.currentTarget) closeDialog();
        }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          tabIndex={-1}
          className={styles.dialog}
          onKeyDown={handleDialogKeyDown}
        >
          <header className={styles.dialogHead}>
            <div>
              <h2 id={titleId}>请 HR 约面 · {interviewName(nextRoundNumber)}</h2>
              <p id={descriptionId}>HR 将联系这位候选人。</p>
            </div>
            <button
              type="button"
              className={styles.closeButton}
              disabled={false}
              onClick={() => closeDialog()}
            >
              关闭
            </button>
          </header>

          <div className={styles.formGrid}>
            <div className={styles.pair}>
              <label className={styles.fieldRow}>
                <span>面试时长（分钟）</span>
                <input
                  type="number"
                  className="field"
                  min={15}
                  max={180}
                  step={5}
                  disabled={locked}
                  value={draft.durationMin}
                  onChange={event => patchDraft({ durationMin: event.target.value })}
                />
              </label>
              <label className={styles.fieldRow}>
                <span>面试形式</span>
                <select
                  className="field"
                  disabled={locked}
                  value={draft.format}
                  onChange={event => patchDraft({ format: event.target.value as RequestForm["format"] })}
                >
                  {Object.entries(FORMAT_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className={styles.fieldRow}>
              {staffLoad.state === "loading" && <span role="status">正在确认 HR…</span>}
              {staffLoad.state === "empty" && <span role="status">请联系管理员先让 HR 加入企业。</span>}
              {staffLoad.state === "error" && <span role="alert">{staffLoad.error}</span>}
              {staffLoad.state === "ready" && (staffLoad.hrs.length === 1
                ? <span>交给 HR · {staffLoad.hrs[0].displayName}，由对方联系求职者。</span>
                : <span>优先交给岗位指定的 HR，未指定时由一名 HR 认领。</span>)}
            </div>
            {staffLoad.state === "error" && (
              <div>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={locked}
                  onClick={() => setStaffRetry(value => value + 1)}
                >
                  重试读取 HR
                </button>
              </div>
            )}
            <div className={styles.fieldRow}>
              <span className={styles.fieldLabel}>建议可约时间（可选）</span>
              {renderSlotEditor({
                inputValue: draft.slotInput,
                onInputChange: value => patchDraft({ slotInput: value }),
                onAdd: (value?: string) => addDraftSlot(value),
                slots: draft.slots,
                onRemove: removeDraftSlot,
                error: slotError,
              })}
            </div>

            <label className={styles.checkLine}>
              <input
                type="checkbox"
                checked={draft.urgent}
                disabled={locked}
                onChange={event => patchDraft({ urgent: event.target.checked })}
              />
              <span>加急，请 HR 优先处理</span>
            </label>

            <label className={styles.fieldRow}>
              <span>内部备注（仅 HR 可见，不会告知求职者）</span>
              <textarea
                className="field"
                maxLength={4000}
                disabled={locked}
                placeholder="例如：请重点了解订单系统的并发处理经验。"
                value={draft.internalNote}
                onChange={event => patchDraft({ internalNote: event.target.value })}
              />
            </label>

            <details className={styles.focusDetails}>
              <summary>面试关注点（可选 · 已选 {draft.focusIds.length} 项）</summary>
              <fieldset className={styles.focusList}>
                <legend>来自本次固定报告的岗位要求</legend>
                {focusOptions.length === 0 ? (
                  <p className={styles.help}>本次固定报告中没有可选择的岗位要求。</p>
                ) : focusOptions.map(option => (
                  <label key={option.id} className={styles.focusItem}>
                    <input
                      type="checkbox"
                      checked={draft.focusIds.includes(option.id)}
                      disabled={locked}
                      onChange={() => toggleFocusId(option.id)}
                    />
                    <span>{option.label}</span>
                  </label>
                ))}
              </fieldset>
            </details>

            {dialogError && <p role="alert" className={styles.error}>{dialogError}</p>}
          </div>

          <footer className={styles.dialogFoot}>
            <div className={styles.dialogActions}>
              <button
                type="button"
                className="btn-secondary"
                disabled={locked}
                onClick={() => closeDialog()}
              >
                取消
              </button>
              <button
                type="button"
                className="btn"
                disabled={submitDisabled}
                onClick={() => void submitCreate()}
              >
                {submitting ? "正在通知 HR…" : "通知 HR 约面"}
              </button>
            </div>
          </footer>
        </div>
      </div>
    );
    const target = typeof document !== "undefined" && document.body ? document.body : null;
    return target ? createPortal(dialogNode, target) : dialogNode;
  }

  function renderRound(request: MeetingRequest) {
    const active = request.id === activeRequest?.id;
    const startsAtTime = request.startsAt ? Date.parse(request.startsAt) : NaN;
    const started = Number.isFinite(startsAtTime) && startsAtTime <= Date.now();
    const focusLabels = request.focusLabels?.length
      ? request.focusLabels
      : (request.focusEvidenceIds ?? [])
        .map(id => focusLabelMap.get(id))
        .filter((label): label is string => !!label);
    const facts: { label: string; value: string }[] = [
      {
        label: "负责 HR",
        value: request.assigneeName?.trim() || (request.assigneeHrId ? "已分配" : "待认领"),
      },
      {
        label: "形式与时长",
        value: `${FORMAT_LABELS[request.format] ?? request.format} · ${request.durationMin} 分钟`,
      },
    ];
    if (request.interviewerName?.trim()) {
      facts.push({ label: "面试官", value: request.interviewerName.trim() });
    }
    if (request.preferredSlots?.length) {
      facts.push({
        label: "可约时间",
        value: request.preferredSlots.map(slot => formatDateTime(slot)).join("、"),
      });
    }
    if (request.startsAt) {
      facts.push({
        label: "约定时间",
        value: formatDateTime(request.startsAt) + (request.location ? ` · ${request.location}` : ""),
      });
    } else if (request.location) {
      facts.push({ label: "地点", value: request.location });
    }
    if (request.feedback?.trim()) {
      facts.push({ label: "HR 反馈", value: request.feedback.trim() });
    }
    if (focusLabels.length) {
      facts.push({ label: "面试关注点", value: focusLabels.join("、") });
    }
    if (request.internalNote?.trim()) {
      facts.push({ label: "内部备注（仅企业可见）", value: request.internalNote.trim() });
    }
    if (request.candidateMessage?.trim()) {
      facts.push({ label: "候选人可见说明", value: request.candidateMessage.trim() });
    }
    const showTimePanel = !!active && timePanel?.requestId === request.id;
    const existingSlots = request.preferredSlots ?? [];
    const serverScoreValues = normalizeServerScores(request.scores);
    const draftScoreValues = scoreDrafts[request.id] ?? serverScoreValues;
    const hasServerScores = serverScoreValues.some(value => value !== "");
    const scoreableStatus = request.status === "invited" || request.status === "confirmed";
    const canScore = active && scoreableStatus && started;
    const showScoreSection = scoreableStatus || request.status === "completed";
    const secondarySummary = request.status === "needs_update"
      ? "补充时间 / 取消约面"
      : scoreableStatus
        ? "改期 / 取消约面"
        : "取消约面";

    return (
      <article
        className={styles.round}
        aria-label={`${interviewName(request.roundNumber)}记录`}
        data-active={active ? "true" : undefined}
      >
        <div className={styles.progressHead}>
          <h4 className={styles.roundTitle}>{interviewName(request.roundNumber)}</h4>
          <div className={styles.flags}>
            {active && request.urgent && <span className={styles.flag}>加急</span>}
            {active && request.overdue && <span className={styles.flag}>已超时</span>}
            <span className={styles.status} data-status={request.status}>
              {INTERVIEW_STATUS_LABELS[request.status] ?? request.status}
            </span>
          </div>
        </div>

        {(request.startsAt || request.location) && (
          <p className={styles.scheduleLine}>
            {request.startsAt ? `约定时间 ${formatDateTime(request.startsAt)}` : "约定地点"}
            {request.location ? ` · ${request.location}` : ""}
          </p>
        )}

        {showScoreSection && (
          <section className={styles.scoreBox} aria-label="面试评分">
            <h5 className={styles.scoreTitle}>面试评分</h5>
            {request.ratings ? (
              <a className="action-link" href={`/jobs/${encodeURIComponent(application.jobId)}/applications?applicationId=${encodeURIComponent(application.id)}#technical-score`}>
                {request.status === "completed" ? "查看本轮评分" : request.ratings.technical.status === "submitted"
                  ? "已提交，查看进度" : !canScore ? "查看面试安排"
                  : request.ratings.technical.interviewFinished ? "填写技术评分" : "去完成面试"}
              </a>
            ) : request.status === "completed" ? (
              hasServerScores ? (
                <div className={styles.readOnlyScores} aria-label="已提交评分">
                  {SCORE_METRICS.map((label, index) => (
                    <span key={label}>
                      {label}：{serverScoreValues[index] !== "" ? serverScoreValues[index] : "—"}
                    </span>
                  ))}
                </div>
              ) : (
                <p className={styles.help}>本轮已完成，暂无评分记录。</p>
              )
            ) : canScore ? (
              <>
                <p className={styles.help}>
                  每项 0–100 分。提交后计入已完成轮数。
                </p>
                <div className={styles.scoreGrid}>
                  {SCORE_METRICS.map((label, index) => (
                    <label key={label} className={styles.scoreField}>
                      {label}
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={1}
                        inputMode="numeric"
                        disabled={locked}
                        value={draftScoreValues[index] ?? ""}
                        onChange={event => changeScore(request.id, index, event.target.value)}
                      />
                    </label>
                  ))}
                </div>
                {scoreError && <p role="alert" className={styles.error}>{scoreError}</p>}
                <div className={styles.actions}>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={locked}
                    onClick={() => submitScores(request, false)}
                  >
                    保存草稿
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={locked}
                    onClick={() => submitScores(request, true)}
                  >
                    提交评分
                  </button>
                </div>
              </>
            ) : (
              <p className={styles.help}>面试尚未开始。面试结束后再打分。</p>
            )}
          </section>
        )}

        <details className={styles.secondaryBlock}>
          <summary>背景详情</summary>
          <dl className={styles.facts}>
            {facts.map(fact => (
              <div key={fact.label} className={styles.fact}>
                <dt>{fact.label}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </details>

        {active && !interviewLocked(request.ratings) && (
          <details className={styles.secondaryBlock}>
            <summary>{secondarySummary}</summary>
            <div className={styles.actions}>
              {request.status === "needs_update" && (
                <button
                  type="button"
                  className="btn"
                  disabled={locked}
                  aria-expanded={showTimePanel && timePanel?.mode === "update"}
                  onClick={() => {
                    setTimeError("");
                    setExtraSlots([]);
                    setExtraSlotInput("");
                    setTimePanel(previous =>
                      previous?.requestId === request.id && previous.mode === "update"
                        ? null
                        : { requestId: request.id, mode: "update" });
                  }}
                >
                  补充可约时间
                </button>
              )}
              {scoreableStatus && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={locked}
                  aria-expanded={showTimePanel && timePanel?.mode === "reschedule"}
                  onClick={() => {
                    setTimeError("");
                    setExtraSlots([]);
                    setExtraSlotInput("");
                    setTimePanel(previous =>
                      previous?.requestId === request.id && previous.mode === "reschedule"
                        ? null
                        : { requestId: request.id, mode: "reschedule" });
                  }}
                >
                  申请改期
                </button>
              )}
              {request.status === "reschedule" && (
                <p className={styles.help}>
                  已提交改期时间，等待 HR 按新的时间重新发出邀请；如需终止本轮可取消约面。
                </p>
              )}
              {cancelConfirmId !== request.id && (
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={locked}
                  onClick={() => setCancelConfirmId(request.id)}
                >
                  取消约面
                </button>
              )}
            </div>

            {showTimePanel && timePanel && (
              <div className={styles.inlineBox} aria-label={timePanel.mode === "update" ? "补充可约时间" : "申请改期"}>
                <p className={styles.help}>
                  {timePanel.mode === "update"
                    ? "添加新的可约时间后回复 HR，HR 会继续安排。"
                    : "添加改期时间并提交，HR 会重新发出邀请。"}
                </p>
                {renderSlotEditor({
                  inputValue: extraSlotInput,
                  onInputChange: setExtraSlotInput,
                  onAdd: (value?: string) => addExtraSlot(value),
                  slots: extraSlots,
                  onRemove: removeExtraSlot,
                  error: timeError,
                })}
                {existingSlots.length > 0 && (
                  <p className={styles.help}>
                    原可约时间：{existingSlots.map(slot => formatDateTime(slot)).join("、")}
                  </p>
                )}
                <div className={styles.actions}>
                  <button
                    type="button"
                    className="btn"
                    disabled={locked}
                    onClick={() => submitTimePanel(request)}
                  >
                    {timePanel.mode === "update" ? "提交补充时间" : "提交改期申请"}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={locked}
                    onClick={() => {
                      setTimePanel(null);
                      setTimeError("");
                    }}
                  >
                    收起
                  </button>
                </div>
              </div>
            )}

            {cancelConfirmId === request.id && (
              <div className={styles.inlineBox} role="group" aria-label="确认取消约面">
                <p className={styles.help}>
                  取消后本轮约面结束；已发出的面试安排会同步取消，求职者端会显示已取消。
                </p>
                <div className={styles.actions}>
                  <button
                    type="button"
                    className="btn"
                    disabled={locked}
                    onClick={() => void runAction(request, { action: "cancel" }, "本轮约面已取消。")}
                  >
                    确认取消约面
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={locked}
                    onClick={() => setCancelConfirmId(null)}
                  >
                    暂不取消
                  </button>
                </div>
              </div>
            )}
          </details>
        )}
      </article>
    );
  }

  const canOpenDialog = !disabled && !submittingRef.current && !actingRef.current && !accessLost;

  if (withdrawn) return null;

  return (
    <div className={styles.interview} aria-busy={submitting || !!acting || requests === null}>
      {requests === null && !requestsError && (
        <section className={styles.isolation} aria-label="面试约面">
          <div className={styles.isolationCopy}>
            <h3>面试约面</h3>
            <p role="status" className={styles.muted}>正在读取约面进度…</p>
          </div>
        </section>
      )}

      {requests === null && requestsError && (
        <section className={styles.isolation} aria-label="面试约面">
          <div className={styles.isolationCopy}>
            <h3>面试约面</h3>
            <p role="alert" className={styles.error}>{requestsError}</p>
          </div>
          <button
            type="button"
            className="btn-secondary"
            disabled={disabled}
            onClick={() => setReloadTick(value => value + 1)}
          >
            重试读取约面进度
          </button>
        </section>
      )}

      {requests !== null && (
        <>
          {!accessLost && (
            <section className={styles.progress} aria-label="约面进度">
              <div className={styles.summaryHead}>
                <div className={styles.summaryCopy}>
                  <h3 className={styles.progressTitle}>面试记录</h3>
                  {completedInterviews > 0 && <p className={styles.summaryCount} aria-label="已完成轮数">{completedLabel(completedInterviews)}</p>}
                </div>
                {!activeRequest && (
                  <button
                    ref={triggerRef}
                    type="button"
                    className={`btn ${styles.primaryCta}`}
                    disabled={!canOpenDialog}
                    onClick={event => {
                      triggerRef.current = event?.currentTarget ?? triggerRef.current;
                      openDialog();
                    }}
                  >
                    通知 HR 约{interviewName(nextRoundNumber)}
                  </button>
                )}
              </div>
              {historyRequests.length === 0 ? (
                <p className={styles.muted}>
                  由 HR 发送邀请，面试后由你打分。
                </p>
              ) : (
                <ol className={styles.roundHistory} aria-label="轮次历史">
                  {historyRequests.map(request => (
                    <li key={request.id} className={styles.roundItem}>
                      {renderRound(request)}
                    </li>
                  ))}
                </ol>
              )}
            </section>
          )}
          {requestsError && <p role={accessLost ? "alert" : "status"} className={accessLost ? styles.error : styles.help}>{requestsError}</p>}
        </>
      )}

      {notice && <p role="status" className={styles.notice}>{notice}</p>}
      {actionError && <p role="alert" className={styles.error}>{actionError}</p>}

      {renderDialog()}
    </div>
  );
}
