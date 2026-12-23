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
const workspace = await import("../src/lib/report-workspace.ts");
const statuses = await import("../src/lib/evidence-workspace.ts");
const brief = await import("../src/lib/applicant-brief.ts");
resolver.deregister();

export const evidenceModules = { "@/lib/applicant-brief": brief, "@/lib/report-workspace": workspace, "@/lib/evidence-workspace": statuses, "@/lib/skill-evidence": evidence, "@/lib/source-label": labels };
