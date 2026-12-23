import { markSubagent } from "../augments/message-utils.js";
import {
  getMessageId,
  getMessageIds,
  type Message,
} from "@yep-anywhere/shared/transcript/message";
import type { SessionCatalogRow } from "../sessions/catalog-types.js";
import type { Process } from "../supervisor/Process.js";
import type { ProcessEvent } from "../supervisor/types.js";
import type { EventBus } from "../watcher/EventBus.js";
import { normalizeStreamMessage } from "../subscriptions.js";
import { readConversationFile } from "./conversation-reader.js";
import { selectConversationWindow } from "../sessions/conversation-window.js";
import {
  MAX_PROJECTION_INPUT_BYTES,
  MAX_PROJECTION_RECORDS,
  type ConversationInput,
} from "./conversation-projection.js";
import type { OpenConversationSource } from "./conversation-subscriptions.js";
import {
  codexSavedIds,
  isCompactBoundary,
  type LiveRow,
  mergeLiveRows,
} from "./live-rows.js";
import type { CodexSavedCopies } from "../sessions/codex-saved-copies.js";
import { providerCatalogFamily } from "../sessions/provider-catalog-family.js";
import { mergePiLiveRows, replacedBySettledPiFile } from "./pi-live-handoff.js";

export interface ConversationSourceDependencies {
  resolve(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<
    (Readonly<SessionCatalogRow> & { nativeSessionId?: string }) | undefined
  >;
  getProcess(sessionId: string):
    | (Pick<
        Process,
        "state" | "subscribe" | "registerViewer" | "getMessageHistory"
      > & {
        provider?: Process["provider"];
        sessionId?: string;
        isRetainingProviderWork?: Process["isRetainingProviderWork"];
        getInputOrderedHistory?: Process["getInputOrderedHistory"];
        getInputPlacement?: Process["getInputPlacement"];
      })
    | undefined;
  eventBus?: EventBus;
  watch?(row: Readonly<SessionCatalogRow>, invalidate: () => void): () => void;
  readFile?: typeof readConversationFile;
  readWindow?(
    row: Readonly<SessionCatalogRow> & { nativeSessionId?: string },
    compactions: number,
    signal: AbortSignal,
  ): Promise<ConversationInput & { codexCopies?: CodexSavedCopies }>;
  /**
   * Whether the conversation's live owner recorded this row and then let
   * it leave its memory (an Antigravity owner's move or cap): the durable
   * read serves it, or will, under another ID.
   */
  retired?(
    row: Readonly<SessionCatalogRow> & { nativeSessionId?: string },
    message: { uuid?: unknown },
  ): boolean;
  resolveRolloutPath?: (
    row: Readonly<SessionCatalogRow>,
    id: string,
  ) => Promise<string | null>;
}

const savedWindow = ({ messages, sourceCoverage }: ConversationInput) => ({
  messages,
  prefixOmitted:
    sourceCoverage.earlierOutsideScope === "yes" ||
    sourceCoverage.earlierInScope === true,
});

/** One observed source per session, shared by the subscription owner. */
export function createConversationSource(
  deps: ConversationSourceDependencies,
): OpenConversationSource {
  const supports = (family?: string) =>
    family === "claude" ||
    family === "codex" ||
    ((family === "antigravity" || family === "pi") && !!deps.readWindow);
  return async (sessionId, invalidate, signal, compactions = 2) => {
    let row:
      | (Readonly<SessionCatalogRow> & { nativeSessionId?: string })
      | undefined;
    let baseline: ConversationInput | undefined;
    let codexCopies: CodexSavedCopies | undefined;
    let dirty = true;
    let durableRevision = 0;
    let process: ReturnType<ConversationSourceDependencies["getProcess"]>;
    let releaseProcess: (() => void) | undefined;
    let releaseWatch: (() => void) | undefined;
    let failed = false;
    // The durable revision at which memory last dropped a record. Only a read
    // that starts after it, with the turn settled, can cover that record.
    let failedAtRevision = 0;
    let liveBytes = 0;
    const liveLimits = new Set<"bytes" | "records">();
    let liveOmittedPrefix = false;
    // In conversation order, except that waiting inputs keep their place here
    // until the provider takes them.
    const live = new Map<string, LiveRow & { bytes: number; owner: number }>();
    // An Antigravity owner's rows use live IDs, and the log serves the same
    // steps under step IDs once they leave the owner's memory (plan 195 step
    // 6) or once the owner exits. The source drops a row the owner recorded
    // and then retired, and, at a read taken after the row's process went,
    // a row the read lacks: the view is what the reader shows. Each row
    // carries its process's token, never the process. An owner leaving
    // forces that read even in turn (its turns are the log's now); one
    // attaching joins its rows after the log the baseline already holds.
    let ownerChanged = false;
    let ownerToken = 0;
    const liveRows = () => {
      const entries = [...live];
      return new Map([
        ...entries.filter(([, row]) => !row.waiting),
        ...entries.filter(([, row]) => row.waiting),
      ]);
    };
    /** An input's place is after every row that arrived before it joined. */
    const place = (id: string, placedAt = Date.now()) => {
      const entry = live.get(id);
      if (!entry) return;
      live.delete(id);
      live.set(id, { ...entry, waiting: false, placedAt });
    };
    const remove = (id: string) => {
      liveBytes -= live.get(id)?.bytes ?? 0;
      live.delete(id);
    };
    const savedIds = () =>
      codexCopies ? codexSavedIds(codexCopies, liveRows()) : undefined;
    const drop = () => {
      failed = true;
      dirty = true;
      failedAtRevision = ++durableRevision;
      invalidate();
    };
    const add = (raw: Record<string, unknown>) => {
      if (signal.aborted) return;
      // Finalized provider records and YA's identity-preserving user echoes are
      // usable now. Raw token frames need a separate block assembler.
      if (raw.type === "stream_event" || raw._isStreaming === true) return;
      // A retired row is served from the log.
      if (
        process?.provider === "antigravity" &&
        row !== undefined &&
        deps.retired?.(row, raw)
      )
        return;
      if (!["assistant", "user", "error", "system"].includes(String(raw.type)))
        return;
      let message = markSubagent(
        normalizeStreamMessage({ ...raw }) as Message &
          Parameters<typeof markSubagent>[0],
      );
      const id = getMessageId(message);
      if (!id && message.type === "system") return;
      if (!id || failed) {
        drop();
        return;
      }
      let bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
      if (deps.readWindow && bytes > MAX_PROJECTION_INPUT_BYTES) {
        message = selectConversationWindow([message], {
          tailCompactions: compactions,
          maxBytes: MAX_PROJECTION_INPUT_BYTES,
          maxRecords: MAX_PROJECTION_RECORDS,
          signal,
        }).messages[0]!;
        bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
        liveLimits.add("bytes");
      }
      if (deps.readWindow) {
        while (
          live.size &&
          (liveBytes - (live.get(id)?.bytes ?? 0) + bytes >
            MAX_PROJECTION_INPUT_BYTES ||
            (!live.has(id) && live.size >= MAX_PROJECTION_RECORDS))
        ) {
          const oldest = live.keys().next().value!;
          liveLimits.add(
            liveBytes - (live.get(id)?.bytes ?? 0) + bytes >
              MAX_PROJECTION_INPUT_BYTES
              ? "bytes"
              : "records",
          );
          liveBytes -= live.get(oldest)!.bytes;
          live.delete(oldest);
          liveOmittedPrefix = true;
        }
      }
      const nextBytes = liveBytes - (live.get(id)?.bytes ?? 0) + bytes;
      if (
        nextBytes > MAX_PROJECTION_INPUT_BYTES ||
        (!live.has(id) && live.size >= MAX_PROJECTION_RECORDS)
      ) {
        drop();
        return;
      }
      liveBytes = nextBytes;
      live.set(id, {
        message: structuredClone(message),
        bytes,
        owner: ownerToken,
        ...process?.getInputPlacement?.(id),
      });
      invalidate();
    };
    const attachProcess = () => {
      const next = deps.getProcess(sessionId);
      if (next === process) return;
      if (process?.provider === "antigravity") ownerChanged = true;
      releaseProcess?.();
      releaseProcess = undefined;
      // Its last owner is gone, so nothing will report these taken.
      for (const [id, row] of [...live]) if (row.waiting) place(id);
      process = next;
      ownerToken++;
      dirty = true;
      durableRevision++;
      if (!next) return;
      const releaseViewer = next.registerViewer();
      const unsubscribe = next.subscribe((event: ProcessEvent) => {
        if (signal.aborted) return;
        if (event.type === "message")
          add(event.message as Record<string, unknown>);
        else if (event.type === "inputs-placed") {
          for (const id of event.ids)
            place(id, next.getInputPlacement?.(id)?.placedAt);
          invalidate();
        } else if (event.type === "inputs-cancelled") {
          for (const id of event.ids) remove(id);
          invalidate();
        } else if (
          event.type === "liveness-update" &&
          next.provider === "antigravity"
        )
          invalidate();
        else if (
          ["state-change", "complete", "terminated"].includes(event.type)
        ) {
          if (event.type === "terminated" && next.provider === "antigravity")
            ownerChanged = true;
          // `Process` stops tracking the oldest inputs past its bound.
          if (next.state.type === "idle")
            for (const [id, row] of [...live])
              if (row.waiting && !next.getInputPlacement?.(id)) place(id);
          dirty = true;
          durableRevision++;
          invalidate();
        }
      });
      releaseProcess = () => {
        try {
          unsubscribe();
        } finally {
          releaseViewer();
        }
      };
      for (const message of next.getInputOrderedHistory?.() ??
        next.getMessageHistory()) {
        // The replay's order wins over where an earlier owner's rows stood.
        const id = message.uuid ?? "";
        const held = live.get(id);
        if (held) {
          live.delete(id);
          live.set(id, held);
        }
        add(message as Record<string, unknown>);
      }
    };
    const changed = () => {
      dirty = true;
      durableRevision++;
      attachProcess();
      // Provider tokens do not initiate disk acquisition. During a managed turn,
      // finalized messages update memory; durable reconciliation waits for idle.
      if (process?.state.type !== "in-turn") invalidate();
    };
    const unsubscribe = deps.eventBus?.subscribe((event) => {
      if (signal.aborted) return;
      if (
        event.type === "file-change" &&
        event.path ===
          (row?.location.kind === "file" ? row.location.path : undefined)
      )
        changed();
      else if ("sessionId" in event && event.sessionId === sessionId) changed();
      else if (event.type === "session-catalog-updated" && !row) invalidate();
    });
    attachProcess();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      for (const release of [unsubscribe, releaseProcess, releaseWatch]) {
        try {
          release?.();
        } catch {
          // One observer failure must not pin the other observer lifetimes.
        }
      }
      signal.removeEventListener("abort", close);
      live.clear();
      baseline = undefined;
    };
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    return {
      async read(readSignal) {
        if (closed) throw new Error("Conversation source is closed");
        readSignal.throwIfAborted();
        signal.throwIfAborted();
        attachProcess();
        // A live record YA could not keep is recoverable, not terminal: once the
        // turn ends the provider file holds it, so force reconciliation and only
        // refuse when the durable read still leaves memory unusable.
        if (failed) {
          if (process?.state.type === "in-turn")
            throw new Error("Unreconciled live conversation");
          dirty = true;
        }
        if (!row) {
          row = await deps.resolve(sessionId, signal);
          readSignal.throwIfAborted();
          signal.throwIfAborted();
          if (!row) {
            if (
              !process ||
              process.sessionId !== sessionId ||
              !process.provider ||
              !supports(providerCatalogFamily(process.provider))
            )
              throw new Error("Conversation source not found");
          } else {
            if (row.sessionId !== sessionId || row.location.kind !== "file")
              throw new Error("Conversation source not found");
            releaseWatch = deps.watch?.(row, changed);
          }
        }
        if (
          row &&
          (row.location.kind !== "file" || !supports(row.catalogFamily))
        )
          throw new Error("Unsupported conversation source");
        if (
          row?.location.kind === "file" &&
          (!baseline ||
            ownerChanged ||
            (dirty && process?.state.type !== "in-turn"))
        ) {
          ownerChanged = false;
          const liveAtReadStart = new Map(live);
          const observedRevision = durableRevision;
          const settledAtReadStart =
            !process ||
            process.state.type === "idle" ||
            process.state.type === "terminated";
          const loaded: ConversationInput & {
            codexCopies?: CodexSavedCopies;
          } = deps.readWindow
            ? await deps.readWindow(row, compactions, readSignal)
            : await (deps.readFile ?? readConversationFile)({
                path: row.location.path,
                provider: row.catalogFamily as "claude" | "codex",
                sessionId: row.nativeSessionId ?? row.sessionId,
                signal: readSignal,
                resolveRolloutPath: deps.resolveRolloutPath
                  ? (id) => deps.resolveRolloutPath!(row!, id)
                  : undefined,
              });
          const { codexCopies: copies, ...result } = loaded;
          readSignal.throwIfAborted();
          signal.throwIfAborted();
          // An Antigravity owner that attached during the read wrote nothing
          // the read can hold beyond its boundary; its rows join from here.
          if (row.catalogFamily === "antigravity") attachProcess();
          baseline = { ...result, sessionId };
          codexCopies = copies;
          if (settledAtReadStart && observedRevision === durableRevision) {
            liveLimits.clear();
            liveOmittedPrefix = false;
          }
          dirty = observedRevision !== durableRevision;
          if (row.catalogFamily === "pi" && settledAtReadStart && !dirty) {
            for (const id of replacedBySettledPiFile(
              savedWindow(result),
              liveRows(),
            )) {
              if (live.get(id) === liveAtReadStart.get(id)) remove(id);
            }
          }
          if (row.catalogFamily === "antigravity") {
            // Committed against the split this read returned: a row the
            // owner moved out of memory, even one that arrived during the
            // read, is the read's log row now; a departed process's row the
            // read lacks is history the log holds.
            const read = new Set(result.messages.map(getMessageId));
            for (const [id, entry] of live)
              if (
                deps.retired?.(row, entry.message) ||
                (entry === liveAtReadStart.get(id) &&
                  !read.has(id) &&
                  entry.owner !== ownerToken)
              )
                remove(id);
          }
          if (process?.state.type !== "in-turn") {
            const saved = new Set(result.messages.flatMap(getMessageIds));
            const ids = savedIds();
            for (const [id, entry] of [...live])
              if (
                saved.has(ids?.get(id) ?? id) &&
                entry === liveAtReadStart.get(id) &&
                // Its place tells which of the remaining rows precede it.
                !isCompactBoundary(entry.message)
              )
                remove(id);
          }
          if (
            failed &&
            settledAtReadStart &&
            observedRevision >= failedAtRevision
          ) {
            // Dropped records left no byte accounting behind; re-derive it from
            // what memory still holds before deciding the source is usable.
            liveBytes = [...live.values()].reduce(
              (total, entry) => total + entry.bytes,
              0,
            );
            failed =
              liveBytes > MAX_PROJECTION_INPUT_BYTES ||
              live.size >= MAX_PROJECTION_RECORDS;
          }
        }
        if (failed) throw new Error("Unreconciled live conversation");
        // A durable record wins over its replay echo. Unpersisted records keep
        // conversation order and stable IDs; the bounded producer detects collisions.
        // The incumbent owner's bounded replay can precede catalog/file
        // materialization. It is useful partial evidence, never complete history.
        const durable = baseline ?? {
          sessionId,
          messages: [],
          activity: "unknown" as const,
          pendingRequests: [],
          sourceCoverage: {
            complete: false,
            earlierOutsideScope: "unknown" as const,
          },
        };
        const messages =
          row?.catalogFamily === "pi"
            ? mergePiLiveRows(savedWindow(durable), liveRows())
            : mergeLiveRows(savedWindow(durable), liveRows(), savedIds());
        const state = process?.state;
        const waiting = state?.type === "waiting-input";
        const background =
          state?.type === "idle" &&
          process?.provider === "antigravity" &&
          process.isRetainingProviderWork?.();
        const window = deps.readWindow
          ? selectConversationWindow(messages, {
              tailCompactions: compactions,
              maxBytes: MAX_PROJECTION_INPUT_BYTES,
              maxRecords: MAX_PROJECTION_RECORDS,
              signal: readSignal,
            })
          : undefined;
        return {
          ...durable,
          messages: window?.messages ?? messages,
          activity:
            state?.type === "in-turn" || background
              ? "working"
              : waiting
                ? "waiting"
                : state?.type === "idle"
                  ? "idle"
                  : "unknown",
          // Preserve the existence of an unsupported approval as an opaque row;
          // never copy provider arguments or imply this preview can answer it.
          pendingRequests: waiting
            ? [
                {
                  kind: "unknown",
                  originalKind: "approval",
                  raw: {
                    kind: "approval",
                    label: "Open the full session to respond",
                    canAnswer: false,
                  },
                },
              ]
            : [],
          sourceCoverage: {
            ...durable.sourceCoverage,
            ...(deps.readWindow
              ? {
                  earlierInScope:
                    durable.sourceCoverage.earlierInScope ||
                    window?.sourceCoverage.earlierInScope ||
                    liveOmittedPrefix,
                  limitedBy: [
                    ...new Set([
                      ...(durable.sourceCoverage.limitedBy ?? []),
                      ...(window?.sourceCoverage.limitedBy ?? []),
                      ...liveLimits,
                    ]),
                  ],
                  leadingUserMessageId:
                    window?.sourceCoverage.leadingUserMessageId ??
                    durable.sourceCoverage.leadingUserMessageId,
                }
              : {}),
            complete:
              durable.sourceCoverage.complete &&
              state?.type !== "in-turn" &&
              liveLimits.size === 0 &&
              (window?.sourceCoverage.complete ?? true),
          },
        };
      },
      close,
    };
  };
}
