import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import {
  applyCssHighlight,
  CodeSearchIndex,
  copyCodeWithCitation,
} from "../src/lib/code-search-index.ts";
import {
  isValidChineseId18,
  scanAndRedactText,
  scanTrojanSource,
  shannonEntropy,
} from "../src/lib/security-redactor.ts";

const secrets = [
  ["aws-access-key", "AKIA" + "A0B1C2D3E4F5G6H7"],
  ["aws-access-key", "ASIA" + "H7G6F5E4D3C2B1A0"],
  ["github-token", "ghp_" + "m4D7b0N2y9V8c6Qz1A3xP5_r"],
  ["github-token", "github_pat_" + "J8nC0y2W_V4K6q9kL5m_UZ"],
  ["openai-key", "sk-" + "k5D1n8F0p3Y6_t2P9q4h"],
  ["openai-key", "sk-proj-" + "M0b2s3P8_L6x7a9K-v4X"],
  ["aliyun-access-key", "LTAI" + "8gD4sQ1WmP2F"],
  ["tencent-cloud-key", "AKID" + "A1b2c3d4E5f6g7H8i9J0"],
  [
    "jwt",
    ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "xN6v_JgUeFmrx859-y"].join(
      ".",
    ),
  ],
];
const highEntropy = "Qm7+Ty3/p8ZN1cBUW0Vk4H9fR6K2DgXe";
const hex = "1a7e95f30c842d6be7a1089d5c6243bf";
const validId = "11010519491231002X";

function withChecksum(prefix) {
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const sum = weights.reduce(
    (total, weight, index) => total + Number(prefix[index]) * weight,
    0,
  );
  return prefix + "10X98765432"[sum % 11];
}

function replaceProperty(t, target, name, value) {
  const previous = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, {
    configurable: true,
    writable: true,
    value,
  });
  t.after(() => {
    if (previous) Object.defineProperty(target, name, previous);
    else delete target[name];
  });
}

test("format detectors redact synthetic cloud, GitHub, OpenAI and private key material", () => {
  const pem =
    "-----BEGIN OPENSSH PRIVATE KEY-----\n" +
    highEntropy +
    "\n-----END OPENSSH PRIVATE KEY-----";
  const input = [
    ...secrets.map(([, token]) => `key = "${token}"`),
    pem,
    "end",
  ].join("\n");
  const output = scanAndRedactText(input);
  assert.equal(output.clean, false);
  assert.equal(output.bidiClean, true);
  assert.deepEqual(output.stats, {
    secrets: secrets.length + 1,
    pii: 0,
    entropy: 0,
    trojanSource: 0,
  });
  assert.deepEqual(
    output.findings.map(({ kind, line, column }) => [kind, line, column]),
    [
      ...secrets.map(([kind], index) => [kind, index + 1, 8]),
      ["pem_private_key", secrets.length + 1, 1],
    ],
  );
  assert.equal(
    output.redactedText,
    [
      ...secrets.map(([kind]) => `key = "[REDACTED:${kind}]"`),
      "[REDACTED:pem_private_key]",
      "end",
    ].join("\n"),
  );
  for (const [, token] of secrets)
    assert.ok(!JSON.stringify(output.findings).includes(token));
});

test("PEM redaction accepts all private key labels and hides an unclosed block through EOF", () => {
  const body = "shortbody\nexamplebody\nAQAB";
  for (const label of [
    "PRIVATE KEY",
    "RSA PRIVATE KEY",
    "EC PRIVATE KEY",
    "ENCRYPTED PRIVATE KEY",
    "ED25519 PRIVATE KEY",
  ]) {
    const opening = `-----BEGIN ${label}-----\n${body}`;
    const closed = `${opening}\n-----END ${label}-----\npublic prose`;
    assert.equal(
      scanAndRedactText(closed, { detectEntropy: false }).redactedText,
      "[REDACTED:pem_private_key]\npublic prose",
    );
    for (const truncated of [
      opening,
      `${opening}\n-----END WRONG PRIVATE KEY-----\n${body}`,
    ]) {
      const result = scanAndRedactText(`prefix\n${truncated}`, {
        detectEntropy: false,
      });
      assert.equal(result.redactedText, "prefix\n[REDACTED:pem_private_key]");
      assert.equal(result.stats.secrets, 1);
      assert.equal(
        result.findings[0].end,
        "prefix\n".length + truncated.length,
      );
    }
  }
  const nested =
    "-----BEGIN PRIVATE KEY-----\n-----BEGIN PRIVATE KEY-----\nexamplebody\n-----END PRIVATE KEY-----\nfinalbody";
  assert.equal(
    scanAndRedactText(nested).redactedText,
    "[REDACTED:pem_private_key]",
  );
});

