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

type SourceRow = Readonly<SessionCatalogRow> & { nativeSessionId?: string };
type LoadedConversation = ConversationInput & {
  codexCopies?: CodexSavedCopies;
};
type HeldRow = LiveRow & { bytes: number; owner: number };

export interface ConversationSourceDependencies {
  resolve(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SourceRow | undefined>;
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
    row: SourceRow,
    compactions: number,
    signal: AbortSignal,
  ): Promise<LoadedConversation>;
  /**
   * Whether the conversation's live owner recorded this row and then let
   * it leave its memory (an Antigravity owner's move or cap): the durable
   * read serves it, or will, under another ID.
   */
  retired?(row: SourceRow, message: { uuid?: unknown }): boolean;
  resolveRolloutPath?: (
    row: Readonly<SessionCatalogRow>,
    id: string,
  ) => Promise<string | null>;
}

type ObservedProcess = NonNullable<
  ReturnType<ConversationSourceDependencies["getProcess"]>
>;

const savedWindow = ({ messages, sourceCoverage }: ConversationInput) => ({
  messages,
  prefixOmitted:
    sourceCoverage.earlierOutsideScope === "yes" ||
    sourceCoverage.earlierInScope === true,
});

type ProcessState = Pick<Process, "state">["state"];

function conversationActivity(
  state: ProcessState | undefined,
  background: boolean | undefined,
): ConversationInput["activity"] {
  if (state?.type === "in-turn" || background) return "working";
  if (state?.type === "waiting-input") return "waiting";
  return state?.type === "idle" ? "idle" : "unknown";
}

/**
 * Preserve the existence of an unsupported approval as an opaque row; never
 * copy provider arguments or imply this preview can answer it.
 */
function opaquePendingRequests(
  state: ProcessState | undefined,
): ConversationInput["pendingRequests"] {
  if (state?.type !== "waiting-input") return [];
  return [
    {
      kind: "unknown",
      originalKind: "approval",
      raw: {
        kind: "approval",
        label: "Open the full session to respond",
        canAnswer: false,
      },
    },
  ];
}

/** Coverage of a windowed view over saved history and what memory let go. */
function windowCoverage(
  durable: ConversationInput["sourceCoverage"],
  window: ConversationInput["sourceCoverage"],
  live: { omittedPrefix: boolean; limits: ReadonlySet<"bytes" | "records"> },
) {
  return {
    earlierInScope:
      durable.earlierInScope || window.earlierInScope || live.omittedPrefix,
    limitedBy: [
      ...new Set([
        ...(durable.limitedBy ?? []),
        ...(window.limitedBy ?? []),
        ...live.limits,
      ]),
    ],
    leadingUserMessageId:
      window.leadingUserMessageId ?? durable.leadingUserMessageId,
  };
}

