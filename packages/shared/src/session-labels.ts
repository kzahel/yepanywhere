export const SESSION_LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const MAX_SESSION_LABELS = 16;

export const SESSION_INBOX_VISIBILITIES = [
  "default",
  "active-only",
  "attention-only",
] as const;
export type SessionInboxVisibility =
  (typeof SESSION_INBOX_VISIBILITIES)[number];

export function normalizeSessionLabel(raw: string): string | null {
  const label = raw.trim().toLowerCase();
  return SESSION_LABEL_PATTERN.test(label) ? label : null;
}

export function parseSessionLabels(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value))
    throw new Error("labels must be an array of strings");
  const labels = new Set<string>();
  for (const [index, raw] of value.entries()) {
    if (typeof raw !== "string")
      throw new Error(`labels[${index}] must be a string`);
    const label = normalizeSessionLabel(raw);
    if (label === null)
      throw new Error(
        `labels[${index}] must use 1–32 letters, digits, '.', '_' or '-', starting with a letter or digit`,
      );
    labels.add(label);
    if (labels.size > MAX_SESSION_LABELS)
      throw new Error(
        `labels must contain at most ${MAX_SESSION_LABELS} unique labels`,
      );
  }
  return [...labels];
}

export function parseSessionInboxVisibility(
  value: unknown,
): SessionInboxVisibility | undefined {
  if (value === undefined) return undefined;
  for (const visibility of SESSION_INBOX_VISIBILITIES) {
    if (value === visibility) return visibility;
  }
  throw new Error(
    `inboxVisibility must be one of ${SESSION_INBOX_VISIBILITIES.join(", ")}`,
  );
}