test("fine-grained PATs and all three JWT segments are removed even with entropy detection off", () => {
  for (const kind of ["github-token", "jwt"]) {
    const token = secrets.findLast(([type]) => type === kind)[1];
    const result = scanAndRedactText(`Authorization: ${token}; end`, {
      detectEntropy: false,
    });
    assert.equal(result.redactedText, `Authorization: [REDACTED:${kind}]; end`);
    assert.equal(result.stats.secrets, 1);
    assert.equal(
      result.findings[0].end - result.findings[0].start,
      token.length,
    );
    for (const part of token.split("."))
      assert.ok(!JSON.stringify(result).includes(part));
  }
  const [, jwt] = secrets.find(([kind]) => kind === "jwt");
  assert.equal(
    scanAndRedactText(`prefix${jwt} ${jwt}`, { detectEntropy: false })
      .redactedText,
    "prefix[REDACTED:jwt] [REDACTED:jwt]",
  );
  for (const shortJwt of [
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature",
    "eyJhbGciOiJIUzI1NiJ9.e30.sig",
  ]) {
    const shortRes = scanAndRedactText(`Bearer ${shortJwt}`, {
      detectEntropy: false,
    });
    assert.equal(shortRes.clean, false);
    assert.equal(shortRes.stats.secrets, 1);
    assert.equal(shortRes.redactedText, "Bearer [REDACTED:jwt]");
  }
});

test("overlapping OpenAI and PEM matches redact the full combined range", () => {
  const pem = `-----BEGIN PRIVATE KEY-----\n${highEntropy}\n-----END PRIVATE KEY-----`;
  const [, key] = secrets.find(([kind]) => kind === "openai-key");
  const output = scanAndRedactText(key + pem);
  assert.equal(output.redactedText, "[REDACTED:openai-key]");
});

test("entropy thresholds flag base64 and hex while excluding code and placeholders", () => {
  assert.equal(shannonEntropy(""), 0);
  assert.equal(shannonEntropy("A".repeat(40)), 0);
  assert.ok(shannonEntropy(highEntropy) >= 4.5);
  assert.ok(shannonEntropy(hex) >= 3.7 && shannonEntropy(hex) < 4.5);
  assert.ok(shannonEntropy("validateJsonResponseBeforeExportAndSync") >= 4);

  const normal = [
    "validateJsonResponseBeforeExportAndSync",
    "validate_json_response_before_export_and_sync",
    "__VALIDATE_JSON_RESPONSE_BEFORE_EXPORT_AND_SYNC__",
    "validate-json-response-before-export-and-sync",
    "src/modules/validateJsonResponseBeforeExportAndSync.ts",
    `https://demo.invalid/${highEntropy}`,
    `custom+ssh://demo.invalid/${highEntropy}`,
    `url=www.demo.invalid/${highEntropy}`,
    "x".repeat(40),
    "A".repeat(40),
    "deadbeef".repeat(4),
    highEntropy.slice(0, 23),
  ].join("\n");
  assert.equal(scanAndRedactText(normal).redactedText, normal);
  assert.equal(scanAndRedactText(normal).clean, true);
  const suspicious = `${highEntropy}==\n${hex}`;
  const result = scanAndRedactText(suspicious);
  assert.equal(result.stats.entropy, 2);
  assert.equal(
    result.redactedText,
    "[REDACTED:high-entropy]\n[REDACTED:high-entropy]",
  );
  assert.equal(
    scanAndRedactText(suspicious, { detectEntropy: false }).clean,
    true,
  );
});

test("long near-matches without a URL scheme or valid identifier finish scanning", {
  timeout: 2_000,
}, () => {
  const input = `${"ab_cd_".repeat(20_000)}XYZ+\n${"a".repeat(120_000)}:/${highEntropy}\n${"eyJ".repeat(20_000)}.notjwt\n${highEntropy}`;
  const output = scanAndRedactText(input);
  assert.ok(output.redactedText.endsWith("\n[REDACTED:high-entropy]"));
  const secret = secrets[0][1];
  assert.equal(
    scanAndRedactText(`https://demo.invalid/?key=${secret}`).stats.secrets,
    1,
  );
});

test("GB 11643 validates checksum, province and real calendar dates", () => {
  const validLeapYear = withChecksum("44010620000229073");
  const wrongChecksum = `${validId.slice(0, 17)}0`;
  const invalidDate = withChecksum("11010520200230002");
  const invalidLeapYear = withChecksum("11010519000229002");
  const invalidRegion = withChecksum("99010520200228002");
  const future = withChecksum("11010599991231002");
  assert.ok(isValidChineseId18(validId));
  assert.ok(isValidChineseId18(validId.toLowerCase()));
  assert.ok(isValidChineseId18(validLeapYear));
  assert.equal(
    isValidChineseId18(validLeapYear, new Date("2000-02-28")),
    false,
  );
  assert.equal(isValidChineseId18(validLeapYear, new Date("2000-02-29")), true);
  assert.equal(isValidChineseId18(future, new Date("9999-12-31")), true);
  const invalid = [
    wrongChecksum,
    invalidDate,
    invalidLeapYear,
    invalidRegion,
    future,
  ];
  for (const candidate of invalid)
    assert.equal(isValidChineseId18(candidate), false);
  const result = scanAndRedactText(
    [validId, validLeapYear, ...invalid].join("\n"),
  );
  assert.equal(result.stats.pii, 2);
  assert.equal(
    result.redactedText,
    ["[REDACTED:chinese-id-18]", "[REDACTED:chinese-id-18]", ...invalid].join(
      "\n",
    ),
  );
});

