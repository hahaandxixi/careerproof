export type CommandId =
  | "nav.home"
  | "nav.evidenceWorkbench"
  | "nav.mcpConsole"
  | "nav.heatmapLab"
  | "nav.jobs"
  | "review.nextClaim"
  | "review.prevClaim"
  | "review.jumpToAstSpan"
  | "palette.select"
  | "shortcuts.toggle"
  | "mcp.revokeTokenStepUp";

export interface AppCommand<TPayload = void> {
  id: CommandId;
  label: string;
  chord?: readonly string[];
  readOnlyForWebMcp: boolean;
  requiresStepUpPasskey?: boolean;
  run(
    payload: TPayload,
    ctx: { traceparent: string; signal: AbortSignal },
  ): Promise<void>;
}

export type CommandAuditEvent = {
  id: CommandId;
  traceparent: string;
} & (
  | { phase: "start" | "success" }
  | { phase: "error" | "aborted"; error: unknown }
);

type AuditHook = (event: CommandAuditEvent) => void;
type CommandChangeListener = (
  id: CommandId,
  entry?: Readonly<AppCommand<unknown>>,
) => void;
const shortcutsDisabledKey = "cp_shortcuts_disabled";

export interface CommandDispatchOptions {
  traceparent?: string;
  signal?: AbortSignal;
  onAudit?: AuditHook;
}

export function isValidTraceparent(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/.test(value)
  );
}

export function generateTraceparent(): string {
  function randomId(length: number): string {
    const bytes = new Uint8Array(length);
    if (typeof globalThis.crypto?.getRandomValues === "function") {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let index = 0; index < length; index++) {
        bytes[index] = Math.floor(Math.random() * 256);
      }
    }
    if (bytes.every((byte) => byte === 0)) bytes[length - 1] = 1;
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  }

  return `00-${randomId(16)}-${randomId(8)}-01`;
}

export class CommandBus {
  private readonly commands = new Map<
    CommandId,
    Readonly<AppCommand<unknown>>
  >();
  private readonly onAudit?: AuditHook;
  private readonly commandListeners = new Set<CommandChangeListener>();
  private readonly shortcutListeners = new Set<() => void>();
  private unsavedShortcutsDisabled?: boolean;

  constructor({ onAudit }: { onAudit?: AuditHook } = {}) {
    this.onAudit = onAudit;
  }

  register<TPayload = void>(command: AppCommand<TPayload>): () => void {
    const { id, label, chord, readOnlyForWebMcp, requiresStepUpPasskey } =
      command;
    const entry = Object.freeze({
      id,
      label,
      chord,
      readOnlyForWebMcp,
      requiresStepUpPasskey,
      run: command.run.bind(command),
    }) as Readonly<AppCommand<unknown>>;
    this.commands.set(entry.id, entry);
    for (const listener of this.commandListeners) listener(id, entry);
    return () => {
      if (this.commands.get(id) !== entry) return;
      this.commands.delete(id);
      for (const listener of this.commandListeners) listener(id);
    };
  }

  subscribeCommands(listener: CommandChangeListener) {
    this.commandListeners.add(listener);
    return () => this.commandListeners.delete(listener);
  }

  getShortcutsDisabled(): boolean | undefined {
    if (this.unsavedShortcutsDisabled !== undefined)
      return this.unsavedShortcutsDisabled;
    if (typeof window === "undefined") return undefined;
    try {
      const value = window.localStorage.getItem(shortcutsDisabledKey);
      if (value === "true" || value === "false") return value === "true";
    } catch {
      // The handler's default applies until a preference is saved.
    }
    return undefined;
  }

  setShortcutsDisabled(disabled: boolean) {
    try {
      window.localStorage.setItem(shortcutsDisabledKey, String(disabled));
      this.unsavedShortcutsDisabled = undefined;
    } catch {
      this.unsavedShortcutsDisabled = disabled;
    }
    for (const listener of this.shortcutListeners) listener();
  }

  syncShortcutStorage(event: StorageEvent) {
    if (event.key !== null && event.key !== shortcutsDisabledKey) return;
    this.unsavedShortcutsDisabled = undefined;
    for (const listener of this.shortcutListeners) listener();
  }

  subscribeShortcuts(listener: () => void) {
    this.shortcutListeners.add(listener);
    return () => {
      this.shortcutListeners.delete(listener);
    };
  }

  list(): Readonly<AppCommand<unknown>>[] {
    return Array.from(this.commands.values());
  }

  has(id: CommandId): boolean {
    return this.commands.has(id);
  }

  listWebMcpReadOnly(): Readonly<AppCommand<unknown>>[] {
    return this.list().filter(
      (command) =>
        command.readOnlyForWebMcp === true && !command.requiresStepUpPasskey,
    );
  }

