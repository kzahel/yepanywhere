/** The spellings a secret takes in diagnostics: as is, in JSON, and in a URL. */
export function secretForms(value: string): string[] {
  const forms = [value, JSON.stringify(value).slice(1, -1)];
  try {
    forms.push(encodeURIComponent(value));
  } catch {
    // An unpaired surrogate still has literal and JSON representations.
  }
  return forms;
}

/** Replaces every occurrence of the secrets in a text; a no-op without any. */
export function secretRedactor(
  secrets: readonly string[],
): (text: string) => string {
  // Longest first, so one spelling cannot leave the rest of another behind.
  const forms = [...new Set(secrets.filter(Boolean).flatMap(secretForms))].sort(
    (left, right) => right.length - left.length,
  );
  return (text) =>
    forms.reduce((result, form) => result.replaceAll(form, "[REDACTED]"), text);
}

/** Where Codex puts error prose, including an endpoint's response body. */
const ERROR_TEXT_FIELDS = new Set([
  "message",
  "additionalDetails",
  "detailedExplanation",
  "steer",
]);

/**
 * Redacts error prose anywhere in a parsed app-server message, in place.
 *
 * Only prose fields by default: identifiers and enumerated values steer the
 * session, and a short key could occur in one by chance.
 */
export function redactErrorText(
  value: unknown,
  redact: (text: string) => string,
  isProse: (field: string) => boolean = (field) => ERROR_TEXT_FIELDS.has(field),
): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const [field, child] of Object.entries(record)) {
    if (typeof child !== "string") redactErrorText(child, redact, isProse);
    else if (isProse(field)) record[field] = redact(child);
  }
}
