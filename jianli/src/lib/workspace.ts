export type Workspace = {
  id: string;
  name: string;
  role: "owner" | "hr" | "reviewer";
  code: string;
  departmentId?: string | null;
  departmentName?: string | null;
};

const KEY_PREFIX = "careerproof-workspace:";

function workspaceKey(userId: string): string {
  return KEY_PREFIX + userId;
}

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function isWorkspace(value: unknown): value is Workspace {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && row.id.length > 0 &&
    typeof row.name === "string" &&
    (row.role === "owner" || row.role === "hr" || row.role === "reviewer") &&
    typeof row.code === "string";
}

export function readWorkspace(userId: string): Workspace | null {
  const store = sessionStore();
  if (!store) return null;
  try {
    const raw = store.getItem(workspaceKey(userId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isWorkspace(parsed)) return null;
    return {
      id: parsed.id, name: parsed.name, role: parsed.role, code: parsed.code,
      departmentId: parsed.departmentId, departmentName: parsed.departmentName,
    };
  } catch {
    return null;
  }
}

export function saveWorkspace(userId: string, value: Workspace | null): void {
  const store = sessionStore();
  if (!store) return;
  try {
    const key = workspaceKey(userId);
    if (value === null) {
      store.removeItem(key);
      return;
    }
    if (!isWorkspace(value)) {
      store.removeItem(key);
      return;
    }
    store.setItem(key, JSON.stringify({
      id: value.id,
      name: value.name,
      role: value.role,
      code: value.code,
      departmentId: value.departmentId,
      departmentName: value.departmentName,
    }));
  } catch {
    // Storage can be blocked in private or embedded contexts; selection is best-effort.
  }
}
