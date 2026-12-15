import { filterCompletedMaterialVersions, type PickerVersion } from "./material-version-filter.js";
import { isHistoricalProjectName } from "./demo-display-identity.js";

interface Project<V extends PickerVersion> {
  id: string;
  name: string;
  versions: V[];
}

// Filtering changes visibility only. Selection stays in the parent form.
export function filterMaterialProjects<V extends PickerVersion>(projects: Project<V>[], query: string) {
  const search = query.trim().toLocaleLowerCase();
  return projects.flatMap(project => {
    const versions = filterCompletedMaterialVersions(project.versions, project.name, search);
    return versions.length ? [{ ...project, versions }] : [];
  });
}

export function projectDisplayCategory(name: string, demoNames: readonly string[]) {
  if (demoNames.includes(name)) return "demo" as const;
  return isHistoricalProjectName(name) ? "history" as const : "personal" as const;
}

export function groupMaterialProjects<V extends PickerVersion>(projects: Project<V>[], query: string, includeHistory: boolean, demoNames: readonly string[]) {
  return filterMaterialProjects(projects, query).flatMap(project => {
    const category = projectDisplayCategory(project.name, demoNames);
    return category === "history" && !includeHistory && !query.trim() ? [] : [{ ...project, category }];
  });
}

export function toggleMaterialVersion(selected: string[], id: string, checked: boolean) {
  if (!checked) return selected.filter(value => value !== id);
  if (selected.includes(id) || selected.length >= 10) return selected;
  return [...selected, id];
}
