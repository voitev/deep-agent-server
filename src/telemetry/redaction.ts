export const REDACTED_VALUE = "[REDACTED]";
export const REDACTED_DATA_URI = "[REDACTED_DATA_URI]";
export const REDACTED_BASE64 = "[REDACTED_BASE64]";

export interface RedactionResult {
  value: string;
  count: number;
}

const SENSITIVE_KEYS = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "xagentservicetoken",
  "xapikey",
  "apikey",
  "openrouterapikey",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "servicetoken",
  "token",
  "secret",
  "password",
  "clientsecret",
]);

export function normalizeSensitiveKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(normalizeSensitiveKey(key));
}

const DATA_URI_PATTERN =
  /data:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:;[a-z0-9=._+-]+)*;base64,[a-z0-9+/]+={0,2}/gi;
const LONG_BASE64_PATTERN = /[A-Za-z0-9+/]{200,}={0,2}/g;
const AUTHORIZATION_HEADER_PATTERN =
  /(\b(?:proxy-authorization|authorization)\b["']?\s*[:=]\s*["']?)(?:(?:bearer|basic)\s+)?[A-Za-z0-9._~+/=-]+/gi;
const SECRET_HEADER_PATTERN =
  /(\b(?:set-cookie|cookie|x-agent-service-token|x-api-key|api-key)\b["']?\s*[:=]\s*["']?)[^\r\n"']+/gi;
const QUERY_PARAMETER_PATTERN =
  /([?&](?:api[_-]?key|apikey|key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|service[_-]?token|password|authorization|cookie)=)([^&#\s"']+)/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9._-]{8,}\b/g;
const LSV2_KEY_PATTERN = /\blsv2_[A-Za-z0-9._-]{8,}\b/g;
const SENSITIVE_KEY_VALUE_PATTERN =
  /(["']?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|service[_-]?token|token|client[_-]?secret|secret|password|x-agent-service-token|x-api-key)["']?\s*[:=]\s*)(["']?)(?!\[REDACTED\])[^"',}\s]+/gi;

function looksLikeBase64Blob(token: string): boolean {
  const body = token.replace(/=+$/, "");
  if (body.length < 200) {
    return false;
  }
  const hasLower = /[a-z]/.test(body);
  const hasUpper = /[A-Z]/.test(body);
  const hasDigit = /[0-9]/.test(body);
  const classes = [hasLower, hasUpper, hasDigit].filter(Boolean).length;
  return classes >= 2 && new Set(body).size >= 8;
}

function headerReplacement(match: string): string {
  const separator = match.indexOf(":");
  const equals = match.indexOf("=");
  const index =
    separator >= 0 && (equals < 0 || separator < equals) ? separator : equals;
  if (index < 0) {
    return REDACTED_VALUE;
  }
  return `${match.slice(0, index + 1)} ${REDACTED_VALUE}`;
}

/**
 * Redacts known secret shapes, auth headers, cookies, query parameters and
 * data URIs/base64 blobs from one string. The returned count is the number of
 * replacements applied.
 */
export function redactSecrets(input: string): RedactionResult {
  if (!input) {
    return { value: input, count: 0 };
  }

  let value = input;
  let count = 0;

  const apply = (
    pattern: RegExp,
    replacer: (match: string, ...groups: string[]) => string,
  ) => {
    pattern.lastIndex = 0;
    value = value.replace(pattern, (match: string, ...args: unknown[]) => {
      count += 1;
      const groups = args.filter(
        (arg): arg is string => typeof arg === "string",
      );
      return replacer(match, ...groups);
    });
  };

  apply(DATA_URI_PATTERN, () => REDACTED_DATA_URI);
  let base64Count = 0;
  value = value.replace(LONG_BASE64_PATTERN, (match) => {
    if (!looksLikeBase64Blob(match)) {
      return match;
    }
    base64Count += 1;
    return REDACTED_BASE64;
  });
  count += base64Count;
  apply(AUTHORIZATION_HEADER_PATTERN, (match) => headerReplacement(match));
  apply(SECRET_HEADER_PATTERN, (match) => headerReplacement(match));
  apply(
    QUERY_PARAMETER_PATTERN,
    (_match, prefix) => `${prefix ?? ""}${REDACTED_VALUE}`,
  );
  apply(BEARER_PATTERN, () => `Bearer ${REDACTED_VALUE}`);
  apply(SK_KEY_PATTERN, () => REDACTED_VALUE);
  apply(LSV2_KEY_PATTERN, () => REDACTED_VALUE);
  apply(
    SENSITIVE_KEY_VALUE_PATTERN,
    (_match, prefix, quote) =>
      `${prefix ?? ""}${quote ?? ""}${REDACTED_VALUE}`,
  );

  return { value, count };
}

export interface RedactionAccumulator {
  count: number;
}

/**
 * Recursively redacts every string value and sensitive object key in a plain
 * JSON-like structure. Used as a final sweep before a segment record is
 * validated/serialized.
 */
export function redactValueDeep<T>(
  value: T,
  accumulator: RedactionAccumulator,
): T {
  if (typeof value === "string") {
    const result = redactSecrets(value);
    accumulator.count += result.count;
    return result.value as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactValueDeep(item, accumulator),
    ) as T;
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const alreadyRedacted =
        typeof item === "string" && item.startsWith("[RED");
      if (
        isSensitiveKey(key) &&
        item !== undefined &&
        item !== null &&
        !alreadyRedacted
      ) {
        accumulator.count += 1;
        output[key] = REDACTED_VALUE;
      } else {
        output[key] = redactValueDeep(item, accumulator);
      }
    }
    return output as T;
  }
  return value;
}