test("Trojan Source controls report original positions and are stripped before secret detection", () => {
  const [kind, token] = secrets[0];
  const input = `字\u202eA\r\nxy\u2066B\r${token.slice(0, 4)}\u200b${token.slice(4)}`;
  const findings = scanTrojanSource(input);
  assert.deepEqual(
    findings.map(({ line, column, codePoint, name }) => [
      line,
      column,
      codePoint,
      name,
    ]),
    [
      [1, 2, "U+202E", "RIGHT-TO-LEFT OVERRIDE"],
      [2, 3, "U+2066", "LEFT-TO-RIGHT ISOLATE"],
      [3, 5, "U+200B", "ZERO WIDTH SPACE"],
    ],
  );
  const output = scanAndRedactText(input);
  assert.equal(output.bidiClean, false);
  assert.deepEqual(output.stats, {
    secrets: 1,
    pii: 0,
    entropy: 0,
    trojanSource: 3,
  });
  assert.equal(output.redactedText, `字A\r\nxyB\r[REDACTED:${kind}]`);
  const secret = output.findings.find(
    (finding) => finding.category === "secret",
  );
  assert.equal(secret.line, 3);
  assert.equal(secret.column, 1);
  assert.equal(
    input.slice(secret.start, secret.end),
    `${token.slice(0, 4)}\u200b${token.slice(4)}`,
  );
});

test("all thirteen specified explicit, implicit and zero-width controls are recognized", () => {
  const points = [
    0x061c, 0x200b, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
    0x2066, 0x2067, 0x2068, 0x2069,
  ];
  const input = `😀${String.fromCodePoint(...points)}`;
  assert.deepEqual(
    scanTrojanSource(input).map(({ codePoint, column }) => [codePoint, column]),
    points.map((point, index) => [
      `U+${point.toString(16).toUpperCase().padStart(4, "0")}`,
      index + 2,
    ]),
  );
  assert.equal(scanAndRedactText(input).redactedText, "😀");
});

test("Trojan Source uses code point columns, five line breaks and UTF-16 source offsets", () => {
  for (const lineBreak of ["\r\n", "\n", "\r", "\u2028", "\u2029"]) {
    const prefix = `a${lineBreak}😀a`;
    const [finding] = scanTrojanSource(`${prefix}\u202e`);
    assert.deepEqual(
      [finding.line, finding.column, finding.start, finding.end],
      [2, 3, prefix.length, prefix.length + 1],
    );
  }
  for (const ordinary of [
    "\u0085",
    "\u000b",
    "\u000c",
    "\u001c",
    "\u001d",
    "\u001e",
  ]) {
    const [{ line, column }] = scanTrojanSource(`x${ordinary}\u202e`);
    assert.deepEqual([line, column], [1, 3]);
  }
  const input = `😀\n😀${secrets[0][1]}`;
  const [finding] = scanAndRedactText(input).findings;
  assert.deepEqual([finding.line, finding.column, finding.start], [2, 2, 5]);
});

test("code search intersects Chinese and English postings and returns UTF-16 match ranges", () => {
  const lines = [
    "// 中文",
    "😀 const parseData = 中文;",
    "const parseData = 42;",
    "中文 parseData parseData",
  ];
  const index = CodeSearchIndex.fromLines(lines);
  assert.deepEqual(index.search("中文 PARSEDATA"), [
    {
      line: 4,
      ranges: [
        { start: 0, end: 2 },
        { start: 3, end: 12 },
        { start: 13, end: 22 },
      ],
      score: 3,
    },
    {
      line: 2,
      ranges: [
        { start: 9, end: 18 },
        { start: 21, end: 23 },
      ],
      score: 2,
    },
  ]);
  assert.deepEqual(index.search("中文 parse", { maxResults: 1 }), [
    {
      line: 4,
      ranges: [
        { start: 0, end: 2 },
        { start: 3, end: 8 },
        { start: 13, end: 18 },
      ],
      score: 3,
    },
  ]);
  assert.deepEqual(index.search("missing 中文"), []);
  assert.deepEqual(index.search("     "), []);
  assert.deepEqual(index.search("中文", { maxResults: 0 }), []);
  assert.deepEqual(
    CodeSearchIndex.fromLines(["is_data_ready"]).search("DATA"),
    [{ line: 1, ranges: [{ start: 3, end: 7 }], score: 1 }],
  );
});

test("code search still finds Chinese and identifier terms without Intl.Segmenter", (t) => {
  replaceProperty(t, Intl, "Segmenter", undefined);
  const index = CodeSearchIndex.fromLines([
    "中间文本 parse_data",
    "中文检索 parse_data",
  ]);
  assert.deepEqual(index.search("中文 data"), [
    {
      line: 2,
      ranges: [
        { start: 0, end: 2 },
        { start: 11, end: 15 },
      ],
      score: 2,
    },
  ]);
});

test("limited search keeps the highest-frequency hits and breaks ties by line number", () => {
  const index = CodeSearchIndex.fromLines([
    "word",
    "word word",
    "word find find",
    "word word find",
    "word word find find",
    "word word find find",
  ]);
  assert.deepEqual(
    index.search("word", { maxResults: 2 }).map(({ line }) => line),
    [2, 4],
  );
  assert.deepEqual(
    index.search("word find", { maxResults: 2 }).map(({ line }) => line),
    [5, 6],
  );
  assert.deepEqual(
    index.search("word find", { maxResults: 3 }).map(({ line }) => line),
    [5, 6, 3],
  );
});

