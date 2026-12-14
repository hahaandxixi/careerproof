"use client";

import { useSyncExternalStore } from "react";

type PreviewIdentity = { ownerId: string; versionId: string; title: string; versionNumber: number };

// Only the clicked portfolio version lives in this tab. Session changes drop it.
let current: PreviewIdentity | null = null;
let session: AbortSignal | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function clearPreview() {
  current = null;
  session = undefined;
  listeners.forEach(listener => listener());
}

export function rememberPreview(identity: PreviewIdentity, signal: AbortSignal) {
  if (signal.aborted) return;
  session?.removeEventListener("abort", clearPreview);
  session = signal;
  session.addEventListener("abort", clearPreview, { once: true });
  current = identity;
  listeners.forEach(listener => listener());
}

export default function ProjectPreviewIdentity({ ownerId, versionId }: { ownerId: string; versionId: string }) {
  const entry = useSyncExternalStore(subscribe, () => current, () => current);
  if (!entry || entry.ownerId !== ownerId || entry.versionId !== versionId || !entry.title?.trim()
      || !Number.isSafeInteger(entry.versionNumber) || entry.versionNumber < 1) return null;
  return <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
    <strong className="min-w-0 break-words text-lg">{entry.title}</strong>
    <span className="whitespace-nowrap text-sm text-slate-600">第 {entry.versionNumber} 版</span>
  </p>;
}
