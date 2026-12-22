/** The home sample directions in the order they are shown and auto-rotated. */
export const HOME_SAMPLE_IDS = ["sample-data", "sample-ops", "sample-dev"] as const;
export const HOME_SAMPLE_ROTATE_MS = 3000;

export function nextHomeSampleId(id: string) {
  const index = HOME_SAMPLE_IDS.indexOf(id as (typeof HOME_SAMPLE_IDS)[number]);
  return HOME_SAMPLE_IDS[(index + 1) % HOME_SAMPLE_IDS.length];
}
