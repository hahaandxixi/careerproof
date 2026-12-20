"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { saveWorkspace } from "@/lib/workspace";
import { api, ApiError, errorMessage, setApiSessionUser, type CurrentUser, type UserRole } from "@/lib/api/client";

type AuthStatus = "loading" | "authenticated" | "unauthenticated" | "error";

interface AuthContextValue {
  user: CurrentUser | null;
  status: AuthStatus;
  error: string;
  login(email: string, password: string, identityKey?: string): Promise<CurrentUser>;
  register(payload: {
    email: string;
    password: string;
    displayName: string;
    role: Exclude<UserRole, "admin">;
  }): Promise<{ user: CurrentUser; identityKey?: string }>;
  logout(): Promise<void>;
  reload(): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const SESSION_CHANGE_KEY = "careerproof-session";

function publishSessionChange() {
  try {
    window.localStorage.setItem(SESSION_CHANGE_KEY, crypto.randomUUID());
  } catch {
    // Focus and visibility can still recheck the session if storage is blocked.
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [error, setError] = useState("");
  const operation = useRef(0);
  const lastBackgroundSync = useRef(0);
  const syncInFlight = useRef(false);

  const reload = useCallback(async () => {
    const currentOperation = ++operation.current;
    setError("");
    try {
      let current: CurrentUser | null = null;
      if (typeof api.getSession === "function") {
        const session = await api.getSession();
        if (currentOperation !== operation.current) return;
        if (session.authenticated && session.user) {
          current = session.user;
        } else if (session.hasRefreshSession) {
          current = await api.getMe();
        }
      } else {
        current = await api.getMe();
      }
      if (currentOperation !== operation.current) return;
      setApiSessionUser(current?.id ?? null);
      if (current) {
        setUser(current);
        setStatus("authenticated");
      } else {
        setUser(null);
        setStatus("unauthenticated");
      }
    } catch (reason) {
      if (currentOperation !== operation.current) return;
      if (reason instanceof ApiError && reason.status === 401) {
        setApiSessionUser(null);
        setUser(null);
        setStatus("unauthenticated");
      } else {
        setError(errorMessage(reason));
        // A failed background read cannot confirm that the signed-in user changed.
        setStatus(previous => previous === "authenticated" ? previous : "error");
      }
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const sessionChanged = (event: StorageEvent) => {
      if (event.key !== SESSION_CHANGE_KEY) return;
      setApiSessionUser(null);
      setUser(null);
      setStatus("loading");
      void reload();
    };
    window.addEventListener("storage", sessionChanged);
    return () => window.removeEventListener("storage", sessionChanged);
  }, [reload]);

  useEffect(() => {
    // Another tab may have logged in, logged out, or switched accounts while
    // this tab was hidden. Coalesce bursty focus/pageshow/visibility events
    // (3s cooldown + single-flight) so switching tabs never triggers duplicate
    // /auth/me bursts.
    const SYNC_COOLDOWN_MS = 3000;
    const synchronize = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (syncInFlight.current || now - lastBackgroundSync.current < SYNC_COOLDOWN_MS) return;
      lastBackgroundSync.current = now;
      syncInFlight.current = true;
      void reload().finally(() => {
        syncInFlight.current = false;
      });
    };
    window.addEventListener("focus", synchronize);
    window.addEventListener("pageshow", synchronize);
    document.addEventListener("visibilitychange", synchronize);
    return () => {
      window.removeEventListener("focus", synchronize);
      window.removeEventListener("pageshow", synchronize);
      document.removeEventListener("visibilitychange", synchronize);
    };
  }, [reload]);

  useEffect(() => {
    // A stale request can arrive after another tab has renewed shared cookies.
    // Confirm the current session before replacing the visible account state.
    const expired = () => { void reload(); };
    window.addEventListener("careerproof:session-expired", expired);
    return () => window.removeEventListener("careerproof:session-expired", expired);
  }, [reload]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      status,
      error,
      async login(email, password, identityKey) {
        ++operation.current;
        const data = await api.login({ email, password, identityKey });
        if (data.user.role === "enterprise") saveWorkspace(data.user.id, null);
        ++operation.current;
        publishSessionChange();
        setUser(data.user);
        setError("");
        setStatus("authenticated");
        return data.user;
      },
      async register(payload) {
        ++operation.current;
        const data = await api.register(payload);
        ++operation.current;
        publishSessionChange();
        setUser(data.user);
        setError("");
        setStatus("authenticated");
        return data;
      },
      async logout() {
        ++operation.current;
        await api.logout();
        ++operation.current;
        publishSessionChange();
        setUser(null);
        setError("");
        setStatus("unauthenticated");
      },
      reload,
    }),
    [error, reload, status, user]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
