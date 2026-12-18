import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import {
  isValidChineseId18,
  scanAndRedactText,
} from "../src/lib/security-redactor.ts";

const redact = (text) =>
  scanAndRedactText(text, { detectEntropy: false }).redactedText;

test("GB 11643 IDs accept adjacent ASCII letters but reject adjacent digits", () => {
  for (const id of [
    "442000199001011233",
    "11010519491231002X",
    "11010519491231002x",
  ]) {
    assert.equal(redact(`id${id}name`), "id[REDACTED:chinese-id-18]name");
    for (const longer of [`9${id}name`, `id${id}9`]) {
      assert.equal(redact(longer), longer);
    }
  }
  // This Zhongshan prefix has check digit 3.
  for (const invalid of ["442000199001011234name", "44200019900101123Xname"]) {
    assert.equal(redact(invalid), invalid);
  }
});

test("Zhongshan address codes and the China calendar date are honored at midnight", (t) => {
  const march1 = "442000202603010179";
  let now = Date.parse("2026-02-28T15:59:59.999Z");
  t.mock.method(Date, "now", () => now);
  assert.equal(isValidChineseId18(march1), false);
  now++;
  assert.equal(redact(march1), "[REDACTED:chinese-id-18]");
  assert.equal(isValidChineseId18("442000202603020174"), false);
  assert.equal(isValidChineseId18("44200020000229017X"), true);
  assert.equal(isValidChineseId18("000000200002290176"), false);
  assert.equal(isValidChineseId18("990105200002290172"), false);
});

const encode = (json) => Buffer.from(json).toString("base64url");
const jwt = (header, claims, signature = "c2ln") =>
  [encode(header), encode(claims), signature].join(".");

test("JWT redaction parses UTF-8 JSON with whitespace in either segment", () => {
  const claims = ' \r\n{ "sub" : "示例" }\t';
  for (const space of ["", " ", "\t", "\r", "\n"]) {
    for (const header of [
      `${space}{ "alg" : "HS256", "typ":"JWT" }\r\n`,
      `${space}{\n "kid":"示例", "alg":"RS256" }`,
    ]) {
      const token = jwt(header, claims);
      assert.equal(redact(`Bearer ${token};`), "Bearer [REDACTED:jwt];");
    }
  }
  assert.equal(redact(jwt('{ "alg": "none" }', claims, "")), "[REDACTED:jwt]");
  for (const token of [
    jwt('{"other":true}', claims),
    jwt('{"alg":123}', claims),
    jwt('{"alg":"HS256"}', "[42]"),
    jwt('{"alg":"HS256"}', "{"),
    jwt('{"alg":"HS256"}', claims, ""),
    jwt(
      '{"alg":"HS256"}',
      Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
    ),
  ]) {
    assert.equal(redact(token), token);
  }
});

test("compact JWE redaction consumes all five segments in text and URLs", () => {
  const iv = encode(Buffer.alloc(12, 0xff));
  const ciphertext = encode(Buffer.from([0xfb, 0xff, 0x80, 0x00]));
  const tag = encode(Buffer.alloc(16, 0xfb));
  const compact = (header, key) =>
    [encode(header), key, iv, ciphertext, tag].join(".");
  const header = ' \t{\r\n "enc" : "A128GCM", "alg" : "A128KW" }\n';
  const wrappedKey = encode(Buffer.alloc(24, 0xab));
  for (const token of [
    compact(header, wrappedKey),
    compact('{ "alg": "dir", "enc": "A128GCM" }', ""),
    // These opaque key bytes also resemble JWS claims when decoded.
    compact(header, encode('{"sample":"wrapped key"}')),
  ]) {
    assert.equal(redact(`Bearer ${token};`), "Bearer [REDACTED:jwt];");
    const url = `https://example.test/share?token=${token}&page=2`;
    const expected = "https://example.test/share?token=[REDACTED:jwt]&page=2";
    assert.equal(redact(url), expected);
    assert.equal(scanAndRedactText(url).redactedText, expected);
  }
  for (const invalid of [
    compact('{"alg":"A128KW"}', wrappedKey),
    compact('{"enc":"A128GCM"}', wrappedKey),
    [encode(header), wrappedKey, iv, ciphertext].join("."),
  ]) {
    assert.equal(redact(invalid), invalid);
  }
});

