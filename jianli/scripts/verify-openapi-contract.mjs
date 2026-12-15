import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const httpMethods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
const streamPath = "/api/v1/analysis-tasks/{task_id}/events";
const requiredOperations = {
  "/.well-known/oauth-protected-resource/api/v1/mcp": ["get"],
  "/api/v1/health": ["get"],
  "/api/v1/ready": ["get"],
  "/api/v1/auth/login": ["post"],
  "/api/v1/auth/logout": ["post"],
  "/api/v1/auth/refresh": ["post"],
  "/api/v1/auth/register": ["post"],
  "/api/v1/auth/session": ["get"],
  "/api/v1/users/me": ["get"],
  "/api/v1/mcp/discover": ["get"],
  "/api/v1/mcp": ["post"],
  "/api/v1/mcp-tools/invoke": ["post"],
  "/api/v1/jobs": ["get", "post"],
  "/api/v1/jobs/mine": ["get"],
  "/api/v1/matches": ["post"],
  "/api/v1/match-reports": ["get"],
  "/api/v1/match-reports/{report_id}": ["get"],
  "/api/v1/projects": ["get", "post"],
  "/api/v1/projects/{project_id}/versions": ["get", "post"],
  "/api/v1/resumes": ["get", "post"],
  "/api/v1/growth-tasks": ["get"],
  "/api/v1/growth-tasks/{task_id}": ["get"],
  "/api/v1/analysis-tasks/{task_id}": ["get"],
  [streamPath]: ["get"],
  "/api/v1/analysis-tasks/{task_id}/retry": ["post"],
  "/api/v1/career-plans": ["post"],
  "/api/v1/career-plans/async": ["post"],
  "/api/v1/career-plans/latest": ["get"],
  "/api/v1/career-plans/{plan_id}": ["get"],
};
const requiredSchemas = [
  "AnalysisTaskView", "CareerPlanResult", "DiscoveryDocument", "HealthData",
  "MatchReportHistorySummary", "MatchReportView", "ProtectedResourceMetadata", "TaskAccepted",
];
const bearerOperations = [
  ["get", "/api/v1/users/me"],
  ["post", "/api/v1/mcp-tools/invoke"],
  ["post", "/api/v1/jobs"],
  ["get", "/api/v1/match-reports"],
];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonBlank(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSchema(value) {
  return isObject(value) || typeof value === "boolean";
}

function checkSchemaReferences(document, schemas, errors) {
  const pending = [document];
  const broken = new Set();
  const schemaPrefix = "#/components/schemas/";
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) pending.push(...value);
    if (!isObject(value)) continue;
    const ref = value.$ref;
    if (typeof ref === "string" && ref.startsWith(schemaPrefix)) {
      const target = ref.slice(schemaPrefix.length).split("/").reduce((current, token) => {
        const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
        return current != null && Object.hasOwn(current, key) ? current[key] : undefined;
      }, schemas);
      if (!isSchema(target)) broken.add(ref);
    }
    pending.push(...Object.values(value));
  }
  for (const ref of broken) errors.push(`Unresolved component schema reference: ${ref}`);
}

function checkSecurity(requirements, schemes, label, errors) {
  if (requirements === undefined) return;
  if (!Array.isArray(requirements) || requirements.some(requirement => !isObject(requirement))) {
    errors.push(`${label} security must be an array of security requirement objects`);
    return;
  }
  for (const requirement of requirements) {
    for (const [name, scopes] of Object.entries(requirement)) {
      if (!Object.hasOwn(schemes, name) || !Array.isArray(scopes) || scopes.some(scope => typeof scope !== "string")) {
        errors.push(`${label} has an invalid security requirement for ${name}`);
      }
    }
  }
}

function checkResponses(operation, label, requiresJson, errors) {
  if (!isObject(operation.responses)) {
    errors.push(`${label} must declare a responses object`);
    return;
  }
  let success = false;
  let jsonSuccess = false;
  for (const [status, response] of Object.entries(operation.responses)) {
    const successful = /^2(?:\d{2}|XX)$/.test(status);
    if (successful) success = true;
    if (!isObject(response) || !nonBlank(response.description)) {
      errors.push(`${label} response ${status} must have a description`);
      continue;
    }
    if (response.content === undefined) continue;
    if (!isObject(response.content)) {
      errors.push(`${label} response ${status} must have a content object`);
      continue;
    }
    if (!Object.hasOwn(response.content, "application/json")) continue;
    if (!isSchema(response.content["application/json"]?.schema)) {
      errors.push(`${label} response ${status} must have an application/json schema`);
    } else if (successful) {
      jsonSuccess = true;
    }
  }
  if (!success) errors.push(`${label} must declare a 2xx response`);
  if (requiresJson && !jsonSuccess) errors.push(`${label} must declare a 2xx application/json response with a schema`);
}

// TypeScript's syntax tree omits comments and keeps call arguments separate from type arguments.
const pathParameter = "\u0000";
const uuidSegment = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function valueExpression(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
         ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) {
    node = node.expression;
  }
  return node;
}

