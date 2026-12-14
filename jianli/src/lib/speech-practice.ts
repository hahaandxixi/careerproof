/** Browser speech helpers for the mock-interview practice page.
 *
 * Kept free of React and of any direct `window` access at module scope so the
 * same file runs unchanged under Node's test runner (SSR / unit tests) and in
 * the browser. Every entry point degrades to "unsupported" instead of throwing.
 */

export type SpeechCapabilities = { tts: boolean; stt: boolean };

type SpeechHost = {
  speechSynthesis?: { speak?: unknown } | null;
  SpeechRecognition?: unknown;
  webkitSpeechRecognition?: unknown;
};

/** Reads the host object without assuming a browser: `undefined` means "this
 * environment" (window in a browser, globalThis in Node), so SSR reports both
 * capabilities as unavailable instead of throwing. */
function speechHost(win?: unknown): SpeechHost | null {
  const candidate = win === undefined ? (globalThis as unknown) : win;
  return candidate && typeof candidate === "object" ? (candidate as SpeechHost) : null;
}

export function detectSpeechCapabilities(win?: unknown): SpeechCapabilities {
  const host = speechHost(win);
  if (!host) return { tts: false, stt: false };
  return {
    tts: typeof host.speechSynthesis?.speak === "function",
    stt: typeof host.SpeechRecognition === "function" || typeof host.webkitSpeechRecognition === "function",
  };
}

/** Trims to the cap without ever splitting a surrogate pair, so a dictated
 * emoji or rare CJK character is dropped whole rather than corrupted. */
function clampSpeech(value: string, maxLength: number) {
  const limit = Number.isFinite(maxLength) ? Math.max(0, Math.floor(maxLength)) : value.length;
  if (value.length <= limit) return value;
  let cut = value.slice(0, limit);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return cut.replace(/\s+$/, "");
}

/** A space is needed only between two word-like boundaries: the existing draft
 * must not already end with whitespace or punctuation, and the dictated chunk
 * must not open with punctuation that should hug the previous sentence. */
const TRAILING_SPACE_OR_PUNCT = /[\s，。！？；：、）》」』”’…—,.!?;:)\]]$/;
const LEADING_PUNCT = /^[，。！？；：、）》」』”’…—,.!?;:)\]]/;

/** Appends one recognised chunk to whatever the candidate already typed.
 * Existing text is preserved verbatim; a separator is inserted only when the
 * two parts would otherwise collide, and the result never exceeds maxLength. */
export function appendDictatedText(existing: string, dictated: string, maxLength = 4000) {
  const base = typeof existing === "string" ? existing : "";
  const chunk = typeof dictated === "string" ? dictated.trim() : "";
  if (!chunk) return base;
  const limit = Number.isFinite(maxLength) ? Math.max(0, Math.floor(maxLength)) : base.length + chunk.length + 1;
  if (!base.trim()) return clampSpeech(chunk, limit);
  if (base.length >= limit) return base;
  const separator = TRAILING_SPACE_OR_PUNCT.test(base) || LEADING_PUNCT.test(chunk) ? "" : " ";
  const budget = limit - base.length - separator.length;
  if (budget <= 0) return base;
  const fitted = clampSpeech(chunk, budget);
  return fitted ? `${base}${separator}${fitted}` : base;
}

const TRAILING_STOP = /[。！？!?…；;，,、\s]+$/;

function spoken(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function withoutStop(value: string) {
  return value.replace(TRAILING_STOP, "");
}

function spokenList(values?: string[]) {
  if (!Array.isArray(values)) return [];
  return values
    .map(item => spoken(typeof item === "string" ? item : ""))
    .filter(Boolean);
}

function spokenItems(values: string[], limit = 3) {
  const head = values.slice(0, limit).map(withoutStop).join("；");
  return values.length > limit ? `${head} 等 ${values.length} 项` : head;
}

/** Short Mandarin script for reading a question aloud: the prompt first, then
 * the saved focus point when it adds information (a bare "追问" marker does not). */
export function buildQuestionSpeechText(question: string, focus?: string | null) {
  const body = spoken(typeof question === "string" ? question : "");
  if (!body) return "";
  const parts = [`面试问题：${withoutStop(body)}。`];
  const point = spoken(typeof focus === "string" ? focus : "");
  if (point && point !== "追问" && point !== body) parts.push(`关注点：${withoutStop(point)}。`);
  return parts.join("");
}

/** Short Mandarin script for reading one round of feedback: counts first so the
 * listener knows the shape, then the actionable items and the suggestion. */
export function buildFeedbackSpeechText(feedback: {
  covered?: string[]; missing?: string[]; inconsistent?: string[]; reviewSuggestion?: string;
} = {}) {
  const covered = spokenList(feedback.covered);
  const missing = spokenList(feedback.missing);
  const inconsistent = spokenList(feedback.inconsistent);
  const suggestion = spoken(typeof feedback.reviewSuggestion === "string" ? feedback.reviewSuggestion : "");
  if (!covered.length && !missing.length && !inconsistent.length && !suggestion) return "";
  const parts = [`本轮回答诊断：已讲清 ${covered.length} 点，待补充 ${missing.length} 点，需修正 ${inconsistent.length} 点。`];
  if (missing.length) parts.push(`待补充：${spokenItems(missing)}。`);
  if (inconsistent.length) parts.push(`需修正：${spokenItems(inconsistent)}。`);
  if (suggestion) parts.push(`改进建议：${withoutStop(suggestion)}。`);
  return parts.join("");
}

const SPEECH_ERRORS: Record<string, string> = {
  "not-allowed": "浏览器没有获得麦克风权限，请在地址栏允许麦克风后重试。",
  "service-not-allowed": "系统或浏览器拒绝了语音识别服务，请检查麦克风权限后重试。",
  "no-speech": "没有听到声音，请靠近麦克风再说一次。",
  "audio-capture": "没有找到可用的麦克风，请检查设备连接后重试。",
  network: "语音识别需要联网，请检查网络连接后重试。",
  aborted: "语音输入已停止。",
  "language-not-supported": "当前浏览器不支持中文语音识别，请手动输入回答。",
  "bad-grammar": "语音识别没有理解这句话，请再说一次。",
};

export function speechErrorMessage(code: string) {
  const key = typeof code === "string" ? code.trim().toLowerCase() : "";
  return SPEECH_ERRORS[key] ?? "语音输入暂时不可用，请稍后重试或直接输入文字。";
}
