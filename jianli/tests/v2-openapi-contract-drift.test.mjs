import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { readFrontendSources, verifyOpenApiContract } from "../scripts/verify-openapi-contract.mjs";

const contract = JSON.parse(readFileSync(new URL("../../contracts/openapi-3.1.json", import.meta.url), "utf8"));

function assertDrift(result, diagnostic) {
  assert.equal(result.passed, false);
  assert.match(result.errors.join("\n"), diagnostic);
}

test("the repository contract covers the frontend V1 references", () => {
  const frontendSources = readFrontendSources();
  assert.ok(Object.hasOwn(frontendSources, "src/lib/api/client.ts"));
  const result = verifyOpenApiContract(contract, { frontendSources });
  assert.deepEqual(result, { passed: true, errors: [] }, result.errors.join("\n"));
});

test("a non-3.1 OpenAPI version is rejected", () => {
  assertDrift(verifyOpenApiContract({ ...contract, openapi: "3.0.3" }), /OpenAPI 3\.1\.x/);
});

for (const path of ["/api/v1/mcp/discover", "/api/v1/mcp", "/api/v1/auth/logout"]) {
  test(`rejects removal of ${path}`, () => {
    const changed = structuredClone(contract);
    delete changed.paths[path];
    const result = verifyOpenApiContract(changed);
    assert.equal(result.passed, false);
    assert.ok(result.errors.includes(`Missing required path: ${path}`), result.errors.join("\n"));
  });
}

test("rejects an orphaned frontend V1 literal with its source location", () => {
  const frontendSources = {
    "src/app/api/fake/route.ts": 'export const GET = () => fetch("/api/v1/nonexistent-endpoint?limit=1");',
  };
  assertDrift(verifyOpenApiContract(contract, { frontendSources }),
    /Orphaned frontend V1 reference: \/api\/v1\/nonexistent-endpoint \(src\/app\/api\/fake\/route\.ts:1\)/);
});

test("checks static suffixes after a template path parameter in the API client", () => {
  const frontendSources = {
    "src/lib/api/client.ts": [
      'const API_PREFIX = "/backend/api/v1";',
      'request<Page<Job>>(`/jobs/${jobId}/applications?${query}`);',
      'request<Page<Job>>(`/jobs/${jobId}/nonexistent-endpoint?${query}`);',
    ].join("\n"),
  };
  const result = verifyOpenApiContract(contract, { frontendSources });
  assert.deepEqual(result, {
    passed: false,
    errors: ["Orphaned frontend V1 reference: /api/v1/jobs/*/nonexistent-endpoint (src/lib/api/client.ts:3)"],
  });
});

const clientFile = "src/lib/api/client.ts";
const clientSources = { [clientFile]: readFileSync(new URL("../src/lib/api/client.ts", import.meta.url), "utf8") };

for (const [path, diagnostic] of [
  ["/api/v1/applications/{application_id}/resume-download", /Orphaned frontend V1 reference: \/api\/v1\/applications\/\*\/resume-download /],
  ["/api/v1/applications/mine", /Orphaned frontend V1 reference: \/api\/v1\/applications\/mine /],
]) {
  test(`removing ${path} breaks a real API client call`, () => {
    const changed = structuredClone(contract);
    delete changed.paths[path];
    assertDrift(verifyOpenApiContract(changed, { frontendSources: clientSources }), diagnostic);
  });
}

for (const method of ["get", "post"]) {
  test(`the verification endpoint requires its frontend ${method.toUpperCase()} operation`, () => {
    const path = "/api/v1/applications/{application_id}/verification";
    const changed = structuredClone(contract);
    delete changed.paths[path][method];
    const result = verifyOpenApiContract(changed, { frontendSources: clientSources });
    assertDrift(result, new RegExp(`Missing frontend HTTP method: ${method.toUpperCase()} ${path} \\(`));
    assert.equal(result.errors.length, 1);
  });
}

test("comments are ignored while strings, nested generics and fetch options retain their meaning", () => {
  const frontendSources = {
    "fixture.ts": [
      'const API_PREFIX = "/backend/api/v1";',
      '// fetch("/api/v1/in-a-line-comment");',
      '/* request<Unused>("/in-a-block-comment");',
      '   const example = "/api/v1/another-comment"; */',
      'const url = "https://example.test"; fetch("/api/v1/jobs");',
      'const note = "/*";',
      'fetch<Box<{ a: string;',
      '  b: Nested<Row> }>>(`${API_PREFIX}/applications/${id}/verification`, {',
      '  /* method: "GET" */ method: "DELETE",',
      '});',
      'const end = "*/"; fetch("/api/v1/missing?ref=https://example.test");',
    ].join("\n"),
  };
  const result = verifyOpenApiContract(contract, { frontendSources });
  assert.deepEqual(result.errors, [
    "Missing frontend HTTP method: DELETE /api/v1/applications/{application_id}/verification (fixture.ts:8)",
    "Orphaned frontend V1 reference: /api/v1/missing (fixture.ts:11)",
  ]);
});

