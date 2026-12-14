import { cancelPendingHistoryWrites } from "./safe-url-history";

export interface BfcacheAuthGuardOptions {
  onPersistedRestore: () => void;
  onPageHideCancel?: () => void;
}

export function attachBfcacheGuard(onCancelInFlight?: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const page = window;
  const handlePageHide = () => {
    cancelPendingHistoryWrites();
    onCancelInFlight?.();
  };
  page.addEventListener("pagehide", handlePageHide);
  let attached = true;
  return () => {
    if (!attached) return;
    attached = false;
    page.removeEventListener("pagehide", handlePageHide);
    cancelPendingHistoryWrites();
  };
}

export function installBfcacheAuthGuard({
  onPersistedRestore,
  onPageHideCancel,
}: BfcacheAuthGuardOptions): () => void {
  if (typeof window === "undefined") return () => {};

  const page = window;
  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted === true) onPersistedRestore();
  };
  const detach = attachBfcacheGuard(onPageHideCancel);

  page.addEventListener("pageshow", handlePageShow);
  return () => {
    page.removeEventListener("pageshow", handlePageShow);
    detach();
  };
}
