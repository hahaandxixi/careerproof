import type { AppCommand, CommandBus, CommandId } from "./command-bus";

const ALLOWED_WEBMCP_COMMAND_IDS = new Set<CommandId>([
  "nav.home",
  "nav.evidenceWorkbench",
  "nav.mcpConsole",
  "nav.heatmapLab",
  "nav.jobs",
  "review.nextClaim",
  "review.prevClaim",
  "review.jumpToAstSpan",
]);

interface WebMcpTool {
  name: string;
  description: string;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    openWorldHint: false;
  };
  signal: AbortSignal;
  execute(input: unknown, options?: { signal?: AbortSignal }): Promise<string>;
}

interface ModelContext {
  registerTool(
    tool: WebMcpTool,
    options: { signal: AbortSignal },
  ): void | Promise<void>;
}

export function installWebMcpBridge(bus: CommandBus) {
  if (typeof document === "undefined" || !("modelContext" in document)) {
    return { supported: false, registeredCount: 0, dispose() {} };
  }

  const modelContext = document.modelContext as ModelContext | null;
  if (typeof modelContext?.registerTool !== "function") {
    return { supported: false, registeredCount: 0, dispose() {} };
  }

  const registrations = new Map<
    CommandId,
    { controller: AbortController; registered: boolean }
  >();
  const syncTool = (id: CommandId, command?: Readonly<AppCommand<unknown>>) => {
    registrations.get(id)?.controller.abort();
    registrations.delete(id);
    if (
      command?.readOnlyForWebMcp !== true ||
      command.requiresStepUpPasskey ||
      !ALLOWED_WEBMCP_COMMAND_IDS.has(id)
    )
      return;

    const controller = new AbortController();
    const entry = { controller, registered: false };
    registrations.set(id, entry);
    const registrationSucceeded = () => {
      entry.registered = true;
    };
    const registrationFailed = (error: unknown) => {
      if (!controller.signal.aborted)
        console.warn(`WebMCP registration failed for ${command.id}`, error);
    };

    try {
      const registration = modelContext.registerTool(
        {
          name: command.id,
          description: command.label,
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            openWorldHint: false,
          },
          signal: controller.signal,
          async execute(input, options) {
            const signal = options?.signal
              ? AbortSignal.any([controller.signal, options.signal])
              : controller.signal;
            if (!bus.listWebMcpReadOnly().includes(command)) {
              throw new Error(
                `WebMCP command is no longer available: ${command.id}`,
              );
            }
            signal.throwIfAborted();
            await bus.dispatch(command.id, input, { signal });
            return "Command completed.";
          },
        },
        { signal: controller.signal },
      );
      if (registration)
        void registration.then(registrationSucceeded, registrationFailed);
      else registrationSucceeded();
    } catch (error) {
      registrationFailed(error);
    }
  };

  const unsubscribe = bus.subscribeCommands(syncTool);
  for (const command of bus.listWebMcpReadOnly()) syncTool(command.id, command);

  return {
    supported: true,
    get registeredCount() {
      return [...registrations.values()].filter((entry) => entry.registered)
        .length;
    },
    dispose() {
      unsubscribe();
      for (const entry of registrations.values()) entry.controller.abort();
      registrations.clear();
    },
  };
}
