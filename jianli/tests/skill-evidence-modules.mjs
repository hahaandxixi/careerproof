import { registerHooks } from "node:module";
import * as labels from "../src/lib/source-label.ts";

// Load the real scope and source checks behind the drawer, including their
// extensionless relative imports, when testing the component outside Next.
const resolver = registerHooks({
  resolve(id, context, next) {
    return next(/^\.\/[\w-]+$/.test(id) ? id + ".ts" : id, context);
  },
});
const evidence = await import("../src/lib/skill-evidence.ts");
resolver.deregister();

export const evidenceModules = { "@/lib/skill-evidence": evidence, "@/lib/source-label": labels };
