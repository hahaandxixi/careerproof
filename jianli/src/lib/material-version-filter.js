// @ts-check

/** @typedef {{ id: string, versionNumber: number, originalFilename: string | null, status: string }} PickerVersion */

/**
 * @template {PickerVersion} V
 * @param {readonly V[]} versions
 * @param {string} title
 * @param {string} search Trimmed, lowercase search text.
 * @returns {V[]}
 */
export function filterCompletedMaterialVersions(versions, title, search) {
  const titleMatches = title.toLocaleLowerCase().includes(search);
  return versions.filter(version => version.status === "completed" && (
    titleMatches || `${version.originalFilename ?? ""} 第 ${version.versionNumber} 版`
      .toLocaleLowerCase().includes(search)
  )).sort((left, right) => right.versionNumber - left.versionNumber);
}
