import {
  EMPTY_DRAFT,
  draftPayloadEqual,
  mergeDrafts,
  type DraftPayload,
  type DraftRead,
  type DraftWrite,
  type DraftWriteResult,
  type StagedAttachmentRef,
} from "@yep-anywhere/shared";
import { draftPhysicalStorageKey as physical } from "./draftAccountStorage";
import type { Entry } from "./draftSyncEntry";
import {
  draftPayloadFromStorage as payload,
  draftPayloadToStorage as encode,
} from "./draftSyncPayload";
import { announceDraftSyncStatus as status } from "./draftSyncStatus";
import { generateUUID } from "./uuid";

export interface CapturedDraftSubmission {
  key: string;
  physicalKey: string;
  raw: string | null;
}

/**
 * What happens to a draft from Send until its submission is confirmed,
 * cancelled or resumed.
 *
 * The only state is each entry's captured submission. The abstract members
 * belong to the source coordinator, which owns the entries, their browser
 * storage, save scheduling and the server connection.
 */
export abstract class DraftSubmissionSync {
  abstract readonly entries: Map<string, Entry>;
  protected abstract stopped: boolean;
  protected abstract started: boolean;
  protected abstract identified: boolean;

  abstract register(key: string): Entry | null;
  abstract release(key: string): void;
  protected abstract persist(e: Entry): void;
  protected abstract schedule(e: Entry, delay: number): void;
  protected abstract post<T>(path: string, body: unknown): Promise<T>;
  protected abstract apply(e: Entry, p: DraftPayload): void;
  protected abstract storage: (
    event: Pick<StorageEvent, "key" | "newValue">,
  ) => void;