test("PUT, PATCH and DELETE are checked at the call using the options", () => {
  const path = "/api/v1/applications/{application_id}/verification";
  const frontendSources = {
    "methods.ts": [
      'const options = { method: "PUT" };',
      'const method = "PATCH";',
      'fetch(`/api/v1/applications/${id}/verification`, options);',
      'request<Row>(`/applications/${id}/verification`, { method });',
      'fetch(`/backend/api/v1/applications/${id}/verification`, { method: "DELETE" });',
    ].join("\n"),
  };
  const result = verifyOpenApiContract(contract, { frontendSources });
  assert.deepEqual(result.errors, ["PUT", "PATCH", "DELETE"].map((method, i) =>
    `Missing frontend HTTP method: ${method} ${path} (methods.ts:${i + 3})`));
});

test("type assertions, satisfies and ordered spreads preserve the effective method", () => {
  const frontendSources = {
    "options.ts": [
      'const opts = { method: "DELETE" };',
      'fetch("/api/v1/health", { method: "GET", ...opts });',
      'fetch("/api/v1/health", { method: "DELETE" } as const);',
      'fetch("/api/v1/health", (opts satisfies RequestInit));',
      'fetch(`/api/v1/mcp-tools/grants/${id}`, { method: "GET", ...opts });',
      'fetch("/api/v1/health", { ...opts, method: "GET" as const });',
      'const body = { body: "data" } satisfies RequestInit;',
      'fetch("/api/v1/health", { method: "DELETE", ...body });',
      'fetch("/api/v1/health", undefined);',
      'fetch(`/api/v1/mcp-tools/grants/${id}`, undefined);',
    ].join("\n"),
  };
  const result = verifyOpenApiContract(contract, { frontendSources });
  assert.deepEqual(result.errors, [
    ...[2, 3, 4, 8].map(line => `Missing frontend HTTP method: DELETE /api/v1/health (options.ts:${line})`),
    "Missing frontend HTTP method: GET /api/v1/mcp-tools/grants/{grant_id} (options.ts:10)",
  ]);
});

test("reports an unknown overriding spread unless a later property fixes the method", () => {
  const frontendSources = {
    "spread.ts": [
      'function probe(opts: RequestInit) {',
      '  fetch("/api/v1/health", { method: "GET", ...opts });',
      '  fetch("/api/v1/health", { ...opts, method: "GET" });',
      '}',
      'const overrides = flag ? { method: "DELETE" } : {};',
      'fetch(`/api/v1/mcp-tools/grants/${id}`, { method: "PATCH", ...overrides });',
      'const method = "GET";',
      'const accessor = { get method() { return runtimeMethod(); } };',
      'fetch("/api/v1/health", { method, ...accessor });',
    ].join("\n"),
  };
  const result = verifyOpenApiContract(contract, { frontendSources });
  assert.deepEqual(result.errors, [
    "Cannot determine frontend HTTP method: /api/v1/health (spread.ts:2)",
    "Missing frontend HTTP method: PATCH /api/v1/mcp-tools/grants/{grant_id} (spread.ts:6)",
    "Cannot determine frontend HTTP method: /api/v1/health (spread.ts:9)",
  ]);
});

test("a literal UUID matches a parameter unless the contract declares that exact route", () => {
  const literal = "/api/v1/applications/11111111-2222-3333-4444-555555555555";
  const frontendSources = { "uuid.ts": `fetch("${literal}?scope=product");` };
  assert.deepEqual(verifyOpenApiContract(contract, { frontendSources }), { passed: true, errors: [] });
  const changed = structuredClone(contract);
  for (const staticItem of [{ post: changed.paths["/api/v1/applications"].post }, { parameters: [] }]) {
    changed.paths[literal] = staticItem;
    assert.deepEqual(verifyOpenApiContract(changed, { frontendSources }).errors, [
      `Missing frontend HTTP method: GET ${literal} (uuid.ts:1)`,
    ]);
  }
  const reference = { "uuid.ts": `const url = "${literal}";` };
  assert.deepEqual(verifyOpenApiContract(changed, { frontendSources: reference }).errors, [
    `Orphaned frontend V1 reference: ${literal} (uuid.ts:1)`,
  ]);
});

test("rejects required method, JSON response, schema reference, and bearer security drift", () => {
  const changed = structuredClone(contract);
  delete changed.paths["/api/v1/jobs"].post;
  delete changed.paths["/api/v1/health"].get.responses["200"].content;
  delete changed.components.schemas.HealthData;
  changed.paths["/api/v1/users/me"].get.security = [];
  const result = verifyOpenApiContract(changed);
  assertDrift(result, /Missing required HTTP method: POST \/api\/v1\/jobs/);
  assertDrift(result, /GET \/api\/v1\/health must declare a 2xx application\/json response/);
  assertDrift(result, /Unresolved component schema reference: #\/components\/schemas\/HealthData/);
  assertDrift(result, /GET \/api\/v1\/users\/me must require HTTPBearer security/);
});
