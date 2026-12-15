export type CodeSearchRange = { start: number; end: number };
export type CodeSearchHit = {
  line: number;
  ranges: CodeSearchRange[];
  score: number;
};

export type CodeSearchPosition = Pick<CodeSearchHit, "line" | "score">;
type Token = CodeSearchRange & { term: string };
type Postings = {
  byLine: Map<number, CodeSearchRange[]>;
  ranked: CodeSearchPosition[];
};
type SearchTerm = { postings: Postings; phrase?: string };

const MAX_PAGE_SIZE = 200;
const MAX_CACHED_RANKINGS = 16;

// Script extensions include shared kana letters and marks, such as the long vowel mark.
const cjkCharacter = String.raw`(?=[\p{L}\p{M}\p{N}])[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]`;
const codeWords = new RegExp(
  String.raw`(?:${cjkCharacter})+|(?:(?!${cjkCharacter})[\p{L}\p{M}\p{N}_$])+`,
  "gu",
);
const startsWithCjk = new RegExp(`^${cjkCharacter}`, "u");
const endsWithCjk = new RegExp(`${cjkCharacter}$`, "u");
const camelBoundary = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;

function* tokenize(
  text: string,
  segmenter: Intl.Segmenter | undefined,
  indexing: boolean,
): Iterable<Token> {
  for (const { 0: word, index } of text.matchAll(codeWords)) {
    if (startsWithCjk.test(word)) {
      if (segmenter) {
        for (const part of segmenter.segment(word)) {
          const start = index + part.index;
          yield { term: part.segment, start, end: start + part.segment.length };
        }
      } else if (indexing) {
        let start = index;
        for (const char of word) {
          yield { term: char, start, end: start + char.length };
          start += char.length;
        }
      } else {
        yield { term: word, start: index, end: index + word.length };
      }
      continue;
    }

    const end = index + word.length;
    const core = word.replace(/^[_$]+|[_$]+$/g, "");
    // Drop identifier separators at CJK boundaries when matching a mixed query.
    const queryCore =
      !indexing &&
      core !== word &&
      (endsWithCjk.test(text.slice(Math.max(0, index - 2), index)) ||
        startsWithCjk.test(text.slice(end, end + 2)));
    const term = queryCore ? core : word;
    if (!term) continue;
    const start = index + word.indexOf(term);
    yield { term: term.toLowerCase(), start, end: start + term.length };
    if (!indexing) continue;
    if (core && core !== word && /[_$]/.test(core)) {
      const start = index + word.indexOf(core);
      yield { term: core.toLowerCase(), start, end: start + core.length };
    }
    for (const { 0: chunk, index: chunkStart } of word.matchAll(/[^_$]+/g)) {
      let start = index + chunkStart;
      if (chunk !== word) {
        yield { term: chunk.toLowerCase(), start, end: start + chunk.length };
      }
      for (const part of chunk.split(camelBoundary)) {
        if (part !== chunk) {
          yield { term: part.toLowerCase(), start, end: start + part.length };
        }
        start += part.length;
      }
    }
  }
}

