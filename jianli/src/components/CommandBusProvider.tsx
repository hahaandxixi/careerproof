"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { installBfcacheAuthGuard } from "@/lib/bfcache-guard";
import {
  CommandBus,
  type CommandId,
  createChordKeyHandler,
  type ShortcutControls,
} from "@/lib/command-bus";
import { installWebMcpBridge } from "@/lib/webmcp-bridge";

const CommandBusContext = createContext<{
  bus: CommandBus;
  shortcuts: ReturnType<typeof createChordKeyHandler>;
} | null>(null);

const navigationCommands: readonly {
  id: Extract<CommandId, `nav.${string}`>;
  label: string;
  href: string;
}[] = [
  { id: "nav.home", label: "打开首页", href: "/" },
  {
    id: "nav.evidenceWorkbench",
    label: "打开材料证据工作台",
    href: "/portfolio",
  },
  {
    id: "nav.mcpConsole",
    label: "打开报告列表以访问报告内的 MCP 控制台",
    href: "/reports",
  },
  { id: "nav.heatmapLab", label: "打开热力图实验室", href: "/demo/heatmap" },
  { id: "nav.jobs", label: "打开岗位列表", href: "/jobs" },
];

interface CommandBusProviderProps {
  children: ReactNode;
  /** Default for this browser until the user saves a preference. */
  shortcutsEnabled?: boolean;
  /** Defaults to reloading the page after a persisted restore. */
  onPersistedRestore?: () => void;
  /** Cancel caller-owned work on pagehide. Optional when there is none. */
  onPageHideCancel?: () => void;
  /** Clear any sensitive UI owned by the caller on pagehide. */
  clearSensitiveDom?: () => void;
}

export function CommandBusProvider({
  children,
  shortcutsEnabled,
  onPersistedRestore,
  onPageHideCancel,
  clearSensitiveDom,
}: CommandBusProviderProps) {
  const router = useRouter();
  const [bus] = useState(() => new CommandBus());
  const [shortcuts] = useState(() =>
    createChordKeyHandler(bus, {
      enabled: shortcutsEnabled,
      onError(error, id) {
        if (!(error instanceof DOMException && error.name === "AbortError")) {
          console.error(`Keyboard command failed: ${id}`, error);
        }
      },
    }),
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const page = window;
    const unregister = navigationCommands.map(({ id, label, href }) =>
      bus.register({
        id,
        label,
        readOnlyForWebMcp: true,
        async run() {
          router.push(href);
        },
      }),
    );

    const unregisterToggle = bus.register({
      id: "shortcuts.toggle",
      label: "开启或关闭单字符快捷键",
      readOnlyForWebMcp: false,
      async run() {
        shortcuts.setShortcutsEnabled(!shortcuts.isShortcutsEnabled());
      },
    });

    const controller = new AbortController();
    const handleKeyDown = (event: KeyboardEvent) =>
      shortcuts(event, controller.signal);
    const bridge = installWebMcpBridge(bus);
    const handleStorage = (event: StorageEvent) =>
      bus.syncShortcutStorage(event);
    page.addEventListener("keydown", handleKeyDown);
    page.addEventListener("storage", handleStorage);
    return () => {
      page.removeEventListener("keydown", handleKeyDown);
      page.removeEventListener("storage", handleStorage);
      controller.abort();
      bridge.dispose();
      unregisterToggle();
      for (const remove of unregister) remove();
    };
  }, [bus, router, shortcuts]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    return installBfcacheAuthGuard({
      onPersistedRestore:
        onPersistedRestore ?? (() => window.location.reload()),
      onPageHideCancel: () => {
        try {
          onPageHideCancel?.();
        } finally {
          clearSensitiveDom?.();
        }
      },
    });
  }, [onPersistedRestore, onPageHideCancel, clearSensitiveDom]);

  return (
    <CommandBusContext.Provider value={{ bus, shortcuts }}>
      {children}
    </CommandBusContext.Provider>
  );
}

export function useCommandBus(): CommandBus {
  const context = useOptionalCommandContext();
  if (!context)
    throw new Error("useCommandBus must be used inside CommandBusProvider");
  return context.bus;
}

/** Use these controls to offer a keyboard-accessible shortcut preference. */
export function useCommandShortcuts(): ShortcutControls {
  const context = useOptionalCommandContext();
  if (!context)
    throw new Error(
      "useCommandShortcuts must be used inside CommandBusProvider",
    );
  return context.shortcuts;
}

export function useOptionalCommandContext() {
  return useContext(CommandBusContext);
}

export default CommandBusProvider;