function stringVariants(node, bindings) {
  node = valueExpression(node);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isIdentifier(node)) return bindings.get(node.text)?.strings ?? [pathParameter];
  if (ts.isConditionalExpression(node)) {
    return [...stringVariants(node.whenTrue, bindings), ...stringVariants(node.whenFalse, bindings)];
  }
  if (ts.isTemplateExpression(node)) {
    let variants = [node.head.text];
    for (const { expression, literal } of node.templateSpans) {
      const values = stringVariants(expression, bindings);
      variants = variants.flatMap(prefix => values.map(value => prefix + value + literal.text));
    }
    return variants;
  }
  return [pathParameter];
}

// null means the object omits method. A spread then preserves the preceding value.
const unknownMethod = Symbol("unknown method");

function frontendMethods(options, bindings) {
  if (!options) return [null];
  options = valueExpression(options);
  if (ts.isIdentifier(options)) {
    if (options.text === "undefined" && !bindings.has(options.text)) return [null];
    return bindings.get(options.text)?.methods ?? [unknownMethod];
  }
  if (ts.isCallExpression(options) && ts.isIdentifier(options.expression)) {
    return bindings.get(options.expression.text)?.returnMethods ?? [unknownMethod];
  }
  if (ts.isConditionalExpression(options)) {
    return [...frontendMethods(options.whenTrue, bindings), ...frontendMethods(options.whenFalse, bindings)];
  }
  if (!ts.isObjectLiteralExpression(options)) return [unknownMethod];
  let methods = [null];
  for (const property of options.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = frontendMethods(property.expression, bindings);
      methods = [...new Set(spread.flatMap(method => method === null ? methods : [method]))];
      continue;
    }
    const key = property.name;
    if (ts.isComputedPropertyName(key) && !ts.isStringLiteralLike(key.expression)) {
      methods = [unknownMethod];
      continue;
    }
    if ((ts.isComputedPropertyName(key) ? key.expression.text : key.text) !== "method") continue;
    if (!(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))) {
      methods = [unknownMethod];
      continue;
    }
    const value = ts.isPropertyAssignment(property) ? property.initializer : key;
    methods = stringVariants(value, bindings).map(method =>
      method.includes(pathParameter) ? unknownMethod : method.toLowerCase());
  }
  return methods;
}