  protected ackSubmitted(e: Entry, result: DraftWriteResult): void {
    const submitted = e.saved.submitted;
    if (
      submitted?.operationId === result.operationId &&
      draftPayloadEqual(result.snapshot.payload, submitted.payload)
    )
      submitted.revision = result.snapshot.revision;
  }
  protected beginSubmit(e: Entry): void {
    if (e.saved.submitted) return;
    const captured = payload(e.address, e.saved.raw);
    e.saved.submitted = {
      payload: captured,
      revision: draftPayloadEqual(
        e.saved.base?.payload ?? EMPTY_DRAFT,
        captured,
      )
        ? (e.saved.base?.revision ?? null)
        : null,
      operationId: e.saved.pending?.operationId,
    };
    this.persist(e);
    const ongoing = e.waitForSync;
    e.submissionTask = (async () => {
      await ongoing;
      if (!this.stopped) await this.flushSubmitted(e);
    })().finally(() => {
      e.submissionTask = undefined;
      if (!e.saved.submitted) this.schedule(e, 0);
    });
  }
  private async flushSubmitted(e: Entry): Promise<void> {
    const saved = e.saved;
    const submitted = e.saved.submitted;
    if (!submitted || (this.started && !this.identified)) return;
    try {
      if (e.saved.pending) {
        const pending = e.saved.pending;
        const result = await this.post<DraftWriteResult>("write", pending);
        if (this.stopped || e.saved !== saved) return;
        if (result.outcome !== "accepted") return;
        e.saved.base = result.snapshot;
        e.saved.pending = undefined;
        if (draftPayloadEqual(result.snapshot.payload, submitted.payload))
          submitted.revision = result.snapshot.revision;
      }
      const read = await this.post<DraftRead>("read", { slot: e.address.slot });
      if (
        this.stopped ||
        e.saved.submitted !== submitted ||
        read.snapshot.revision !== (e.saved.base?.revision ?? null)
      )
        return;
      if (draftPayloadEqual(read.snapshot.payload, submitted.payload)) {
        submitted.revision = read.snapshot.revision;
        this.persist(e);
        return;
      }
      const operation: DraftWrite = {
        slot: e.address.slot,
        baseRevision: read.snapshot.revision,
        ticket: read.ticket,
        operationId: generateUUID(),
        payload: submitted.payload,
      };
      e.saved.pending = operation;
      submitted.operationId = operation.operationId;
      this.persist(e);
      const result = await this.post<DraftWriteResult>("write", operation);
      if (this.stopped || e.saved !== saved) return;
      if (result.outcome === "accepted") {
        submitted.revision = result.snapshot.revision;
        e.saved.base = result.snapshot;
        e.saved.pending = undefined;
        this.persist(e);
      }
    } catch {
      /* The existing send can still succeed. Preserve its recovery copy. */
    }
  }
  /** Extend the captured submission before Send, respecting deliberate removals. */
  async collectSubmissionAttachments(
    key: string,
  ): Promise<StagedAttachmentRef[]> {
    const e = this.register(key);
    if (!e) return [];
    if (!e.saved.submitted) this.beginSubmit(e);
    await e.submissionTask;
    const saved = e.saved;
    const submitted = saved.submitted;
    if (!submitted || this.stopped)
      throw new Error("Draft submission is no longer active");
    if ((this.started && !this.identified) || saved.pending)
      throw new Error("Draft save is unresolved; retry Send");
    const read = await this.post<DraftRead>("read", { slot: e.address.slot });
    if (this.stopped || e.saved !== saved || saved.submitted !== submitted)
      throw new Error("Draft changed while preparing attachments; retry Send");
    const merged = mergeDrafts(
      saved.base?.payload ?? EMPTY_DRAFT,
      submitted.payload,
      read.snapshot.payload,
    );
    // A fresh read is necessary even when the first capture hasn't reached
    // this browser. Do not adopt another device's text as part of this Send.
    if (!merged.attachments.some((ref) => ref.rendezPath !== undefined))
      return [];
    // Manual Send owns this snapshot now. Cancel its deadlines in the same
    // revision that confirmation will later clear, before materialization.
    merged.attachments = merged.attachments.map((ref) =>
      ref.rendezPath !== undefined ? { ...ref, rendezAutoSendAt: null } : ref,
    );
    if (
      !draftPayloadEqual(
        { ...merged, attachments: [] },
        { ...submitted.payload, attachments: [] },
      )
    )
      throw new Error(
        "Draft text changed on another device; review it before sending",
      );
    const operation: DraftWrite = {
      slot: e.address.slot,
      baseRevision: read.snapshot.revision,
      ticket: read.ticket,
      operationId: generateUUID(),
      payload: merged,
    };
    const result = await this.post<DraftWriteResult>("write", operation);
    if (
      this.stopped ||
      e.saved !== saved ||
      saved.submitted !== submitted ||
      result.outcome !== "accepted"
    )
      throw new Error("Draft changed while preparing attachments; retry Send");
    submitted.payload = result.snapshot.payload;
    submitted.revision = result.snapshot.revision;
    saved.base = result.snapshot;
    this.persist(e);
    return result.snapshot.payload.attachments;
  }
  confirmCapturedSubmission(captured: CapturedDraftSubmission): boolean {
    const entry = this.entries.get(captured.key);
    if (
      this.stopped ||
      !entry ||
      physical(entry.key, entry.address) !== captured.physicalKey
    )
      return false;
    const current = localStorage.getItem(captured.physicalKey);
    // Complete only the original server-side submission; never manufacture one
    // from a newer draft merely because an HTTP receipt arrived.
    if (
      entry.saved.submitted &&
      draftPayloadEqual(
        entry.saved.submitted.payload,
        payload(entry.address, captured.raw),
      )
    )
      void this.confirm(entry.key);
    if (current !== captured.raw) {
      this.storage({ key: captured.physicalKey, newValue: current });
      return false;
    }
    if (entry.saved.raw !== captured.raw) return false;
    // No await between the physical-slot check and the coordinator-owned clear.
    // A delayed sibling storage event cannot authorize deleting its newer value.
    const latest = localStorage.getItem(captured.physicalKey);
    if (latest !== captured.raw) {
      this.storage({ key: captured.physicalKey, newValue: latest });
      return false;
    }
    this.apply(entry, EMPTY_DRAFT);
    return true;
  }