test("repeated header markers do not cause a new decode at each offset", (t) => {
  const decode = t.mock.method(globalThis, "atob");
  const invalid = `prefix${"eyJ".repeat(4096)}.e30.c2ln`;
  const valid = jwt('{ "alg": "HS256" }', "{}");
  assert.equal(redact(`${invalid} ${valid}`), `${invalid} [REDACTED:jwt]`);
  assert.ok(decode.mock.callCount() <= 4);
});

test("provider tokens embedded in identifiers are redacted at their actual offsets", () => {
  const suffix = "Ab3dEf4h".repeat(4);
  for (const [kind, prefix, body] of [
    ["aws-access-key", "AKIA", "A1B2C3D4".repeat(2)],
    ["aws-access-key", "ASIA", "Z9Y8X7W6".repeat(2)],
    ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"].map((p) => [
      "github-token",
      p,
      suffix,
    ]),
    ["openai-key", "sk-", suffix],
    ["openai-key", "sk-", "a".repeat(32)],
    ["openai-key", "sk-proj-", suffix],
    ["aliyun-access-key", "LTAI", suffix],
    ["tencent-cloud-key", "AKID", suffix],
  ]) {
    for (const label of ["file_", "myVar", "field/", "path-"]) {
      assert.equal(
        redact(`${label}${prefix}${body}.`),
        `${label}[REDACTED:${kind}].`,
      );
    }
  }
  const slug = "task-verify-current-material-format";
  assert.equal(redact(slug), slug);
});

test("cloud secret assignments redact only credential values with entropy detection off", () => {
  const value = "u4B/e6F+Q7zD".repeat(3) + "==";
  for (const [field, kind] of [
    ["AWS_SECRET_ACCESS_KEY", "aws-secret-access-key"],
    ["awsSecretAccessKey", "aws-secret-access-key"],
    ["SecretAccessKey", "aws-secret-access-key"],
    ["AccessKeySecret", "aliyun-access-key-secret"],
    ["ALIBABA_CLOUD_ACCESS_KEY_SECRET", "aliyun-access-key-secret"],
    ["SecretKey", "tencent-secret-key"],
    ["TENCENTCLOUD_SECRET_KEY", "tencent-secret-key"],
  ]) {
    assert.equal(
      redact(`"${field}" : "${value}"`),
      `"${field}" : "[REDACTED:${kind}]"`,
    );
    assert.equal(redact(`${field}=${value};`), `${field}=[REDACTED:${kind}];`);
    for (const example of [
      `${field} = short`,
      `${field} reference ${value}`,
      `unrelated${field}=${value}`,
    ]) {
      assert.equal(redact(example), example);
    }
  }
});

// Load the same TSX component used by the material dropzone, with Node's test runner.
const componentUrl = new URL(
  "../src/components/LocalSecurityPreflight.tsx",
  import.meta.url,
);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL === componentUrl.href &&
      specifier === "../lib/security-redactor"
    ) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url !== componentUrl.href) return next(url, context);
    const { code } = transform(readFileSync(componentUrl, "utf8"), {
      transforms: ["typescript", "jsx"],
      jsxRuntime: "automatic",
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});
const { default: Preflight } = await import(componentUrl.href);
hooks.deregister();

function mountPicker(t, standalone) {
  const react =
    React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const state = [];
  const summary = {
    clean: true,
    bidiClean: true,
    stats: { secrets: 0, pii: 0, entropy: 0, trojanSource: 0 },
    pending: false,
  };
  let selectedFile;
  let activeFile;
  let cleanup;
  t.after(() => cleanup?.());
  function render() {
    const previous = react.H;
    let index = 0;
    let effect;
    react.H = {
      useId: () => "preflight-test",
      useState(initial) {
        const slot = index++;
        if (!(slot in state)) state[slot] = initial;
        return [
          state[slot],
          (value) => {
            state[slot] = value;
          },
        ];
      },
      useEffect(setup, [file]) {
        if (activeFile === file) return;
        activeFile = file;
        effect = setup;
      },
    };
    let tree;
    try {
      tree = Preflight({ selectedFile, summary });
    } finally {
      react.H = previous;
    }
    if (effect) {
      cleanup?.();
      cleanup = effect();
    }
    return tree;
  }
  return async (file) => {
    if (standalone) {
      const label = render().props.children.find(
        (child) => child.type === "label",
      );
      const input = label.props.children.find(
        (child) => child.type === "input",
      );
      input.props.onChange({ currentTarget: { files: [file] } });
    } else {
      selectedFile = file;
    }
    const initial = renderToStaticMarkup(render());
    assert.doesNotMatch(initial, /未发现风险/);
    await setImmediate();
    return renderToStaticMarkup(render());
  };
}