/** One observed source per session, shared by the subscription owner. */
export function createConversationSource(
  deps: ConversationSourceDependencies,
): OpenConversationSource {
  const supports = (family?: string) =>
    family === "claude" ||
    family === "codex" ||
    ((family === "antigravity" || family === "pi" || family === "grok") &&
      !!deps.readWindow);
  return async (sessionId, invalidate, signal, compactions = 2) => {
    let row: SourceRow | undefined;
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
    const live = new Map<string, HeldRow>();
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
    /** `Process` stops tracking the oldest inputs past its bound. */
    const placeUntrackedInputs = (owner: ObservedProcess) => {
      for (const [id, row] of [...live])
        if (row.waiting && !owner.getInputPlacement?.(id)) place(id);
    };
    const observeProcess = (owner: ObservedProcess, event: ProcessEvent) => {
      if (signal.aborted) return;
      switch (event.type) {
        case "message":
          add(event.message as Record<string, unknown>);
          return;
        case "inputs-placed":
          for (const id of event.ids)
            place(id, owner.getInputPlacement?.(id)?.placedAt);
          invalidate();
          return;
        case "inputs-cancelled":
          for (const id of event.ids) remove(id);
          invalidate();
          return;
        case "liveness-update":
          if (owner.provider === "antigravity") invalidate();
          return;
        case "state-change":
        case "complete":
        case "terminated":
          if (event.type === "terminated" && owner.provider === "antigravity")
            ownerChanged = true;
          if (owner.state.type === "idle") placeUntrackedInputs(owner);
          dirty = true;
          durableRevision++;
          invalidate();
      }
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
      const unsubscribe = next.subscribe((event: ProcessEvent) =>
        observeProcess(next, event),
      );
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
    /** Watches a resolved row; without one, a live owner must vouch for it. */
    const admitRow = () => {
      if (row) {
        if (row.sessionId !== sessionId || row.location.kind !== "file")
          throw new Error("Conversation source not found");
        releaseWatch = deps.watch?.(row, changed);
      } else if (
        !process ||
        process.sessionId !== sessionId ||
        !process.provider ||
        !supports(providerCatalogFamily(process.provider))
      )
        throw new Error("Conversation source not found");
    };
    const beginDurableRead = () => {
      ownerChanged = false;
      return {
        live: new Map(live),
        revision: durableRevision,
        settled:
          !process ||
          process.state.type === "idle" ||
          process.state.type === "terminated",
      };
    };
    type DurableReadStart = ReturnType<typeof beginDurableRead>;
    const loadDurable = (
      from: SourceRow,
      path: string,
      readSignal: AbortSignal,
    ): Promise<LoadedConversation> =>
      deps.readWindow
        ? deps.readWindow(from, compactions, readSignal)
        : (deps.readFile ?? readConversationFile)({
            path,
            provider: from.catalogFamily as "claude" | "codex",
            sessionId: from.nativeSessionId ?? from.sessionId,
            signal: readSignal,
            resolveRolloutPath: deps.resolveRolloutPath
              ? (id) => deps.resolveRolloutPath!(from, id)
              : undefined,
          });
    const releaseSettledPiRows = (
      result: ConversationInput,
      start: DurableReadStart,
    ) => {
      for (const id of replacedBySettledPiFile(
        savedWindow(result),
        liveRows(),
      )) {
        if (live.get(id) === start.live.get(id)) remove(id);
      }
    };
    /**
     * Committed against the split this read returned: a row the owner moved
     * out of memory, even one that arrived during the read, is the read's log
     * row now; a departed process's row the read lacks is history the log
     * holds.
     */
    const releaseAntigravityRows = (
      from: SourceRow,
      result: ConversationInput,
      start: DurableReadStart,
    ) => {
      const read = new Set(result.messages.map(getMessageId));
      for (const [id, entry] of live)
        if (
          deps.retired?.(from, entry.message) ||
          (entry === start.live.get(id) &&
            !read.has(id) &&
            entry.owner !== ownerToken)
        )
          remove(id);
    };
    const releaseSavedRows = (
      result: ConversationInput,
      start: DurableReadStart,
    ) => {
      const saved = new Set(result.messages.flatMap(getMessageIds));
      const ids = savedIds();
      for (const [id, entry] of [...live])
        if (
          saved.has(ids?.get(id) ?? id) &&
          entry === start.live.get(id) &&
          // Its place tells which of the remaining rows precede it.
          !isCompactBoundary(entry.message)
        )
          remove(id);
    };
    /**
     * Dropped records left no byte accounting behind; re-derive it from what
     * memory still holds before deciding the source is usable.
     */
    const recountLive = () => {
      liveBytes = [...live.values()].reduce(
        (total, entry) => total + entry.bytes,
        0,
      );
      failed =
        liveBytes > MAX_PROJECTION_INPUT_BYTES ||
        live.size >= MAX_PROJECTION_RECORDS;
    };
    /**
     * Takes a durable read as the baseline and releases the live rows it
     * covers. Synchronous, so no provider event lands between the two.
     */
    const commitDurable = (
      from: SourceRow,
      loaded: LoadedConversation,
      start: DurableReadStart,
    ) => {
      const { codexCopies: copies, ...result } = loaded;
      // An Antigravity owner that attached during the read wrote nothing
      // the read can hold beyond its boundary; its rows join from here.
      if (from.catalogFamily === "antigravity") attachProcess();
      baseline = { ...result, sessionId };
      codexCopies = copies;
      dirty = start.revision !== durableRevision;
      if (start.settled && !dirty) {
        liveLimits.clear();
        liveOmittedPrefix = false;
        if (from.catalogFamily === "pi" || from.catalogFamily === "grok")
          releaseSettledPiRows(result, start);
      }
      if (from.catalogFamily === "antigravity")
        releaseAntigravityRows(from, result, start);
      if (process?.state.type !== "in-turn") releaseSavedRows(result, start);
      if (failed && start.settled && start.revision >= failedAtRevision)
        recountLive();
    };
    const compose = (readSignal: AbortSignal): ConversationInput => {
      // A durable record wins over its replay echo. Unpersisted records keep
      // conversation order and stable IDs; the bounded producer detects collisions.
      // The incumbent owner's bounded replay can precede catalog/file
      // materialization. It is useful partial evidence, never complete history.
      const durable: ConversationInput = baseline ?? {
        sessionId,
        messages: [],
        activity: "unknown",
        pendingRequests: [],
        sourceCoverage: { complete: false, earlierOutsideScope: "unknown" },
      };
      const messages =
        row?.catalogFamily === "pi" || row?.catalogFamily === "grok"
          ? mergePiLiveRows(savedWindow(durable), liveRows())
          : mergeLiveRows(savedWindow(durable), liveRows(), savedIds());
      const state = process?.state;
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
        activity: conversationActivity(state, background),
        pendingRequests: opaquePendingRequests(state),
        sourceCoverage: {
          ...durable.sourceCoverage,
          ...(window
            ? windowCoverage(durable.sourceCoverage, window.sourceCoverage, {
                omittedPrefix: liveOmittedPrefix,
                limits: liveLimits,
              })
            : {}),
          complete:
            durable.sourceCoverage.complete &&
            state?.type !== "in-turn" &&
            liveLimits.size === 0 &&
            (window?.sourceCoverage.complete ?? true),
        },
      };
    };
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
          admitRow();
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
          const start = beginDurableRead();
          const loaded = await loadDurable(row, row.location.path, readSignal);
          readSignal.throwIfAborted();
          signal.throwIfAborted();
          commitDurable(row, loaded, start);
        }
        if (failed) throw new Error("Unreconciled live conversation");
        return compose(readSignal);
      },
      // An owner that came or went during the read changed which IDs its
      // rows have, so that read can name one step twice.
      readStillHolds: () => !ownerChanged,
      close,
    };
  };
}
