import { registerHooks } from "node:module";

const resolver = registerHooks({
  resolve(id, context, next) {
    return next(id === "./report-navigation" ? "./report-navigation.ts" : id, context);
  },
});
export const practiceBridge = await import("../src/lib/practice-bridge.ts").finally(() => resolver.deregister());
