"use client";

import { useEffect } from "react";
import { useAuth } from "./AuthProvider";
import { beginMatch, flushMatchEvents, matchIdentity, startFromQuickLink } from "@/lib/matching-funnel";

export default function MatchingJourney() {
  const { status, user } = useAuth();
  useEffect(() => {
    if (status === "loading" || status === "error") return;
    matchIdentity(user?.role ?? null, user?.id);
    if (user?.role && user.role !== "student") return;
    const url = new URL(window.location.href);
    if ((url.pathname === "/portfolio" && url.searchParams.get("match") === "1")
      || (["/login", "/register"].includes(url.pathname) && url.searchParams.get("next") === "/portfolio?match=1")) {
      startFromQuickLink(user?.role === "student");
    }
    function resume() {
      if (document.visibilityState === "visible") void flushMatchEvents();
    }
    resume();
    function start(event: MouseEvent) {
      if (event.button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const trigger = event.target instanceof Element && event.target.closest("[data-match-start]");
      if (trigger && !trigger.matches(":disabled")) beginMatch(user?.role === "student");
    }
    document.addEventListener("click", start, true);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      document.removeEventListener("click", start, true);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [status, user?.role, user?.id]);
  return null;
}
