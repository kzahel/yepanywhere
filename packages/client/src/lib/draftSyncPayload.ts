import {
  EMPTY_DRAFT,
  draftHasContent,
  type DraftPayload,
} from "@yep-anywhere/shared";
import { readDraftEnvelopeValue } from "./draftEnvelope";
import type { Address } from "./draftSyncAddress";

/** Decode the stored value of any draft surface into its synced payload. */
export function draftPayloadFromStorage(
  address: Address,
  raw: string | null,
): DraftPayload {
  try {
    if (address.format === "envelope") {
      const envelope = readDraftEnvelopeValue(raw).envelope;
      return {
        fields: envelope?.text ? { text: envelope.text } : {},
        attachments: envelope?.attachments?.refs ?? [],
      };
    }
    if (address.format === "string")
      return { fields: raw ? { text: raw } : {}, attachments: [] };
    const parsed = JSON.parse(raw ?? "null");
    if (address.format === "async")
      return {
        fields: parsed?.draft ? { text: parsed.draft } : {},
        attachments: [],
      };
    if (address.format === "questions")
      return { fields: parsed ?? {}, attachments: [] };
    const fields: Record<string, string> = {};
    for (const comment of parsed ?? []) {
      const { text, ...meta } = comment;
      fields[`${comment.id}/text`] = text;
      fields[`${comment.id}/meta`] = JSON.stringify(meta);
    }
    return { fields, attachments: [] };
  } catch {
    return EMPTY_DRAFT;
  }
}
/** Encode a synced payload; `old` supplies fields that never leave this browser. */
export function draftPayloadToStorage(
  address: Address,
  value: DraftPayload,
  old: string | null,
): string | null {
  if (address.format === "envelope")
    return draftHasContent(value)
      ? JSON.stringify({
          version: 1,
          text: value.fields.text ?? "",
          ...(value.attachments.length
            ? {
                attachments: {
                  batchId: value.attachments[0]!.batchId,
                  refs: value.attachments,
                  updatedAt: new Date().toISOString(),
                },
              }
            : {}),
        })
      : null;
  if (address.format === "string") return value.fields.text || null;
  if (address.format === "questions")
    return Object.keys(value.fields).length
      ? JSON.stringify(value.fields)
      : null;
  if (address.format === "async") {
    let record: Record<string, unknown> = {
      draft: "",
      dismissed: false,
      seen: false,
      answer: null,
      edits: 0,
    };
    try {
      record = { ...record, ...JSON.parse(old ?? "{}") };
    } catch {}
    return JSON.stringify({ ...record, draft: value.fields.text ?? "" });
  }
  const comments = [];
  for (const [key, text] of Object.entries(value.fields))
    if (key.endsWith("/text") && text) {
      try {
        comments.push({
          ...JSON.parse(value.fields[`${key.slice(0, -5)}/meta`] ?? "{}"),
          text,
        });
      } catch {}
    }
  return comments.length ? JSON.stringify(comments) : null;
}