  async confirm(key: string): Promise<void> {
    const e = this.register(key);
    if (!e) return;
    e.confirmations = (e.confirmations ?? 0) + 1;
    const submitted = e.saved.submitted;
    const captured = submitted?.payload ?? payload(e.address, e.saved.raw);
    if (!submitted) this.beginSubmit(e);
    const saved = e.saved;
    // Resolve an in-flight save first; never clear a revision with different content.
    try {
      await e.submissionTask;
      if (this.stopped || e.saved !== saved) return;
      if (e.saved.pending) {
        const result = await this.post<DraftWriteResult>(
          "write",
          e.saved.pending,
        );
        if (this.stopped || e.saved !== saved) return;
        if (result.outcome === "accepted") {
          e.saved.base = result.snapshot;
          if (
            e.saved.submitted?.operationId === result.operationId &&
            draftPayloadEqual(result.snapshot.payload, captured)
          )
            e.saved.submitted.revision = result.snapshot.revision;
          e.saved.pending = undefined;
        }
      }
      const read = await this.post<DraftRead>("read", { slot: e.address.slot });
      if (this.stopped || e.saved !== saved) return;
      if (
        !draftPayloadEqual(read.snapshot.payload, captured) ||
        read.snapshot.revision !== e.saved.submitted?.revision
      )
        return;
      const result = await this.post<DraftWriteResult>("clear", {
        slot: e.address.slot,
        baseRevision: read.snapshot.revision,
        ticket: read.ticket,
        operationId: generateUUID(),
      });
      if (this.stopped || e.saved !== saved) return;
      if (result.outcome === "accepted") e.saved.base = result.snapshot;
    } catch {
      if (e.saved === saved && e.error !== "local") e.error = "sync";
      status();
    } finally {
      e.confirmations = (e.confirmations ?? 1) - 1;
      if (e.saved === saved) e.saved.submitted = undefined;
      this.persist(e);
      this.schedule(e, 0);
      if (this.started) this.release(key);
    }
  }
  cancelCapturedSubmission(captured: CapturedDraftSubmission): void {
    const e = this.entries.get(captured.key);
    const submitted = e?.saved.submitted;
    if (
      this.stopped ||
      !e ||
      !submitted ||
      physical(e.key, e.address) !== captured.physicalKey ||
      !draftPayloadEqual(submitted.payload, payload(e.address, captured.raw))
    )
      return;
    // Physical storage may already hold a sibling edit whose event is queued.
    // Adoption never writes its body, unlike restoring/merging resume().
    let latest = e.saved.raw;
    if (e.error !== "local") {
      try {
        latest = localStorage.getItem(captured.physicalKey);
      } catch {
        e.error = "local";
      }
    }
    if (latest !== e.saved.raw)
      this.storage({ key: captured.physicalKey, newValue: latest });
    const recovery = draftPayloadEqual(
      payload(e.address, latest),
      submitted.payload,
    )
      ? e.saved.recovery
      : encode(e.address, submitted.payload, null);
    // Invalidate in-flight submission work; retain its immutable retry receipt.
    e.saved = { ...e.saved, raw: latest, recovery, submitted: undefined };
    e.needsRecovery = false;
    this.persist(e);
    this.schedule(e, 0);
    status();
  }

  resume(key: string): void {
    const e = this.entries.get(key);
    if (e) {
      if (e.saved.submitted) {
        const local = payload(e.address, e.saved.raw);
        this.apply(
          e,
          mergeDrafts(EMPTY_DRAFT, local, e.saved.submitted.payload),
        );
      }
      e.saved.submitted = undefined;
      e.needsRecovery = false;
      this.persist(e);
      this.schedule(e, 0);
    }
  }
}