test("mixed Han and identifiers preserve acronym, camelCase, snake_case and UTF-16 edges", () => {
  const source = "😀中文__parseHTTPResult__状态_$retry_count$__结束";
  const index = CodeSearchIndex.fromLines([source, "中文 parseHTTPResult 状态"]);
  for (const [query, terms] of [
    ["中文_parseHTTPResult__状态_", ["中文", "parseHTTPResult", "状态"]],
    ["http result 状态_count", ["HTTPResult", "状态", "count"]],
    ["状态_$retry_count$__结束", ["状态", "retry_count", "结束"]],
  ]) {
    const [hit] = index.search(query);
    assert.equal(hit.line, 1);
    assert.deepEqual(hit.ranges.map(({ start, end }) => source.slice(start, end)), terms);
  }
  assert.equal(index.search("中文_状态").length, 2);
  assert.deepEqual(index.search("httpresult"), []);
});

for (const useSegmenter of [true, false]) {
  test(`Kana and Hangul identifiers keep both parts searchable with Intl.Segmenter=${useSegmenter}`, (t) => {
    if (!useSegmenter) replaceProperty(t, Intl, "Segmenter", undefined);
    const prefixes = ["てすと", "テスト", "ユーザー", "한글", "中文"];
    const lines = prefixes.map((prefix) => `😀${prefix}parseHTTPResult`);
    const index = CodeSearchIndex.fromLines(lines);
    for (const [i, prefix] of prefixes.entries()) {
      for (const query of [prefix, `${prefix}parseHTTPResult`, `${prefix}_HTTP`]) {
        const hits = index.search(query);
        assert.deepEqual(hits.map(({ line }) => line), [i + 1]);
        const expected = query === prefix ? [prefix]
          : query.endsWith("_HTTP") ? [prefix, "HTTP"] : [`${prefix}parseHTTPResult`];
        assert.deepEqual(hits[0].ranges.map(({ start, end }) => lines[i].slice(start, end)), expected);
      }
    }
    for (const term of ["parseHTTPResult", "parse", "HTTP", "Result"]) {
      const hits = index.search(term);
      assert.equal(hits.length, lines.length);
      for (const { line, ranges } of hits) {
        assert.deepEqual(ranges.map(({ start, end }) => lines[line - 1].slice(start, end)), [term]);
      }
    }
  });
}

test("deep cursors seek ranked postings logarithmically on a 10,000-line index", (t) => {
  const lines = Array.from({ length: 10_000 }, (_, i) =>
    i % 2 ? "word word match" : "word match",
  );
  const index = CodeSearchIndex.fromLines(lines);
  const occurrences = t.mock.method(index, "occurrences");
  for (const [query, highScore] of [["word", 2], ["word match", 3]]) {
    index.search(query, { maxResults: 1 });
    occurrences.mock.resetCalls();
    let comparisons = 0;
    const after = {
      line: 9998,
      get score() {
        comparisons++;
        return highScore;
      },
    };
    const page = index.search(query, { after, maxResults: 3 });
    assert.deepEqual(page.map(({ line, score }) => [line, score]), [
      [10_000, highScore], [1, highScore - 1], [3, highScore - 1],
    ]);
    assert.ok(comparisons > 0 && comparisons <= 14, `${query}: ${comparisons} cursor comparisons`);
    assert.ok(occurrences.mock.callCount() <= 6, `${query}: rescored earlier postings`);
  }
});

function countPostingReads(search) {
  const get = Map.prototype.get;
  let reads = 0;
  Map.prototype.get = function (key) {
    if (typeof key === "number") reads++;
    return get.call(this, key);
  };
  try {
    const hits = search();
    return { hits, reads };
  } finally {
    Map.prototype.get = get;
  }
}

test("alternating multi-term cursors reuse both sorted posting lists", () => {
  const lines = Array.from({ length: 10_000 }, (_, i) =>
    i % 2 ? "alpha beta beta gamma" : "alpha beta gamma gamma",
  );
  const index = CodeSearchIndex.fromLines(lines);
  const queries = ["alpha beta", "alpha gamma"];
  const cursors = queries.map((query) => index.search(query, {
    after: { score: 3, line: 9996 }, maxResults: 1,
  })[0]);
  assert.deepEqual(cursors.map(({ line }) => line), [9998, 9997]);

  for (const [i, query] of queries.entries()) {
    const { hits, reads } = countPostingReads(() =>
      index.search(query, { after: cursors[i], maxResults: 2 }),
    );
    const expected = i === 0 ? [[10_000, 3], [1, 2]] : [[9999, 3], [2, 2]];
    assert.deepEqual(hits.map(({ line, score }) => [line, score]), expected);
    assert.ok(reads <= 4, `${query} used ${reads} posting lookups for two hits`);
  }
});

test("a full 16-query cache evicts the least recently used ranking", () => {
  const terms = Array.from({ length: 17 }, (_, i) => `term${i}`);
  const lines = Array(64).fill(`alpha ${terms.join(" ")}`);
  const index = CodeSearchIndex.fromLines(lines);
  const page = (term) => index.search(`alpha ${term}`, { maxResults: 1 });
  for (const term of terms.slice(0, 16)) page(term);
  page(terms[0]);
  page(terms[16]);

  assert.ok(countPostingReads(() => page(terms[0])).reads <= 2);
  assert.ok(countPostingReads(() => page(terms[1])).reads >= lines.length);
});

