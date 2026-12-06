const SECRET_KEYS = /^(?:api[-_]?key|(?:remote[-_]?)?api[-_]?token|access[-_]?token|refresh[-_]?token|token|authorization|credential[s]?|password|secret)$/i;
const OPAQUE_KEYS = /^(?:image|after_image|blob)$/;
const BEARER = /\b(?:Bearer\s+[a-z0-9_.~+/=-]{8,}|(?:sk|sk-ant|ghp|xox[baprs])[-_][A-Za-z0-9_-]{12,})\b/gi;
const ASSIGNMENT = /(\b(?:api[_ -]?(?:key|token)|access[_ -]?token|password|secret)\s*["']?\s*[=:]\s*["']?)[^\s"',;}]+/gi;

/** Remove credentials that a provider or control result may echo into text. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !SECRET_KEYS.test(key))
        .map(([key, item]) => [key, OPAQUE_KEYS.test(key) && typeof item === "string" ? item : redact(item)]),
    );
  }
  if (typeof value !== "string") return value;
  return value.replace(BEARER, "[已脱敏]").replace(ASSIGNMENT, "$1[已脱敏]");
}
