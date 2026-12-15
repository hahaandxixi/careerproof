import {
  type CodeSearchHit,
  CodeSearchIndex,
  type CodeSearchPosition,
} from "../lib/code-search-index";
import {
  type SecurityScanResult,
  scanAndRedactText,
} from "../lib/security-redactor";

type RequestId = string | number;

export type EvidenceInspectorRequest = { id: RequestId } & (
  | { type: "scan"; text: string }
  | { type: "index"; lines: readonly string[] }
  | {
      type: "search";
      query: string;
      maxResults?: number;
      after?: CodeSearchPosition;
    }
  | { type: "clear" | "dispose" }
);

export type EvidenceInspectorResponse = { id: RequestId } & (
  | { type: "scan"; result: SecurityScanResult }
  | { type: "index"; result: { lineCount: number } }
  | { type: "search"; result: CodeSearchHit[] }
  | { type: "clear" | "dispose"; result: null }
  | {
      type: "error";
      requestType: EvidenceInspectorRequest["type"] | "unknown";
      message: string;
    }
);

declare const self: {
  onmessage: (event: MessageEvent<unknown>) => void;
  postMessage: (response: EvidenceInspectorResponse) => void;
};

let currentIndex: CodeSearchIndex | null = null;
let disposed = false;

function clearIndex() {
  currentIndex?.dispose();
  currentIndex = null;
}

function isSearchPosition(value: unknown): value is CodeSearchPosition {
  return (
    value !== null &&
    typeof value === "object" &&
    "line" in value &&
    typeof value.line === "number" &&
    Number.isSafeInteger(value.line) &&
    value.line > 0 &&
    "score" in value &&
    typeof value.score === "number" &&
    Number.isSafeInteger(value.score) &&
    value.score > 0
  );
}

self.onmessage = (event) => {
  const request = event?.data;
  if (
    !request ||
    typeof request !== "object" ||
    !("type" in request) ||
    !("id" in request)
  )
    return;
  const { id, type } = request;
  if (
    typeof id !== "string" &&
    (typeof id !== "number" || !Number.isFinite(id))
  )
    return;
  try {
    if (disposed && type !== "dispose") throw new Error("Inspector disposed");
    switch (type) {
      case "scan":
        if (!("text" in request) || typeof request.text !== "string")
          throw new TypeError("Expected scan text");
        self.postMessage({ id, type, result: scanAndRedactText(request.text) });
        break;
      case "index":
        clearIndex();
        if (!("lines" in request) || !Array.isArray(request.lines))
          throw new TypeError("Expected an array of source lines");
        for (const line of request.lines) {
          if (typeof line !== "string")
            throw new TypeError("Expected source lines");
        }
        currentIndex = CodeSearchIndex.fromLines(request.lines);
        self.postMessage({
          id,
          type,
          result: { lineCount: request.lines.length },
        });
        break;
      case "search": {
        if (!("query" in request) || typeof request.query !== "string")
          throw new TypeError("Expected a search query");
        const maxResults =
          "maxResults" in request ? request.maxResults : undefined;
        if (
          maxResults !== undefined &&
          (typeof maxResults !== "number" || !Number.isFinite(maxResults))
        )
          throw new TypeError("Expected a numeric result limit");
        const after = "after" in request ? request.after : undefined;
        if (after !== undefined && !isSearchPosition(after))
          throw new TypeError("Expected a search position");
        self.postMessage({
          id,
          type,
          result:
            currentIndex?.search(request.query, { maxResults, after }) ?? [],
        });
        break;
      }
      case "clear":
      case "dispose":
        disposed = type === "dispose";
        clearIndex();
        self.postMessage({ id, type, result: null });
        break;
      default:
        self.postMessage({
          id,
          type: "error",
          requestType: "unknown",
          message: "Unknown evidence inspection request",
        });
    }
  } catch {
    // Exceptions may include source material. Keep the reply limited to the failed operation.
    self.postMessage({
      id,
      type: "error",
      requestType:
        type === "scan" ||
        type === "index" ||
        type === "search" ||
        type === "clear" ||
        type === "dispose"
          ? type
          : "unknown",
      message: "Evidence inspection failed",
    });
  }
};
