// Reports are stored in UTC. SQLite can return the ISO timestamp without its
// offset, so normalize only bare timestamps; explicit offsets and any
// sub-millisecond fractional digits are kept verbatim.
export function reportTimestamp(value: string) {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? value + "Z" : value;
}
