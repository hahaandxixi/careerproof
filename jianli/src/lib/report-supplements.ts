import type { ProjectHistory } from "./api/client";

export type SupplementFile = { projectVersionId: string; requirementIds: string[] };
export type SavedSupplement = SupplementFile & {
  projectId: string; filename: string; versionNumber: number; status: string;
};

// Replace a prior version of the same project. Different files associated with
// several requirements still appear only once in a new matching request.
export function supplementSelection(base: string[], saved: SavedSupplement[], projects: ProjectHistory[]) {
  const latest = new Map<string, SavedSupplement>();
  for (const item of saved) {
    if (item.status !== "completed") continue;
    const previous = latest.get(item.projectId);
    if (!previous || previous.versionNumber < item.versionNumber) latest.set(item.projectId, item);
  }
  const replaced = new Set(projects.filter(row => latest.has(row.id))
    .flatMap(project => project.versions.map(version => version.id)));
  return [...new Set([...base.filter(id => !replaced.has(id)),
    ...Array.from(latest.values(), row => row.projectVersionId)])];
}

export function toggleRequirement(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter(old => old !== id) : [...ids, id];
}