test("100k lines index and search within time budgets and return bounded ranked pages", (t) => {
  const lines = Array.from({ length: 100_000 }, (_, i) => {
    if (i % 1_000 === 0) return "中文 shared shared parseHTTPResult rare_anchor";
    if (i % 2 === 0) return "shared parseHTTPResult";
    return "shared shared shared parseHTTPResult";
  });
  const started = performance.now();
  const index = CodeSearchIndex.fromLines(lines);
  const indexMs = performance.now() - started;
  assert.ok(indexMs < 6_000, `Index build took ${indexMs.toFixed(1)} ms`);

  const searchStarted = performance.now();
  const rare = index.search("中文 rare_anchor HTTP", { maxResults: 2 });
  assert.deepEqual(rare.map(({ line, score }) => [line, score]), [[1, 3], [1001, 3]]);
  const common = index.search("shared result", { maxResults: 100_000 });
  assert.equal(common.length, 200);
  assert.deepEqual(common.map(({ line }) => line), Array.from({ length: 200 }, (_, i) => 2 + i * 2));
  const next = index.search("shared result", { maxResults: 2, after: common.at(-1) });
  assert.deepEqual(next.map(({ line }) => line), [402, 404]);
  const lowerScore = index.search("shared result", {
    maxResults: 3,
    after: { line: 99_998, score: 4 },
  });
  assert.deepEqual(lowerScore.map(({ line, score }) => [line, score]), [[100_000, 4], [1, 3], [1001, 3]]);
  const searchMs = performance.now() - searchStarted;
  assert.ok(searchMs < 750, `Four searches took ${searchMs.toFixed(1)} ms`);
  t.diagnostic(`100,000 lines indexed in ${indexMs.toFixed(1)} ms, four searches in ${searchMs.toFixed(1)} ms`);

  index.clear();
  index.dispose();
  assert.deepEqual(index.search("shared"), []);
});

test("custom highlights register ranges when supported and are safe without CSS", (t) => {
  assert.doesNotThrow(() => applyCssHighlight("code-search", []));
  const highlights = new Map();
  replaceProperty(t, globalThis, "CSS", { highlights });
  replaceProperty(
    t,
    globalThis,
    "Highlight",
    class {
      constructor(...ranges) {
        this.ranges = ranges;
      }
    },
  );
  const range = {};
  applyCssHighlight("code-search", [range]);
  assert.deepEqual(highlights.get("code-search").ranges, [range]);
});

test("custom highlights skip detached and invalid ranges and remove stale entries", (t) => {
  const document = {
    createRange() {
      let start;
      return {
        setStart(node, offset) {
          if (offset > node.length) throw new DOMException("Offset", "IndexSizeError");
          start = offset;
        },
        setEnd(node, offset) {
          if (offset > node.length) throw new DOMException("Offset", "IndexSizeError");
          this.collapsed = offset <= start;
        },
      };
    },
  };
  replaceProperty(t, globalThis, "document", document);
  const highlights = new Map();
  replaceProperty(t, globalThis, "CSS", { highlights });
  replaceProperty(t, globalThis, "Highlight", class {
    constructor(...ranges) {
      this.ranges = ranges;
    }
  });
  const connected = { length: 4, getRootNode: () => document };
  const detached = { length: 4, getRootNode: () => detached };
  const makeRange = (node, start, end) => ({
    startContainer: node, endContainer: node, startOffset: start, endOffset: end,
  });
  const valid = makeRange(connected, 0, 3);
  const invalid = [makeRange(detached, 0, 3), makeRange(connected, 0, 5), makeRange(connected, 3, 1), makeRange(connected, 1.5, 3), makeRange({}, 0, 1)];
  applyCssHighlight("search", [...invalid, valid]);
  assert.deepEqual(highlights.get("search").ranges, [valid]);
  applyCssHighlight("search", invalid);
  assert.equal(highlights.has("search"), false);
});

test("150,000 highlight ranges register completely and replace the old entry atomically", (t) => {
  const previous = {};
  const highlights = new Map([["search", previous]]);
  replaceProperty(t, globalThis, "CSS", { highlights });
  const ranges = Array.from({ length: 150_000 }, () => ({}));
  class IncrementalHighlight extends Set {
    constructor(...args) {
      super();
      assert.equal(args.length, 0);
    }
    add(range) {
      assert.equal(highlights.get("search"), previous);
      return super.add(range);
    }
  }
  replaceProperty(t, globalThis, "Highlight", IncrementalHighlight);
  applyCssHighlight("search", ranges);
  const complete = highlights.get("search");
  assert.equal(complete.size, ranges.length);
  assert.deepEqual([...complete], ranges);

  const arities = [];
  globalThis.Highlight = class {
    constructor(...initial) {
      arities.push(initial.length);
      if (!initial.length) throw new TypeError("Initial ranges required");
      this.ranges = initial;
    }
  };
  applyCssHighlight("search", ranges);
  assert.equal(highlights.get("search"), complete);
  applyCssHighlight("search", ranges.slice(0, 2));
  assert.deepEqual(highlights.get("search").ranges, ranges.slice(0, 2));
  assert.ok(arities.every((count) => count <= 2));
});

