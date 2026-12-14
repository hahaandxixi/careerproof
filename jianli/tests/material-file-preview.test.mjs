import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transform } from "sucrase";

const require = createRequire(import.meta.url);

function load(name, modules) {
  const source = readFileSync(new URL("../src/components/" + name + ".tsx", import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => modules[id] ?? require(id), mod, mod.exports);
  return mod.exports;
}

const { previewProjectSource, defaultProjectSource } = load("ProjectFileReader", {
  "@/lib/api/client": {}, "@/lib/demo-display-identity.js": {}, "@/lib/evidence-anchor": {},
  "./AccessGate": {}, "./EvidenceSnippet": {},
});
const file = (relativePath, language = null, lineCount = 1, sizeBytes = 5) => ({ id: relativePath, relativePath, language, lineCount, sizeBytes });
const readme = file("ReadMe.md");
const nested = file("docs/README.txt");
const code = file("src/process.py", "Python", 17);
const testFile = file("tests/process.py", "Python", 4);
const empty = file("README", null, 1, 0);
const documentFile = file("document.txt", "Document", 200);
const files = Object.freeze([empty, nested, documentFile, testFile, code, readme]);

test("material preview restores an available file before the root README, preserving list order", () => {
  assert.equal(previewProjectSource(files, testFile.id), testFile);
  for (const stale of [null, empty.id, "removed.py"]) assert.equal(previewProjectSource(files, stale), readme);
  assert.equal(previewProjectSource([code, nested], null), nested);
});

test("material defaults to readable code or an indexed document while reports keep their source-only rule", () => {
  assert.equal(previewProjectSource([documentFile, testFile, code], null), code);
  assert.equal(previewProjectSource([documentFile], null), documentFile);
  assert.equal(previewProjectSource([empty], null), undefined);
  assert.equal(previewProjectSource([], null), undefined);
  assert.equal(defaultProjectSource(files), code);
  assert.equal(defaultProjectSource([empty, documentFile, nested]), undefined);
});

function props(search, reportReturnHref, user = { role: "student", id: "applicant" }) {
  const Preview = load("MaterialPreview", {
    "next/link": () => null, "next/navigation": { useSearchParams: () => new URLSearchParams(search) },
    "./AuthProvider": { useAuth: () => ({ user }) }, "./ProjectFileReader": () => null, "./VisualEvidencePanel": () => null,
  }).default;
  return Preview({ id: "version", reportReturnHref }).props.children.at(-1).props;
}

test("only a standalone applicant or portfolio preview receives the account for tab storage", () => {
  assert.equal(props("").previewOwnerId, "applicant");
  assert.equal(props("", "/portfolio?materialVersion=version").previewOwnerId, "applicant");
  for (const from of ["/reports/result", "/recommendations"]) assert.equal(props("", from).previewOwnerId, undefined);
  assert.equal(props("", undefined, null).previewOwnerId, undefined);
  assert.equal(props("", undefined, { id: "hr", role: "enterprise" }).previewOwnerId, undefined);
});

test("explicit file and line links stay distinct from an unaddressed preview", () => {
  assert.equal(props("").initialFileId, undefined);
  for (const query of ["fileId=", "lineStart=9", "lineEnd=13"]) assert.equal(props(query).initialFileId, "");
  const hit = props("fileId=main&lineStart=12");
  assert.deepEqual([hit.initialFileId, hit.initialLineStart, hit.initialLineEnd], ["main", 12, 12]);
  assert.equal(props("fileId=unknown").initialFileId, "unknown");
});
