// A tab return often emits visibilitychange, pageshow and focus together.
// Only the restored page should refresh, never the initial pageshow.
export function watchJobReturns(refresh: () => void, session?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextRefresh = 0;
  const visible = () => document.visibilityState === "visible" && !session?.aborted;
  const schedule = () => {
    if (!visible() || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!visible()) return;
      nextRefresh = Date.now() + 1000;
      refresh();
    }, Math.max(100, nextRefresh - Date.now()));
  };
  const restored = (event: PageTransitionEvent) => { if (event.persisted) schedule(); };
  const stop = () => {
    if (timer !== undefined) clearTimeout(timer);
    window.removeEventListener("focus", schedule);
    window.removeEventListener("pageshow", restored);
    document.removeEventListener("visibilitychange", schedule);
    session?.removeEventListener("abort", stop);
  };
  if (session?.aborted) return;
  window.addEventListener("focus", schedule);
  window.addEventListener("pageshow", restored);
  document.addEventListener("visibilitychange", schedule);
  session?.addEventListener("abort", stop, { once: true });
  return stop;
}