test("rich copy calls ClipboardItem and write synchronously with promised blobs", async (t) => {
  let itemValues;
  let wrote = false;
  replaceProperty(
    t,
    globalThis,
    "ClipboardItem",
    class {
      constructor(values) {
        assert.ok(values["text/plain"] instanceof Promise);
        assert.ok(values["text/html"] instanceof Promise);
        itemValues = values;
      }
    },
  );
  const plainText = "const result = 1;\nexample.ts:1";
  const htmlText = "<code>const result = 1;</code><cite>example.ts:1</cite>";
  const pending = copyCodeWithCitation({
    plainText,
    htmlText,
    clipboard: {
      write: async ([item]) => {
        assert.ok(item instanceof ClipboardItem);
        wrote = true;
      },
    },
  });
  assert.equal(wrote, true);
  assert.deepEqual(await pending, { status: "copied", format: "rich" });
  for (const [type, expected] of [
    ["text/plain", plainText],
    ["text/html", htmlText],
  ]) {
    const blob = await itemValues[type];
    assert.ok(blob instanceof Blob);
    assert.equal(blob.type, type);
    assert.equal(await blob.text(), expected);
  }
});

test("rich copy uses plaintext if only writeText is available", async () => {
  const written = [];
  await copyCodeWithCitation({
    plainText: "source.ts:1",
    htmlText: "<cite>source.ts:1</cite>",
    clipboard: {
      writeText: async (value) => {
        written.push(value);
      },
    },
  });
  assert.deepEqual(written, ["source.ts:1"]);
});

test("rejected rich clipboard writes fall back to plaintext, and errors propagate without a fallback", async (t) => {
  replaceProperty(t, globalThis, "ClipboardItem", class {});
  const failure = new DOMException("Rich copy blocked", "NotAllowedError");
  const content = {
    plainText: "source.ts:1",
    htmlText: "<cite>source.ts:1</cite>",
  };
  const writes = [];
  const write = async () => {
    writes.push("rich");
    throw failure;
  };
  await copyCodeWithCitation({
    ...content,
    clipboard: {
      write,
      async writeText(value) {
        writes.push(value);
      },
    },
  });
  assert.deepEqual(writes, ["rich", content.plainText]);
  await assert.rejects(
    copyCodeWithCitation({ ...content, clipboard: { write } }),
    failure,
  );
  await assert.rejects(
    copyCodeWithCitation({ ...content, clipboard: {} }),
    /Clipboard writes are unavailable/,
  );
});

test("async ClipboardItem Blob rejection is handled whether Safari reads it or rejects first", async (t) => {
  const NativeBlob = Blob;
  replaceProperty(t, globalThis, "Blob", class extends NativeBlob {
    constructor(parts, options) {
      if (options.type === "text/html") throw new TypeError("HTML representation failed");
      super(parts, options);
    }
  });
  replaceProperty(t, globalThis, "ClipboardItem", class {
    constructor(values) {
      this.values = values;
    }
  });
  replaceProperty(t, globalThis, "navigator", { userActivation: { isActive: true } });
  const written = [];
  for (const readRepresentation of [true, false]) {
    const result = await copyCodeWithCitation({
      plainText: "citation.ts:1",
      htmlText: "<cite>citation.ts:1</cite>",
      clipboard: {
        async write([item]) {
          if (!readRepresentation) throw new DOMException("Rich format rejected", "NotAllowedError");
          assert.ok(item.values["text/html"] instanceof Promise);
          await item.values["text/html"];
        },
        async writeText(value) { written.push(value); },
      },
    });
    assert.deepEqual(result, { status: "copied", format: "plain" });
  }
  assert.deepEqual(written, ["citation.ts:1", "citation.ts:1"]);
});

test("clipboard fallback respects expired activation and reports blocked or unavailable writes", async (t) => {
  const activation = { isActive: true };
  replaceProperty(t, globalThis, "navigator", { userActivation: activation });
  replaceProperty(t, globalThis, "ClipboardItem", class {});
  const content = { plainText: "citation.ts:1", htmlText: "<cite>citation.ts:1</cite>", failureMode: "status" };
  let fallbackAttempts = 0;
  const denied = new DOMException("Clipboard blocked", "NotAllowedError");
  assert.deepEqual(await copyCodeWithCitation({
    ...content,
    clipboard: {
      async write() { activation.isActive = false; throw denied; },
      async writeText() { fallbackAttempts++; },
    },
  }), { status: "failed", reason: "blocked" });
  assert.equal(fallbackAttempts, 0);
  activation.isActive = true;
  assert.deepEqual(await copyCodeWithCitation({
    ...content,
    clipboard: {
      async write() { throw new TypeError("Rich format rejected"); },
      async writeText() { fallbackAttempts++; throw denied; },
    },
  }), { status: "failed", reason: "blocked" });
  assert.equal(fallbackAttempts, 1);
  assert.deepEqual(await copyCodeWithCitation({ ...content, clipboard: {} }), { status: "failed", reason: "unavailable" });
  assert.deepEqual(await copyCodeWithCitation({ ...content, clipboard: { async write() { throw denied; } } }), { status: "failed", reason: "blocked" });
});

