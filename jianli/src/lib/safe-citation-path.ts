const PATH_CHARS_RE = /^[\u3400-\u4dbf\u4e00-\u9fffA-Za-z0-9_.()（）\- /\\]+$/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const HEX_DIGEST_RE = /[0-9a-f]{16,}/i;
const URL_LIKE_RE = /^(?:www\.|(?:\d{1,3}\.){3}\d{1,3}(?:\/|$)|(?:[a-z0-9-]+\.)+(?:com|cn|net|org|io|dev|app|co|me|info|xyz|top|gov|edu|ai)(?:\/|$))/i;
const SENSITIVE_NAME_RE = /^(?:\.env(?:\.|$)|\.envrc$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|\.(?:npmrc|netrc|pypirc|git-credentials|htpasswd)$|(?:credentials|secrets?)(?:\.|$)|service-account.*\.json$)/i;
const SENSITIVE_EXT_RE = /\.(?:env|pem|key|p12|pfx|p8|jks|keystore|ppk|kdbx|crt|cer|der|tfstate)$/i;

export function safeCitationPath(input: unknown): string | null {
  if (typeof input !== "string") return null;
  if (input.length < 1 || input.length > 180 || input !== input.trim()) return null;
  if (!PATH_CHARS_RE.test(input)) return null;

  const path = input.replace(/\\/g, "/");
  const parts = path.split("/");
  if (path.startsWith("/") || parts.some((part) => !part || part.trim() !== part || part.endsWith("."))) return null;
  if (UUID_RE.test(path) || HEX_DIGEST_RE.test(path) || URL_LIKE_RE.test(path)) return null;

  if (parts.some(part => SENSITIVE_NAME_RE.test(part) || SENSITIVE_EXT_RE.test(part))) return null;
  return path;
}