  async dispatch<TPayload = void>(
    id: CommandId,
    payload?: TPayload,
    options: CommandDispatchOptions = {},
  ): Promise<void> {
    const command = this.commands.get(id);
    const traceparent = isValidTraceparent(options.traceparent)
      ? options.traceparent
      : generateTraceparent();
    const signal = options.signal ?? new AbortController().signal;
    const audit = (event: CommandAuditEvent) => {
      this.onAudit?.(event);
      options.onAudit?.(event);
    };

    audit({ id, traceparent, phase: "start" });
    try {
      signal.throwIfAborted();
      if (!command) throw new Error(`Unregistered command: ${id}`);
      await command.run(payload, { traceparent, signal });
      signal.throwIfAborted();
    } catch (error) {
      audit({
        id,
        traceparent,
        phase: signal.aborted ? "aborted" : "error",
        error,
      });
      throw error;
    }
    audit({ id, traceparent, phase: "success" });
  }
}

const defaultChords: Partial<Record<CommandId, readonly string[]>> = {
  "nav.evidenceWorkbench": ["g", "e"],
  "nav.mcpConsole": ["g", "m"],
  "nav.heatmapLab": ["g", "h"],
  "nav.jobs": ["g", "j"],
  "review.nextClaim": ["j"],
  "review.prevClaim": ["k"],
};

interface ChordKeyHandlerOptions {
  enabled?: boolean;
  chordTimeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
  onError?: (error: unknown, id: CommandId) => void;
}

export interface ShortcutControls {
  setShortcutsEnabled(enabled: boolean): void;
  isShortcutsEnabled(): boolean;
}

function blocksCharacterShortcuts(target: EventTarget | null): boolean {
  const element = target as (Element & { isContentEditable?: boolean }) | null;
  return (
    element?.isContentEditable === true ||
    /^(input|textarea|select)$/i.test(element?.tagName ?? "") ||
    element?.getAttribute?.("role") === "textbox" ||
    Boolean(
      element?.closest?.(
        'input, textarea, select, [role="textbox"], dialog[open], [role="dialog"][aria-modal="true"], .quick-command-dialog',
      ),
    )
  );
}

export function createChordKeyHandler(
  bus: CommandBus,
  {
    enabled = true,
    chordTimeoutMs = 800,
    now = () => performance.now(),
    signal,
    onError,
  }: ChordKeyHandlerOptions = {},
) {
  let pending: { key: string; expiresAt: number } | undefined;

  function setShortcutsEnabled(value: boolean) {
    pending = undefined;
    bus.setShortcutsDisabled(!value);
  }

  function isShortcutsEnabled() {
    const disabled = bus.getShortcutsDisabled();
    return disabled === undefined ? enabled : !disabled;
  }

  function handleKeyDown(event: KeyboardEvent, dispatchSignal = signal) {
    const dispatch = (id: CommandId) => {
      void bus
        .dispatch(id, undefined, { signal: dispatchSignal })
        .catch((error) => onError?.(error, id));
    };
    if (event.repeat || event.defaultPrevented || event.isComposing) {
      pending = undefined;
      return;
    }
    if (
      event.ctrlKey &&
      event.shiftKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.code === "Slash" || event.key === "/" || event.key === "?")
    ) {
      event.preventDefault();
      if (bus.has("shortcuts.toggle")) dispatch("shortcuts.toggle");
      else setShortcutsEnabled(!isShortcutsEnabled());
      return;
    }
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      (event.composedPath?.() ?? [event.target]).some(
        blocksCharacterShortcuts,
      ) ||
      !isShortcutsEnabled()
    ) {
      pending = undefined;
      return;
    }

    const key = event.key.toLowerCase();
    const time = now();
    const prefix =
      pending && time < pending.expiresAt ? pending.key : undefined;
    pending = undefined;
    const bindings = bus
      .list()
      .map(({ id, chord }) => ({ id, keys: chord ?? defaultChords[id] }));
    const match =
      bindings.find(
        ({ keys }) =>
          keys?.length === 2 && keys[0] === prefix && keys[1] === key,
      ) ?? bindings.find(({ keys }) => keys?.length === 1 && keys[0] === key);

    if (match) {
      event.preventDefault();
      dispatch(match.id);
    } else if (
      bindings.some(({ keys }) => keys?.length === 2 && keys[0] === key)
    ) {
      pending = { key, expiresAt: time + chordTimeoutMs };
    }
  }

  return Object.assign(handleKeyDown, {
    setShortcutsEnabled,
    isShortcutsEnabled,
    subscribe(listener: (enabled: boolean) => void) {
      return bus.subscribeShortcuts(() => listener(isShortcutsEnabled()));
    },
  });
}