const componentUrl = new URL(
  "../src/components/LocalSecurityPreflight.tsx",
  import.meta.url,
);
const workerUrl = new URL(
  "../src/workers/evidence-inspector.worker.ts",
  import.meta.url,
);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      [componentUrl.href, workerUrl.href].includes(context.parentURL?.split("?")[0]) &&
      specifier.startsWith("../lib/") &&
      !specifier.endsWith(".js")
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== componentUrl.href) return nextLoad(url, context);
    const { code } = transform(readFileSync(componentUrl, "utf8"), {
      transforms: ["typescript", "jsx"],
      jsxRuntime: "automatic",
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});

test("worker correlates requests, ignores malformed messages and clears the index on rebuild failure", async (t) => {
  const replies = [];
  const worker = { postMessage: (reply) => replies.push(reply) };
  replaceProperty(t, globalThis, "self", worker);
  await import(workerUrl.href);
  const send = (data) => worker.onmessage({ data });
  for (const event of [
    undefined,
    null,
    {},
    { data: null },
    { data: 0 },
    { data: "index" },
    { data: {} },
    { data: { type: "scan" } },
  ]) {
    assert.doesNotThrow(() => worker.onmessage(event));
  }
  assert.deepEqual(replies, []);
  send({ id: 1, type: "search", query: "中文" });
  send({ id: 2, type: "index", lines: ["first", "中文 parseData"] });
  send({ id: "query", type: "search", query: "中文 data", maxResults: 1 });
  send({ id: 3, type: "scan", text: secrets[0][1] });
  send({ id: 4, type: "index", lines: [] });
  send({ id: 5, type: "search", query: "中文" });
  send({ id: 6, type: "index", lines: ["old_document"] });
  send({ id: 7, type: "search", query: "old_document" });
  send({ id: 8, type: "index", lines: null });
  send({ id: 9, type: "search", query: "old_document" });
  send({ id: 10, type: "scan", text: { secret: secrets[0][1] } });
  send({ id: 11, type: "unknown-operation", text: secrets[0][1] });
  send({ id: 12, type: "index", lines: ["fresh_document"] });
  send({ id: 13, type: "search", query: "fresh_document" });
  assert.deepEqual(replies, [
    { id: 1, type: "search", result: [] },
    { id: 2, type: "index", result: { lineCount: 2 } },
    {
      id: "query",
      type: "search",
      result: [
        {
          line: 2,
          ranges: [
            { start: 0, end: 2 },
            { start: 8, end: 12 },
          ],
          score: 2,
        },
      ],
    },
    { id: 3, type: "scan", result: scanAndRedactText(secrets[0][1]) },
    { id: 4, type: "index", result: { lineCount: 0 } },
    { id: 5, type: "search", result: [] },
    { id: 6, type: "index", result: { lineCount: 1 } },
    {
      id: 7,
      type: "search",
      result: [{ line: 1, ranges: [{ start: 0, end: 12 }], score: 1 }],
    },
    {
      id: 8,
      type: "error",
      requestType: "index",
      message: "Evidence inspection failed",
    },
    { id: 9, type: "search", result: [] },
    {
      id: 10,
      type: "error",
      requestType: "scan",
      message: "Evidence inspection failed",
    },
    {
      id: 11,
      type: "error",
      requestType: "unknown",
      message: "Unknown evidence inspection request",
    },
    { id: 12, type: "index", result: { lineCount: 1 } },
    {
      id: 13,
      type: "search",
      result: [{ line: 1, ranges: [{ start: 0, end: 14 }], score: 1 }],
    },
  ]);
});

test("worker pages through hits, survives invalid payloads, clears and disposes deterministically", async (t) => {
  const replies = [];
  const worker = { postMessage: (reply) => replies.push(reply) };
  replaceProperty(t, globalThis, "self", worker);
  await import(`${workerUrl.href}?lifecycle`);
  const send = (data) => {
    worker.onmessage({ data: structuredClone(data) });
    return replies.at(-1);
  };
  for (const id of [null, NaN, Infinity, {}]) {
    assert.equal(send({ id, type: "scan", text: "example" }), undefined);
  }
  assert.deepEqual(send({ id: 1, type: "index", lines: ["token", "token token", "token"] }).result, { lineCount: 3 });
  const search = { type: "search", query: "token", maxResults: 1 };
  const [first] = send({ ...search, id: 2 }).result;
  assert.equal(first.line, 2);
  const [second] = send({ ...search, id: 3, after: first }).result;
  assert.equal(second.line, 1);
  assert.equal(send({ ...search, id: 4, after: second }).result[0].line, 3);

  for (const options of [
    { query: 4 }, { maxResults: NaN }, { maxResults: Infinity }, { maxResults: "2" },
    { after: null }, { after: { line: 0, score: 1 } }, { after: { line: 1, score: 1.5 } },
  ]) {
    assert.deepEqual(send({ ...search, ...options, id: 5 }), {
      id: 5, type: "error", requestType: "search", message: "Evidence inspection failed",
    });
  }
  assert.deepEqual(send({ ...search, id: 6 }).result, [first]);
  assert.equal(send({ id: 7, type: "index", lines: new Array(3) }).requestType, "index");
  assert.deepEqual(send({ ...search, id: 8 }).result, []);
  send({ id: 9, type: "index", lines: ["token"] });
  assert.deepEqual(send({ id: 10, type: "clear" }), { id: 10, type: "clear", result: null });
  assert.deepEqual(send({ ...search, id: 11 }).result, []);
  send({ id: 12, type: "index", lines: ["token"] });
  assert.equal(send({ ...search, id: 13 }).result.length, 1);
  for (const id of [14, 15]) {
    assert.deepEqual(send({ id, type: "dispose" }), { id, type: "dispose", result: null });
  }
  assert.equal(send({ ...search, id: 16 }).requestType, "search");
  assert.equal(send({ id: 17, type: "index", lines: ["token"] }).requestType, "index");
});