function mergeRanges(ranges: CodeSearchRange[]): CodeSearchRange[] {
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: CodeSearchRange[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end)
      last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

function compareHits(a: CodeSearchPosition, b: CodeSearchPosition): number {
  return b.score - a.score || a.line - b.line;
}

function upperBound(ranked: CodeSearchPosition[], after: CodeSearchPosition) {
  let low = 0;
  let high = ranked.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (compareHits(ranked[mid], after) <= 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

export class CodeSearchIndex {
  private readonly index: Map<string, Postings>;
  private readonly segmenter: Intl.Segmenter | undefined;
  private unsegmentedLines: readonly string[] | undefined;
  private readonly rankedQueries = new Map<string, CodeSearchPosition[]>();

  private constructor(
    index: Map<string, Postings>,
    segmenter: Intl.Segmenter | undefined,
    lines: readonly string[],
  ) {
    this.index = index;
    this.segmenter = segmenter;
    this.unsegmentedLines = segmenter ? undefined : lines.slice();
  }

  static fromLines(lines: readonly string[]): CodeSearchIndex {
    const segmenter =
      typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter("zh", { granularity: "word" })
        : undefined;
    const index = new Map<string, Postings>();
    for (const [offset, text] of lines.entries()) {
      const line = offset + 1;
      for (const { term, start, end } of tokenize(text, segmenter, true)) {
        let postings = index.get(term);
        if (!postings) {
          postings = { byLine: new Map(), ranked: [] };
          index.set(term, postings);
        }
        const ranges = postings.byLine.get(line);
        if (ranges) ranges.push({ start, end });
        else postings.byLine.set(line, [{ start, end }]);
      }
    }
    for (const { byLine, ranked } of index.values()) {
      for (const [line, ranges] of byLine) {
        ranked.push({ line, score: ranges.length });
      }
      ranked.sort(compareHits);
    }
    return new CodeSearchIndex(index, segmenter, lines);
  }

  clear(): void {
    this.index.clear();
    this.unsegmentedLines = undefined;
    this.rankedQueries.clear();
  }

  dispose(): void {
    this.clear();
  }

  private occurrences({ postings, phrase }: SearchTerm, line: number) {
    const ranges = postings.byLine.get(line);
    if (!phrase || !ranges) return ranges;
    const text = this.unsegmentedLines?.[line - 1];
    return ranges
      .filter(({ start }) => text?.startsWith(phrase, start))
      .map(({ start }) => ({ start, end: start + phrase.length }));
  }

  private rank(query: string, lists: SearchTerm[]): CodeSearchPosition[] {
    if (lists.length === 1 && !lists[0].phrase) return lists[0].postings.ranked;
    const cached = this.rankedQueries.get(query);
    if (cached) {
      // A Map iterates in insertion order. Move this query to the newest slot.
      this.rankedQueries.delete(query);
      this.rankedQueries.set(query, cached);
      return cached;
    }

    // Intersections and fallback phrases have their own (score, line) order.
    lists.sort((a, b) => a.postings.byLine.size - b.postings.byLine.size);
    const ranked: CodeSearchPosition[] = [];
    for (const line of lists[0].postings.byLine.keys()) {
      let score = 0;
      for (const term of lists) {
        const count = this.occurrences(term, line)?.length;
        if (!count) {
          score = 0;
          break;
        }
        score += count;
      }
      if (score) ranked.push({ line, score });
    }
    ranked.sort(compareHits);
    this.rankedQueries.set(query, ranked);
    if (this.rankedQueries.size > MAX_CACHED_RANKINGS) {
      const [oldest] = this.rankedQueries.keys();
      this.rankedQueries.delete(oldest);
    }
    return ranked;
  }

  /** Return up to 200 hits. Pass the last hit as `after` for the same query and index.
   * Lines are 1-based and ranges are UTF-16 [start, end).
   */
  search(
    query: string,
    {
      maxResults = 50,
      after,
    }: { maxResults?: number; after?: CodeSearchPosition } = {},
  ): CodeSearchHit[] {
    const limit = Math.min(MAX_PAGE_SIZE, Math.floor(maxResults));
    if (!(limit >= 1) || this.index.size === 0) return [];
    const terms = new Set(
      Array.from(tokenize(query, this.segmenter, false), ({ term }) => term),
    );
    if (terms.size === 0) return [];
    const lists: SearchTerm[] = [];
    for (const term of terms) {
      // The fallback indexes each CJK character. Verify a phrase at its first character.
      const [firstCharacter] = term;
      const phrase =
        !this.segmenter && startsWithCjk.test(term) && term !== firstCharacter
          ? term
          : undefined;
      const postings = this.index.get(phrase ? firstCharacter : term);
      if (!postings) return [];
      lists.push({ postings, phrase });
    }
    const ranked = this.rank(query, lists);
    const start = after ? upperBound(ranked, after) : 0;
    return ranked.slice(start, start + limit).map((hit) => ({
      ...hit,
      ranges: mergeRanges(
        lists.flatMap((term) => this.occurrences(term, hit.line) ?? []),
      ),
    }));
  }
}

export function applyCssHighlight(
  name: string,
  ranges: Iterable<AbstractRange>,
): void {
  const registry = globalThis.CSS?.highlights;
  if (!registry || typeof Highlight !== "function") return;

  const valid: AbstractRange[] = [];
  let boundaryCheck: Range | undefined;
  for (const range of ranges) {
    if (!range || range.collapsed) continue;
    if (typeof document !== "undefined") {
      const { startContainer, endContainer, startOffset, endOffset } = range;
      try {
        if (
          startContainer?.getRootNode({ composed: true }) !== document ||
          endContainer?.getRootNode() !== startContainer.getRootNode() ||
          !Number.isInteger(startOffset) ||
          startOffset < 0 ||
          !Number.isInteger(endOffset) ||
          endOffset < 0
        )
          continue;
        // StaticRange boundaries can become invalid when their text or children change.
        boundaryCheck ??= document.createRange();
        boundaryCheck.setStart(startContainer, startOffset);
        boundaryCheck.setEnd(endContainer, endOffset);
        if (boundaryCheck.collapsed) continue;
      } catch {
        continue;
      }
    }
    valid.push(range);
  }
  if (!valid.length) {
    registry.delete(name);
    return;
  }
  try {
    let highlight: Highlight;
    let start = 0;
    try {
      highlight = new Highlight();
    } catch {
      // Some polyfills require an initial range.
      highlight = new Highlight(valid[0]);
      start = 1;
    }
    if (typeof highlight.add === "function") {
      for (let i = start; i < valid.length; i++) highlight.add(valid[i]);
    } else {
      // A constructor-only implementation can represent only a bounded batch.
      if (valid.length > 4096) return;
      highlight = new Highlight(...valid);
    }
    registry.set(name, highlight);
  } catch {
    // Keep the last complete highlight if the replacement was rejected.
  }
}

type CitationCopyStatus =
  | { status: "copied"; format: "rich" | "plain" }
  | { status: "failed"; reason: "unavailable" | "blocked" | "write-failed" };

type CitationCopy = {
  plainText: string;
  htmlText: string;
  clipboard?: Partial<Pick<Clipboard, "write" | "writeText">>;
  /** Use status mode to receive structured failures when no plaintext method exists. */
  failureMode?: "legacy" | "status";
};

export async function copyCodeWithCitation({
  plainText,
  htmlText,
  clipboard = globalThis.navigator?.clipboard,
  failureMode = "legacy",
}: CitationCopy): Promise<CitationCopyStatus> {
  if (globalThis.isSecureContext === false) {
    return { status: "failed", reason: "blocked" };
  }
  if (clipboard?.write && typeof ClipboardItem === "function") {
    // Create the item and call write before yielding to preserve Safari's user activation.
    const plain = Promise.resolve().then(
      () => new Blob([plainText], { type: "text/plain" }),
    );
    const html = Promise.resolve().then(
      () => new Blob([htmlText], { type: "text/html" }),
    );
    const blobs = Promise.all([plain, html]);
    // Safari may reject write without reading either representation.
    void blobs.catch(() => {});
    try {
      await clipboard.write([
        new ClipboardItem({ "text/plain": plain, "text/html": html }),
      ]);
      await blobs;
      return { status: "copied", format: "rich" };
    } catch (error) {
      if (!clipboard.writeText && failureMode === "legacy") throw error;
      const name = (error as { name?: string } | null)?.name;
      if (
        name === "SecurityError" ||
        name === "AbortError" ||
        globalThis.navigator?.userActivation?.isActive === false
      ) {
        return { status: "failed", reason: "blocked" };
      }
      if (!clipboard.writeText) {
        return {
          status: "failed",
          reason: name === "NotAllowedError" ? "blocked" : "write-failed",
        };
      }
    }
  }
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(plainText);
      return { status: "copied", format: "plain" };
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      return {
        status: "failed",
        reason:
          name === "NotAllowedError" || name === "SecurityError"
            ? "blocked"
            : "write-failed",
      };
    }
  }
  if (failureMode === "legacy")
    throw new Error("Clipboard writes are unavailable");
  return { status: "failed", reason: "unavailable" };
}