test("uploadable non-text materials do not prompt the applicant to replace a valid file", async (t) => {
  const select = mountPicker(t, false);
  for (const [name, type] of [["作品.zip", "application/zip"], ["简历.pdf", "application/pdf"], ["作品.docx", ""]]) {
    const html = await select(new File(["data"], name, { type }));
    assert.match(html, /浏览器仅扫描 TXT 内容/);
    assert.match(html, /自行检查/);
    assert.doesNotMatch(html, /未发现风险|请选择 UTF|Trojan Source/);
  }
});

for (const standalone of [true, false]) {
  test(`${standalone ? "standalone picker" : "selected material"} checks the declared MIME of a .txt file`, async (t) => {
    const select = mountPicker(t, standalone);
    const asciiFile = (type) =>
      new File(["plain ASCII"], "renamed.txt", { type });
    for (const type of [
      "application/pdf",
      "application/octet-stream",
      "image/png",
    ]) {
      assert.match(
        await select(asciiFile(type)),
        /二进制内容或不支持的编码/,
        type,
      );
    }
    const text = t.mock.fn(async () => "plain ASCII");
    assert.match(
      await select({ name: "renamed.txt", type: "application/zip", text }),
      /二进制内容或不支持的编码/,
    );
    assert.equal(text.mock.callCount(), 0);
    for (const type of [
      "text/csv",
      "text/plain; charset=utf-8",
      "application/json",
      "application/ld+json",
      "application/xml",
      "application/javascript",
      "application/x-javascript",
      "application/typescript",
      "application/vnd.example+json",
      "image/svg+xml",
    ]) {
      assert.match(await select(asciiFile(type)), /未发现风险/, type);
    }
  });

  test(`${standalone ? "standalone picker" : "selected material"} decodes BOMs and warns on unsupported files`, async (t) => {
    const select = mountPicker(t, standalone);
    const secret = "ghp_" + "aB9".repeat(10);
    const text = `证据\n${secret}`;
    const le = Buffer.from(`\uFEFF${text}`, "utf16le");
    for (const content of [
      Buffer.from(text),
      Buffer.from(`\uFEFF${text}`),
      le,
      Buffer.from(le).swap16(),
    ]) {
      const html = await select(new File([content], "sample.TXT"));
      assert.match(html, /<dt>密钥<\/dt><dd>1<\/dd>/);
      assert.ok(!html.includes(secret));
    }
    const mock = { name: "mock.txt", text: async () => text };
    assert.match(await select(mock), /发现风险/);
    assert.match(
      await select(new File(["普通文本"], "clean.txt")),
      /未发现风险/,
    );
    for (const name of ["other.pdf", "archive.ZIP"]) {
      const html = await select({
        name,
        arrayBuffer: () => assert.fail("unsupported file read"),
      });
      assert.match(html, /仅扫描 TXT 内容/);
      assert.doesNotMatch(html, /未发现风险/);
    }
    for (const content of [
      [0x61, 0, 0x62],
      [0xff],
      [0xff, 0xfe, 0x61],
      [0xfe, 0xff, 0xd8, 0],
      [0xff, 0xfe, 0, 0],
      [0x50, 0x4b, 3, 4],
      Buffer.from("%PDF-1.7\n"),
    ]) {
      const html = await select(
        new File([Uint8Array.from(content)], "binary.txt"),
      );
      assert.match(html, /二进制内容或不支持的编码/);
      assert.doesNotMatch(html, /未发现风险/);
    }
  });
}
