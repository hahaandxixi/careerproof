const secretFormats = {
  "aws-access-key": /(?:AKIA|ASIA)[A-Z0-9]{16}/g,
  "github-token": /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g,
  // A word ending in "sk" can begin a slug such as "task-verify-material".
  // For fused prefixes, look for a credential-like run, stopping at the next sk-.
  "openai-key":
    /(?:sk-proj-|(?<![A-Za-z0-9])sk-|sk-(?=[a-z]{20}|(?:(?!sk-)[a-z-])*[A-Z0-9_]))[A-Za-z0-9_-]{20,}/g,
  "aliyun-access-key": /LTAI[A-Za-z0-9]{12,}/g,
  "tencent-cloud-key": /AKID[A-Za-z0-9]{20,}/g,
  // For assignments, capture just the value so quotes and field names survive.
  "aws-secret-access-key":
    /\b(?:aws_?)?secret_?access_?key["']?\s*[=:]\s*["']?([A-Za-z0-9+/_-]{20,}={0,2})/gi,
  "aliyun-access-key-secret":
    /\b(?:(?:aliyun|alibaba_cloud|alicloud)_?)?access_?key_?secret["']?\s*[=:]\s*["']?([A-Za-z0-9+/_-]{20,}={0,2})/gi,
  "tencent-secret-key":
    /\b(?:(?:tencent_?cloud|tencent|qcloud)_?)?secret_?key["']?\s*[=:]\s*["']?([A-Za-z0-9+/_-]{20,}={0,2})/gi,
};

type SecretKind = keyof typeof secretFormats | "jwt" | "pem_private_key";

type Span = { start: number; end: number };
type Location = Span & { line: number; column: number };
type Redaction = Span &
  (
    | { category: "secret"; kind: SecretKind }
    | { category: "pii"; kind: "chinese-id-18" }
    | { category: "entropy"; kind: "high-entropy"; entropy: number }
  );

export type TrojanSourceFinding = Location & {
  category: "trojanSource";
  kind: "trojan-source";
  codePoint: string;
  name: string;
};

export type SecurityFinding = (Redaction & Location) | TrojanSourceFinding;
export type SecurityScanResult = {
  clean: boolean;
  bidiClean: boolean;
  findings: SecurityFinding[];
  redactedText: string;
  stats: {
    secrets: number;
    pii: number;
    entropy: number;
    trojanSource: number;
  };
};

const controlNames: Readonly<Record<string, string>> = {
  "\u061c": "ARABIC LETTER MARK",
  "\u200b": "ZERO WIDTH SPACE",
  "\u200e": "LEFT-TO-RIGHT MARK",
  "\u200f": "RIGHT-TO-LEFT MARK",
  "\u202a": "LEFT-TO-RIGHT EMBEDDING",
  "\u202b": "RIGHT-TO-LEFT EMBEDDING",
  "\u202c": "POP DIRECTIONAL FORMATTING",
  "\u202d": "LEFT-TO-RIGHT OVERRIDE",
  "\u202e": "RIGHT-TO-LEFT OVERRIDE",
  "\u2066": "LEFT-TO-RIGHT ISOLATE",
  "\u2067": "RIGHT-TO-LEFT ISOLATE",
  "\u2068": "FIRST STRONG ISOLATE",
  "\u2069": "POP DIRECTIONAL ISOLATE",
};

const controls = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const pemBoundaries = /-----(BEGIN|END) ([A-Z0-9 ]*PRIVATE KEY)-----/g;
const provinces = new Set([
  "11",
  "12",
  "13",
  "14",
  "15",
  "21",
  "22",
  "23",
  "31",
  "32",
  "33",
  "34",
  "35",
  "36",
  "37",
  "41",
  "42",
  "43",
  "44",
  "45",
  "46",
  "50",
  "51",
  "52",
  "53",
  "54",
  "61",
  "62",
  "63",
  "64",
  "65",
  "71",
  "81",
  "82",
]);
const idWeights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const idChecks = "10X98765432";

export function shannonEntropy(text: string): number {
  const counts = new Map<string, number>();
  let length = 0;
  for (const char of text) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
    length++;
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

export function isValidChineseId18(id: string, maxDate?: Date): boolean {
  // The province allowlist also excludes 000000. Zhongshan uses 442000.
  if (!/^\d{17}[\dXx]$/.test(id) || !provinces.has(id.slice(0, 2))) {
    return false;
  }
  const year = Number(id.slice(6, 10));
  const month = Number(id.slice(10, 12));
  const day = Number(id.slice(12, 14));
  const birthDate = new Date(0);
  birthDate.setUTCFullYear(year, month - 1, day);
  if (
    year === 0 ||
    birthDate.getUTCFullYear() !== year ||
    birthDate.getUTCMonth() !== month - 1 ||
    birthDate.getUTCDate() !== day ||
    birthDate.getTime() > (maxDate?.getTime() ?? Date.now()) + 8 * 3_600_000
  ) {
    return false;
  }

  const sum = idWeights.reduce(
    (total, weight, index) => total + Number(id[index]) * weight,
    0,
  );
  return idChecks[sum % 11] === id[17].toUpperCase();
}

function upperBound(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

// Keep UTF-16 offsets for editor ranges and count code points for display columns.
function sourceLocator(text: string): (start: number, end: number) => Location {
  const lineStarts = [0];
  const wideCharacterEnds: number[] = [];
  let offset = 0;
  for (const char of text) {
    offset += char.length;
    if (char.length === 2) wideCharacterEnds.push(offset);
    if (
      char === "\n" ||
      char === "\u2028" ||
      char === "\u2029" ||
      (char === "\r" && text[offset] !== "\n")
    ) {
      lineStarts.push(offset);
    }
  }
  return (start, end) => {
    const line = upperBound(lineStarts, start);
    const lineStart = lineStarts[line - 1];
    const wideCharacters =
      upperBound(wideCharacterEnds, start) -
      upperBound(wideCharacterEnds, lineStart);
    return { start, end, line, column: start - lineStart - wideCharacters + 1 };
  };
}

function locateControls(
  text: string,
  locate: ReturnType<typeof sourceLocator>,
): TrojanSourceFinding[] {
  return Array.from(text.matchAll(controls), ({ 0: char, index }) => ({
    ...locate(index, index + 1),
    category: "trojanSource",
    kind: "trojan-source",
    codePoint: `U+${char.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`,
    name: controlNames[char],
  }));
}

export function scanTrojanSource(text: string): TrojanSourceFinding[] {
  return locateControls(text, sourceLocator(text));
}

function isCodeIdentifier(token: string): boolean {
  let start = 0;
  let end = token.length;
  while (token[start] === "_") start++;
  while (end > start && token[end - 1] === "_") end--;
  const core = token.slice(start, end);
  const words = core.split(/[-_]+/);
  if (words.every((word) => /^[a-z][a-z0-9]*$/.test(word))) return true;
  if (
    !core.includes("-") &&
    words.every((word) => /^[A-Z][A-Z0-9]*$/.test(word))
  )
    return true;
  if (start !== 0 || end !== token.length) return false;

  // A camel-case word starts with lowercase letters, optionally after one capital.
  let offset = /^[A-Z]/.test(token) ? 1 : 0;
  if (!/[a-z]/.test(token.charAt(offset))) return false;
  while (/[a-z]/.test(token.charAt(offset))) offset++;
  while (offset < token.length) {
    if (/[0-9]/.test(token.charAt(offset))) {
      offset++;
      continue;
    }
    if (
      !/[A-Z]/.test(token.charAt(offset)) ||
      !/[a-z]/.test(token.charAt(offset + 1))
    )
      return false;
    offset++;
    while (/[a-z]/.test(token.charAt(offset))) offset++;
  }
  return true;
}

function* urlSpans(text: string): IterableIterator<Span> {
  for (const { 0: chunk, index } of text.matchAll(/[^\s"'`<>]+/g)) {
    let schemeStart = -1;
    let urlStart = -1;
    for (let offset = 0; offset < chunk.length; offset++) {
      if (
        schemeStart >= 0 &&
        offset + 3 < chunk.length &&
        chunk.startsWith("://", offset)
      ) {
        urlStart =
          urlStart === -1 ? schemeStart : Math.min(urlStart, schemeStart);
        break;
      }
      if (
        urlStart === -1 &&
        offset + 4 < chunk.length &&
        chunk.startsWith("www.", offset) &&
        !/\w/.test(chunk.charAt(offset - 1))
      ) {
        urlStart = offset;
      }
      const char = chunk[offset];
      if (!/[\w+.-]/.test(char)) schemeStart = -1;
      else if (schemeStart === -1 && /[a-z]/i.test(char)) schemeStart = offset;
    }
    if (urlStart !== -1)
      yield { start: index + urlStart, end: index + chunk.length };
  }
}

const jwtDecoder = new TextDecoder("utf-8", { fatal: true });

function jwtObject(encoded: string): Record<string, unknown> | null {
  // A JSON object starts with '{' or JSON whitespace, even in a pretty-printed JWT.
  if (!/^[eICD]/.test(encoded)) return null;
  try {
    const binary = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    const value: unknown = JSON.parse(jwtDecoder.decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isHeaderString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function jwtHeader(encoded: string) {
  const header = jwtObject(encoded);
  return header && [header.alg, header.typ, header.kid].some(isHeaderString)
    ? header
    : null;
}

function* jwtSpans(text: string): IterableIterator<Span> {
  // Read two dot-separated fields at a time. JWE fields may encode empty bytes.
  const pair = /\.([A-Za-z0-9_-]*)\.([A-Za-z0-9_-]*)/y;
  let end = 0;
  for (const { 0: segment, index } of text.matchAll(/[A-Za-z0-9_-]+/g)) {
    if (index < end || text[index + segment.length] !== ".") continue;

    pair.lastIndex = index + segment.length;
    const parts = pair.exec(text);
    if (!parts) continue;
    const thirdSegmentEnd = pair.lastIndex;
    let start = index;
    let header = jwtHeader(segment);
    if (!header) {
      // Keep support for a compact header attached to an identifier. Try one
      // suffix per segment so repeated markers never trigger quadratic decoding.
      const marker = segment.search(/ey[JAB]|ew[ko0]/);
      if (marker <= 0) continue;
      start += marker;
      header = jwtHeader(segment.slice(marker));
    }
    if (!header) continue;
    if (
      isHeaderString(header.alg) &&
      isHeaderString(header.enc) &&
      pair.test(text)
    ) {
      end = pair.lastIndex;
    } else if ((parts[2] || header.alg === "none") && jwtObject(parts[1])) {
      end = thirdSegmentEnd;
    } else {
      continue;
    }
    yield { start, end };
  }
}

function entropyRedactions(text: string): Redaction[] {
  // Keep URL entropy out of the heuristic. Format and PII scans still inspect URLs.
  const urls = urlSpans(text);
  let url = urls.next().value;
  const hits: Redaction[] = [];
  for (const { 0: candidate, index } of text.matchAll(
    /[A-Za-z0-9+/_-]{24,}={0,2}/g,
  )) {
    while (url && url.end <= index) url = urls.next().value;
    if (url && url.start <= index) continue;

    const token = candidate.replace(/=+$/, "");
    const hex = /^[0-9a-f]+$/i.test(token);
    if (!hex && token.split("/").filter(Boolean).every(isCodeIdentifier)) {
      continue;
    }
    const entropy = shannonEntropy(token);
    if (entropy >= (hex ? 3.7 : 4.5)) {
      hits.push({
        start: index,
        end: index + candidate.length,
        category: "entropy",
        kind: "high-entropy",
        entropy,
      });
    }
  }
  return hits;
}

export function scanAndRedactText(
  text: string,
  options: { detectEntropy?: boolean } = {},
): SecurityScanResult {
  const locate = sourceLocator(text);
  const trojan = locateControls(text, locate);
  const stripped = text.replace(controls, "");
  const removedOffsets = trojan.map(({ start }, index) => start - index);
  const originalOffset = (offset: number) =>
    offset + upperBound(removedOffsets, offset);
  const formatMatches: Redaction[] = [];

  const openPemBlocks = new Map<string, Redaction[]>();
  for (const { 0: boundary, 1: marker, 2: type, index } of stripped.matchAll(
    pemBoundaries,
  )) {
    if (marker === "BEGIN") {
      const redaction: Redaction = {
        start: index,
        end: stripped.length,
        category: "secret",
        kind: "pem_private_key",
      };
      formatMatches.push(redaction);
      const open = openPemBlocks.get(type);
      if (open) open.push(redaction);
      else openPemBlocks.set(type, [redaction]);
    } else {
      const opening = openPemBlocks.get(type)?.pop();
      if (opening) opening.end = index + boundary.length;
    }
  }

  for (const [kind, pattern] of Object.entries(secretFormats) as [
    keyof typeof secretFormats,
    RegExp,
  ][]) {
    for (const { 0: match, 1: value, index } of stripped.matchAll(pattern)) {
      const end = index + match.length;
      formatMatches.push({
        start: value ? end - value.length : index,
        end,
        category: "secret",
        kind,
      });
    }
  }
  for (const span of jwtSpans(stripped)) {
    formatMatches.push({ ...span, category: "secret", kind: "jwt" });
  }
  for (const { 0: id, index } of stripped.matchAll(
    /(?<!\d)\d{17}[\dXx](?!\d)/g,
  )) {
    if (isValidChineseId18(id)) {
      formatMatches.push({
        start: index,
        end: index + id.length,
        category: "pii",
        kind: "chinese-id-18",
      });
    }
  }

  // Cover overlapping formats in one span so neither one can leave a suffix behind.
  formatMatches.sort((a, b) => a.start - b.start || b.end - a.end);
  const matches: Redaction[] = [];
  for (const match of formatMatches) {
    const previous = matches[matches.length - 1];
    if (previous && match.start < previous.end)
      previous.end = Math.max(previous.end, match.end);
    else matches.push(match);
  }
  // Heuristic matches yield to explicit formats, including an entire PEM block.
  if (options.detectEntropy !== false) {
    const explicit = matches.slice();
    let firstPossibleOverlap = 0;
    for (const candidate of entropyRedactions(stripped)) {
      while (explicit[firstPossibleOverlap]?.end <= candidate.start)
        firstPossibleOverlap++;
      const next = explicit[firstPossibleOverlap];
      if (!next || next.start >= candidate.end) matches.push(candidate);
    }
    matches.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  const stats = { secrets: 0, pii: 0, entropy: 0, trojanSource: trojan.length };
  const findings: SecurityFinding[] = [...trojan];
  const parts: string[] = [];
  let cursor = 0;
  for (const match of matches) {
    const { start, end, category, kind } = match;
    parts.push(stripped.slice(cursor, start), `[REDACTED:${kind}]`);
    cursor = end;
    stats[category === "secret" ? "secrets" : category]++;
    findings.push({
      ...match,
      ...locate(originalOffset(start), originalOffset(end - 1) + 1),
    });
  }
  parts.push(stripped.slice(cursor));
  findings.sort((a, b) => a.start - b.start);
  return {
    clean: findings.length === 0,
    bidiClean: trojan.length === 0,
    findings,
    redactedText: parts.join(""),
    stats,
  };
}