test("preflight SSR reports scan counts accessibly with semantic styling and no source disclosure", async () => {
  const { default: LocalSecurityPreflight } = await import(componentUrl.href);
  const text = `${secrets[0][1]}\n${validId}\u202e`;
  const { clean, bidiClean, stats } = scanAndRedactText(text);
  const summary = { clean, bidiClean, stats, pending: false };
  const render = (props) =>
    renderToStaticMarkup(createElement(LocalSecurityPreflight, props));
  assert.match(render({}), /等待材料/);
  const pending = render({ summary: { ...summary, pending: true } });
  const html = render({ summary });
  assert.match(pending, /正在扫描/);
  assert.match(html, /<label[^>]*>选择本地文件<input type="file"/);
  assert.match(html, /role="status" aria-atomic="true"/);
  assert.match(html, /aria-labelledby=/);
  assert.match(html, /发现风险/);
  assert.match(html, /<dt>密钥<\/dt><dd>1<\/dd>/);
  assert.match(html, /GB 11643[^<]*<\/dt><dd>1<\/dd>/);
  assert.match(html, /Trojan Source<\/dt><dd>1 个异常字符<\/dd>/);
  assert.match(html, /\bcvd-diff-surface\b/);
  assert.match(html, /\btext-sm\b/);
  const source = readFileSync(componentUrl, "utf8");
  assert.match(
    source,
    /type Props = \{ summary\?: SecurityPreflightSummary \}/,
  );
  assert.doesNotMatch(
    html + pending + source,
    /<pre\b|#[0-9a-f]{6}\b|backdrop-blur|\btext-xs\b/i,
  );
  assert.ok(
    !html.includes(validId) &&
      !html.includes(secrets[0][1]) &&
      !html.includes("\u202e"),
  );
});

test("a local file scan handles worker messageerror and synchronous postMessage failure", async (t) => {
  const { default: LocalSecurityPreflight } = await import(componentUrl.href);
  const workers = [];
  let rejectPost = false;
  replaceProperty(
    t,
    globalThis,
    "Worker",
    class extends EventTarget {
      constructor() {
        super();
        workers.push(this);
      }
      postMessage(request) {
        if (rejectPost) throw new DOMException("Cannot send", "DataCloneError");
        this.request = request;
      }
      terminate() {
        this.terminated = true;
      }
    },
  );

  const react =
    React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const state = [];
  let effectFile;
  let cleanup;
  t.after(() => cleanup?.());
  function render() {
    const previous = react.H;
    let stateIndex = 0;
    let effect;
    react.H = {
      useId: () => "local-scan",
      useState(initialState) {
        const index = stateIndex++;
        if (!(index in state)) state[index] = initialState;
        return [
          state[index],
          (value) => {
            state[index] = value;
          },
        ];
      },
      useEffect(setup, [file]) {
        if (file !== effectFile) {
          effectFile = file;
          effect = setup;
        }
      },
    };
    let tree;
    try {
      tree = LocalSecurityPreflight({});
    } finally {
      react.H = previous;
    }
    if (effect) {
      cleanup?.();
      cleanup = effect();
    }
    return tree;
  }
  async function selectFile(text) {
    const label = render().props.children.find(
      (child) => child.type === "label",
    );
    const input = label.props.children.find((child) => child.type === "input");
    input.props.onChange({
      currentTarget: { files: [new File([text], "local.txt")] },
    });
    assert.match(renderToStaticMarkup(render()), /正在扫描/);
    await new Promise((resolve) => setImmediate(resolve));
    return workers.at(-1);
  }

  const token = secrets[0][1];
  const first = await selectFile(token);
  assert.deepEqual(first.request, { id: 1, type: "scan", text: token });
  first.dispatchEvent(new Event("messageerror"));
  assert.equal(first.terminated, true);
  assert.match(renderToStaticMarkup(render()), /扫描失败/);

  rejectPost = true;
  const second = await selectFile(token);
  assert.equal(second.terminated, true);
  assert.match(renderToStaticMarkup(render()), /扫描失败/);

  rejectPost = false;
  const third = await selectFile(token);
  const latest = await selectFile(token);
  assert.equal(third.terminated, true);
  const result = scanAndRedactText(token);
  third.dispatchEvent(
    new MessageEvent("message", { data: { id: 1, type: "scan", result } }),
  );
  assert.match(renderToStaticMarkup(render()), /正在扫描/);
  latest.dispatchEvent(
    new MessageEvent("message", { data: { id: 1, type: "scan", result } }),
  );
  assert.equal(latest.terminated, true);
  const html = renderToStaticMarkup(render());
  assert.match(html, /发现风险/);
  assert.match(html, /<dt>密钥<\/dt><dd>1<\/dd>/);
  assert.ok(!html.includes(token));
});

test.after(() => hooks.deregister());
