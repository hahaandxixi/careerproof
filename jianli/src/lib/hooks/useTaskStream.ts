"use client";

import { useEffect, useState } from "react";
import { api, errorMessage, type AnalysisTask } from "@/lib/api/client";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const POLL_DELAY_MS = 1800;

export type TaskStreamConnection = "connecting" | "live" | "polling" | "idle";

interface TaskProgressEvent {
  taskId: string;
  status: AnalysisTask["status"];
  progress: number;
  currentStep: string | null;
  errorMessage: string | null;
}

export interface TaskStreamState {
  task: AnalysisTask | null;
  error: string;
  connection: TaskStreamConnection;
  /** null until the first client effect: avoids claiming either capability during SSR. */
  streamSupported: boolean | null;
  /** True once a stream actually reached onopen, so a first-connect failure is not an interruption. */
  streamOpened: boolean;
  terminal: boolean;
  refresh: () => void;
}

/**
 * Shared live view of one analysis task.
 *
 * The contract mirrors the task page: an immediate `GET /analysis-tasks/{id}`,
 * then Server-Sent Events while the task is active. A missing EventSource or a
 * failed stream silently degrades to short polling, and every timer, source and
 * in-flight callback is torn down when the id changes or the component unmounts.
 * It never writes to the request-layer read cache.
 */
export function useTaskStream(taskId: string | null): TaskStreamState {
  const [task, setTask] = useState<AnalysisTask | null>(null);
  const [error, setError] = useState("");
  const [connection, setConnection] = useState<TaskStreamConnection>("idle");
  const [streamSupported, setStreamSupported] = useState<boolean | null>(null);
  const [streamOpened, setStreamOpened] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!taskId) {
      setTask(null);
      setError("");
      setConnection("idle");
      setStreamSupported(typeof EventSource !== "undefined");
      setStreamOpened(false);
      return;
    }

    const activeTaskId = taskId;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let source: EventSource | undefined;
    let mode: TaskStreamConnection = "connecting";
    setError("");
    setConnection("connecting");
    setStreamSupported(typeof EventSource !== "undefined");
    setStreamOpened(false);
    // A manual refresh of the same id keeps the last known snapshot on screen.
    setTask(previous => previous?.id === taskId ? previous : null);

    function stopStream() {
      source?.close();
      source = undefined;
    }

    function schedulePoll() {
      if (!current || timer) return;
      mode = "polling";
      setConnection("polling");
      timer = setTimeout(() => {
        timer = undefined;
        void loadTask(true);
      }, POLL_DELAY_MS);
    }

    function applyEvent(event: MessageEvent<string>) {
      let update: TaskProgressEvent;
      try {
        update = JSON.parse(event.data) as TaskProgressEvent;
      } catch {
        stopStream();
        schedulePoll();
        return;
      }
      if (!current || update.taskId !== taskId || typeof update.status !== "string") return;
      setTask(previous => previous ? {
        ...previous,
        status: update.status,
        progress: update.progress,
        currentStep: update.currentStep,
        errorMessage: update.errorMessage,
      } : previous);
      setError("");
      if (TERMINAL.has(update.status)) {
        stopStream();
        mode = "idle";
        setConnection("idle");
        void loadTask(false);
      }
    }

    function openStream() {
      if (!current || source || typeof EventSource === "undefined") {
        if (typeof EventSource === "undefined") schedulePoll();
        return;
      }
      source = new EventSource(api.analysisTaskEventsUrl(activeTaskId), { withCredentials: true });
      source.onopen = () => {
        if (!current) return;
        mode = "live";
        setConnection("live");
        setStreamOpened(true);
      };
      source.addEventListener("task.progress", applyEvent as EventListener);
      source.addEventListener("task.completed", applyEvent as EventListener);
      source.addEventListener("task.failed", applyEvent as EventListener);
      // task.timeout only ends the live connection; it is not a task failure.
      source.addEventListener("task.timeout", () => {
        stopStream();
        schedulePoll();
      });
      source.onerror = () => {
        stopStream();
        schedulePoll();
      };
    }

    async function loadTask(continueUpdates: boolean) {
      try {
        const value = await api.getAnalysisTask(activeTaskId);
        if (!current) return;
        setTask(value);
        setError("");
        if (TERMINAL.has(value.status)) {
          stopStream();
          mode = "idle";
          setConnection("idle");
        } else if (continueUpdates) {
          if (mode === "polling") schedulePoll();
          else openStream();
        }
      } catch (reason) {
        if (!current) return;
        setError(errorMessage(reason));
        if (continueUpdates) schedulePoll();
      }
    }

    void loadTask(true);
    return () => {
      current = false;
      stopStream();
      if (timer) clearTimeout(timer);
    };
  // A revision intentionally restarts both the initial read and the event stream.
  }, [taskId, revision]);

  return {
    task,
    error,
    connection,
    streamSupported,
    streamOpened,
    terminal: !!task && TERMINAL.has(task.status),
    refresh: () => setRevision(value => value + 1),
  };
}