function checkFrontendReferences(paths, sources, errors) {
  const routes = [];
  for (const [path, item] of Object.entries(paths)) {
    if (path.startsWith("/api/v1/") && isObject(item)) {
      const segments = path.split("/").map(part => /^\{[^{}]+\}$/.test(part) ? pathParameter : part);
      routes.push({
        path, segments, parameterCount: segments.filter(part => part === pathParameter).length,
        hasOperation: Object.entries(item).some(([method, operation]) => httpMethods.has(method) && isObject(operation)),
      });
    }
  }
  // Prefer a declared static sibling, including a literal UUID, over a matching template.
  routes.sort((a, b) => a.parameterCount - b.parameterCount);

  for (const [file, source] of Object.entries(sources)) {
    if (!source.includes("/api/v1") && !/\brequest\b/.test(source)) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const checkedArguments = new Set();
    function check(node, bindings, relative, methods = []) {
      const variants = new Set(stringVariants(node, bindings).map(value => value.split(/[?#]/, 1)[0]));
      for (let path of variants) {
        path = path.replace(/^\/backend(?=\/api\/v1\/)/, "");
        if (relative && path.startsWith("/") && !path.startsWith("/api/v1/")) path = `/api/v1${path}`;
        if (!path.startsWith("/api/v1/")) continue;
        const segments = path.split("/");
        const route = routes.find(candidate => candidate.segments.length === segments.length &&
          candidate.segments.every((part, i) => part === segments[i] ||
            (part === pathParameter && uuidSegment.test(segments[i]))));
        const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        const location = `(${file}:${line + 1})`;
        if (!route || (!methods.length && !route.hasOperation)) {
          errors.push(`Orphaned frontend V1 reference: ${path.replaceAll(pathParameter, "*")} ${location}`);
        } else {
          for (const method of new Set(methods.map(value => value ?? "get"))) {
            if (method === unknownMethod) {
              errors.push(`Cannot determine frontend HTTP method: ${route.path} ${location}`);
            } else if (!isObject(paths[route.path][method])) {
              errors.push(`Missing frontend HTTP method: ${method.toUpperCase()} ${route.path} ${location}`);
            }
          }
        }
      }
    }

    function visit(node, bindings) {
      if (ts.isBlock(node) || ts.isFunctionLike(node)) bindings = new Map(bindings);
      if (ts.isSourceFile(node) || ts.isBlock(node)) {
        for (const declaration of node.statements) {
          if (!ts.isFunctionDeclaration(declaration) || !declaration.name) continue;
          const statements = declaration.body?.statements;
          const returned = statements?.length === 1 && ts.isReturnStatement(statements[0]) && statements[0].expression;
          // A literal return (e.g. jsonBody) can prove a spread leaves method untouched.
          // Parameters and captured values are unknown in this summary.
          const returnMethods = returned && ts.isObjectLiteralExpression(valueExpression(returned))
            ? frontendMethods(returned, new Map()) : [unknownMethod];
          bindings.set(declaration.name.text, { returnMethods });
        }
      }
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
        if (node.initializer && (node.parent.flags & ts.NodeFlags.Const)) {
          bindings.set(node.name.text, {
            strings: stringVariants(node.initializer, bindings),
            methods: frontendMethods(node.initializer, bindings),
          });
        } else {
          // Keep the shadow even if the binding's value is unknown (including a local `undefined`).
          bindings.set(node.name.text, {});
        }
      }
      if (ts.isCallExpression(node) && node.arguments.length) {
        const callee = node.expression;
        const request = ts.isIdentifier(callee) && callee.text === "request";
        const fetch = ts.isIdentifier(callee) ? callee.text === "fetch" :
          ts.isPropertyAccessExpression(callee) && callee.name.text === "fetch";
        if (request || fetch) {
          const [url, options] = node.arguments;
          check(url, bindings, request, frontendMethods(options, bindings));
          checkedArguments.add(valueExpression(url));
        }
      }
      if (!checkedArguments.has(node) && (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))) {
        check(node, bindings, false);
      }
      ts.forEachChild(node, child => visit(child, bindings));
    }
    visit(tree, new Map());
  }
}

/** Verify the supplied document and optional filename-to-source map without I/O. */
export function verifyOpenApiContract(contract, { frontendSources = {} } = {}) {
  const errors = [];
  if (typeof contract?.openapi !== "string" || !contract.openapi.startsWith("3.1.")) {
    errors.push("Expected OpenAPI 3.1.x version in openapi");
  }
  for (const key of ["title", "version"]) {
    if (!nonBlank(contract?.info?.[key])) errors.push(`info.${key} must be a non-empty string`);
  }

  const paths = isObject(contract?.paths) ? contract.paths : {};
  const schemas = isObject(contract?.components?.schemas) ? contract.components.schemas : {};
  const schemes = isObject(contract?.components?.securitySchemes) ? contract.components.securitySchemes : {};
  for (const name of requiredSchemas) {
    if (!isObject(schemas[name])) errors.push(`Missing required component schema: ${name}`);
  }
  if (schemes.HTTPBearer?.type !== "http" || schemes.HTTPBearer.scheme !== "bearer") {
    errors.push("components.securitySchemes.HTTPBearer must use type http and scheme bearer");
  }
  checkSecurity(contract?.security, schemes, "Root", errors);
  checkSchemaReferences(contract, schemas, errors);

  for (const [path, methods] of Object.entries(requiredOperations)) {
    if (!isObject(paths[path])) {
      errors.push(`Missing required path: ${path}`);
      continue;
    }
    for (const method of methods) {
      if (!isObject(paths[path][method])) errors.push(`Missing required HTTP method: ${method.toUpperCase()} ${path}`);
    }
  }

  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith("/") || !isObject(item)) {
      errors.push(`Invalid path item: ${path}`);
      continue;
    }
    for (const [method, operation] of Object.entries(item)) {
      if (["$ref", "summary", "description", "servers", "parameters"].includes(method) || method.startsWith("x-")) continue;
      const label = `${method.toUpperCase()} ${path}`;
      if (!httpMethods.has(method) || !isObject(operation)) {
        errors.push(`Invalid HTTP operation: ${label}`);
        continue;
      }
      checkSecurity(operation.security, schemes, label, errors);
      const requiresJson = path !== streamPath && requiredOperations[path]?.includes(method);
      checkResponses(operation, label, requiresJson, errors);
    }
  }

  for (const [method, path] of bearerOperations) {
    const operation = paths[path]?.[method];
    if (!isObject(operation)) continue;
    const security = operation.security ?? contract.security;
    if (!Array.isArray(security) || !security.length ||
        !security.every(requirement => isObject(requirement) && Array.isArray(requirement.HTTPBearer))) {
      errors.push(`${method.toUpperCase()} ${path} must require HTTPBearer security`);
    }
  }

  checkFrontendReferences(paths, frontendSources, errors);
  return { passed: errors.length === 0, errors };
}

export function readFrontendSources(src = fileURLToPath(new URL("../src/", import.meta.url))) {
  const sources = {};
  function visit(directory, prefix) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = join(directory, entry.name);
      const relative = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) visit(filename, relative);
      if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) sources[relative] = readFileSync(filename, "utf8");
    }
  }
  visit(src, "src");
  return sources;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length && !/^--contract=.+$/.test(args[0]))) {
      throw new Error("Usage: node scripts/verify-openapi-contract.mjs [--contract=...]");
    }
    const filename = args[0]?.slice("--contract=".length) ?? new URL("../../contracts/openapi-3.1.json", import.meta.url);
    const contract = JSON.parse(readFileSync(filename, "utf8"));
    const { passed, errors } = verifyOpenApiContract(contract, { frontendSources: readFrontendSources() });
    if (passed) console.log("OPENAPI-CONTRACT PASS: OpenAPI 3.1.x, required operations, JSON schemas, security, and frontend V1 references");
    else {
      for (const error of errors) console.error(`OPENAPI-CONTRACT FAIL: ${error}`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`OPENAPI-CONTRACT FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
