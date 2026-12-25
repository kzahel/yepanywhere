import {
  EMPTY_DRAFT,
  draftHasContent,
  draftPayloadEqual,
  type DraftPayload,
  type DraftRead,
  type DraftSnapshot,
  type DraftWrite,
} from "@yep-anywhere/shared";
import { siblingForeground } from "./draftForegroundClaim";
import type { Address } from "./draftSyncAddress";
import { draftPayloadFromStorage as payload } from "./draftSyncPayload";

/** The part of an entry that survives a reload, under its sync metadata key. */
export interface Saved {
  raw: string | null;
  base: DraftSnapshot | null;
  pending?: DraftWrite;
  recovery?: string | null;
  discard?: { operation?: DraftWrite; revision?: string | null };
  discardId?: string;
  submitted?: {
    payload: DraftPayload;
    revision: string | null;
    operationId?: string;
  };
}
/** One draft held in memory by its source coordinator. */
export interface Entry {
  key: string;
  address: Address;
  saved: Saved;
  timer?: ReturnType<typeof setTimeout>;
  firstDirty: number;
  running: boolean;
  remote?: DraftRead;
  needsRecovery?: boolean;
  error?: string;
  /** A rejected request needs changed input, restored access, or explicit retry. */
  rejectedStatus?: number;
  /** When the current unbroken run of failed syncs began. */
  failingSince?: number;
  /** That run has outlasted the automatic retries a brief outage needs. */
  failurePersists?: boolean;
  submissionTask?: Promise<void>;
  waitForSync?: Promise<void>;
  confirmations?: number;
  /** When a sibling tab last wrote this draft's text. */
  siblingEditAt?: number;
}

/** A composer in a window without focus is not being typed in. */
function editing(key: string): boolean {
  if (!document.hasFocus()) return false;
  const el = document.activeElement;
  const editorKey = el
    ?.closest("[data-draft-key]")
    ?.getAttribute("data-draft-key");
  if (editorKey && editorKey !== key) return false;
  return (
    !!el &&
    (el.tagName === "TEXTAREA" ||
      el.tagName === "INPUT" ||
      (el as HTMLElement).isContentEditable)
  );
}

/**
 * Server text replaces this tab's text only where nobody can be typing over
 * it. A composer being edited keeps its text unless it is still empty and
 * untouched since the last save, which is a window picking up a draft begun
 * elsewhere. A background tab never writes server text into the storage a
 * focused sibling types into: that write lands in the sibling's composer and
 * drops whatever was typed after the text it was merged from.
 */
export function holdsRemote(
  e: Entry,
  local: DraftPayload,
  merged: DraftPayload,
): boolean {
  if (siblingForeground()) return true;
  // Attachment-only reconciliation leaves the typed text and selection alone.
  if (
    draftPayloadEqual(
      { ...local, attachments: [] },
      { ...merged, attachments: [] },
    )
  )
    return false;
  if (!editing(e.key)) return false;
  return (
    draftHasContent(local) ||
    !draftPayloadEqual(local, e.saved.base?.payload ?? EMPTY_DRAFT)
  );
}

/** A one-sided update held for focus is ordinary handoff, not a conflict. */
export function conflicting(e: Entry): boolean {
  if (!e.remote) return false;
  const base = e.saved.base?.payload ?? EMPTY_DRAFT;
  const local = payload(e.address, e.saved.raw);
  const remote = e.remote.snapshot.payload;
  return Object.keys(local.fields).some((key) => {
    const l = local.fields[key] ?? "";
    const r = remote.fields[key] ?? "";
    const b = base.fields[key] ?? "";
    return (
      !key.endsWith("/meta") && !!l && !!r && l !== r && l !== b && r !== b
    );
  });
}

/** Server sequences only grow, so an acknowledged base never moves back. */
export function newerBase(
  candidate: DraftSnapshot | null | undefined,
  current: DraftSnapshot | null,
): candidate is DraftSnapshot {
  return !!candidate && candidate.sequence > (current?.sequence ?? -1);
}
