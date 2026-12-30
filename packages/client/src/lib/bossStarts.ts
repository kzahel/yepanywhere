import type { UserMessageMetadata } from "@yep-anywhere/shared";
import type { NavigateFunction } from "react-router-dom";
import type { SessionOptions } from "../api/sessionApiTypes";
import type { useToastContext } from "../contexts/ToastContext";
import type { TranslationFn } from "../i18n";
import { browserTabId } from "./browserTab";
import { getServerClockTimestamp } from "./serverClock";
import {
  type ComposerAttachment,
  type ComposerStagedAttachment,
  isComposerStagedAttachment,
  revokeAttachmentPreviewUrls,
  toPersistedStagedAttachmentRef,
} from "./sessionComposerAttachments";
import {
  splitComposerAttachmentsForSubmission,
  stageComposerAttachmentsForNewSession,
} from "./sessionComposerSubmission";
import {
  creationIntent,
  forgetSessionCreation,
  getSessionCreation,
  isRefusedCreation,
  type PendingCreation,
  pendingSessionCreation,
  saveSessionCreation,
  sendSessionCreation,
  settleSessionCreation,
} from "./sessionCreation";
import {
  returnToSessionDraft,
  type SessionDraftReference,
} from "./sessionDraftStorage";
import { sessionPagePath } from "./sessionPagePath";
import type { SourceTransport } from "./transport/types";
import { generateUUID } from "./uuid";

/**
 * Starts pressed on a boss's page (topics/project-boss.md). The user stays on
 * the page and goes on writing, so from the press until the server answers a
 * start owns its text and files, apart from the composer's draft. A record in
 * browser storage carries them over a reload. They end up either in the new
 * session or back in the draft.
 */

export interface BossStartDeps {
  creationKey: string;
  draft: SessionDraftReference;
  projectId: string;
  transport: SourceTransport;
  t: TranslationFn;
  showToast: ReturnType<typeof useToastContext>["showToast"];
  navigate: NavigateFunction;
  basePath: string;
  /** Shows returned files that have more than their saved reference. */
  showFiles: (files: readonly ComposerAttachment[]) => void;
}

export interface BossStart {
  readonly key: string;
  /** What a failure gives back; late dictated words still change it. */
  text: string;
  files: readonly ComposerAttachment[];
  uploads: readonly Promise<ComposerAttachment | null>[];
  pending: PendingCreation;
  /** Gives up the start; text and files go ahead of the draft since. */
  giveBack: (text?: string) => void;
}

interface BossStartRequest {
  projectId: string;
  message: string;
  options: SessionOptions;
  metadata: UserMessageMetadata | undefined;
}

type BossStartPhase = NonNullable<PendingCreation["bossStart"]>["phase"];

/** Another tab's start is taken to be abandoned after this long. */
export const ABANDONED_START_MS = 120_000;

/** Starts this page load is working on, also for a boss page since left. */
const running = new Set<string>();

const startKeyPrefix = (creationKey: string) => `${creationKey}:boss:`;

function savedBossStarts(creationKey: string): [string, PendingCreation][] {
  const prefix = startKeyPrefix(creationKey);
  const starts: [string, PendingCreation][] = [];
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const pending = pendingSessionCreation(key);
      if (pending?.bossStart) starts.push([key, pending]);
    }
  } catch {
    // Without storage nothing was saved.
  }
  return starts;
}

/** The record of a start whose fate is unknown, for the user to settle. */
export function unconfirmedBossStart(creationKey: string): string | null {
  return (
    savedBossStarts(creationKey).find(
      ([, { bossStart }]) => bossStart?.phase === "unconfirmed",
    )?.[0] ?? null
  );
}

const inPhase = (
  pending: PendingCreation,
  phase: BossStartPhase,
): PendingCreation => ({
  ...pending,
  bossStart: { label: "", ...pending.bossStart, tab: browserTabId(), phase },
});

/** What a record says of its files, so that a reload can give them back. */
function savedFiles(files: readonly ComposerAttachment[]) {
  const refs = files
    .filter(isComposerStagedAttachment)
    .map(toPersistedStagedAttachmentRef);
  return {
    draftAttachments: JSON.stringify(refs),
    draftFileIds: files.map(({ id }) => id),
  };
}

function returnDraft(
  deps: BossStartDeps,
  text: string,
  files: readonly ComposerAttachment[],
): void {
  returnToSessionDraft(
    deps.draft,
    text,
    splitComposerAttachmentsForSubmission(files).draftState,
  );
  if (files.length) deps.showFiles(files);
}

/** Takes a pressed draft away from the composer. */
export function holdBossStart(
  deps: BossStartDeps,
  {
    text,
    label,
    files,
    uploads,
  }: Pick<BossStart, "text" | "files" | "uploads"> & { label: string },
): BossStart {
  const requestId = generateUUID();
  const key = `${startKeyPrefix(deps.creationKey)}${requestId}`;
  let returned = false;
  const start: BossStart = {
    key,
    text,
    files,
    uploads: uploads.map((upload) =>
      upload.then((file) => {
        if (!file) return null;
        if (returned || !owned(start)) returnDraft(deps, "", [file]);
        else {
          start.files = [...start.files, file];
          save(start, { ...start.pending, ...savedFiles(start.files) });
        }
        return file;
      }),
    ),
    pending: {
      requestId,
      payload: JSON.stringify({ message: text }),
      clientTimestamp: getServerClockTimestamp(),
      draftText: text,
      ...savedFiles(files),
      bossStart: { tab: browserTabId(), phase: "preparing", label },
    },
    giveBack: (back = start.text) => {
      running.delete(key);
      returned = true;
      if (settle(start)) returnDraft(deps, back, start.files);
    },
  };
  running.add(key);
  save(start, start.pending);
  return start;
}

const saved = new WeakSet<BossStart>();

function save(start: BossStart, pending: PendingCreation): void {
  start.pending = pending;
  saveSessionCreation(start.key, pending);
  if (pendingSessionCreation(start.key)) saved.add(start);
}

/** Whether no other tab has taken this start for abandoned. */
const owned = (start: BossStart) =>
  !saved.has(start) ||
  pendingSessionCreation(start.key)?.requestId === start.pending.requestId;

/** Drops the record; false when another tab has settled the start already. */
function settle(start: BossStart): boolean {
  const mine = owned(start);
  if (mine) settleSessionCreation(start.key, start.pending.requestId);
  return mine;
}

/** Sends a held start once its files are ready, and settles it. */
export async function sendBossStart(
  deps: BossStartDeps,
  start: BossStart,
  { projectId, ...request }: BossStartRequest,
): Promise<void> {
  let staged: ComposerStagedAttachment[];
  try {
    const uploaded = await Promise.all(start.uploads);
    if (uploaded.includes(null))
      throw new Error(deps.t("composerAttachmentUploadFailed"));
    staged = await stageComposerAttachmentsForNewSession({
      attachments: start.files,
      sourceTransport: deps.transport,
      sourceProjectId: deps.projectId,
    });
  } catch (error) {
    start.giveBack();
    reportFailure(deps, error);
    return;
  }
  start.files = staged;
  if (!owned(start)) {
    running.delete(start.key);
    return;
  }
  let pending: PendingCreation = {
    ...start.pending,
    draftText: start.text,
    ...savedFiles(staged),
    payload: JSON.stringify({
      projectId,
      ...request,
      stagedAttachments: staged.length
        ? staged.map(toPersistedStagedAttachmentRef)
        : undefined,
    }),
  };
  // The same prompt again after an unanswered start is a retry, not a copy.
  const earlier = savedBossStarts(deps.creationKey).find(
    ([, { bossStart, payload }]) =>
      bossStart?.phase === "unconfirmed" &&
      creationIntent(payload) === creationIntent(pending.payload),
  );
  if (earlier) {
    const [key, { requestId, payload, clientTimestamp }] = earlier;
    pending = { ...pending, requestId, payload, clientTimestamp };
    forgetSessionCreation(key);
  }
  save(start, inPhase(pending, "sending"));
  await finish(deps, start, () =>
    sendSessionCreation(deps.transport, start.key, start.pending),
  );
}

async function finish(
  deps: BossStartDeps,
  start: BossStart,
  send: () => ReturnType<typeof sendSessionCreation>,
): Promise<void> {
  const { pending, files } = start;
  try {
    const receipt = await send();
    settle(start);
    revokeAttachmentPreviewUrls(files);
    deps.showToast(
      deps.t("projectBossPresetStarted", {
        preset: pending.bossStart?.label ?? "",
      }),
      "success",
      {
        label: deps.t("projectBossPresetOpen"),
        onClick: () =>
          void deps.navigate(
            sessionPagePath(
              deps.basePath,
              receipt.projectId,
              receipt.sessionId,
            ),
          ),
      },
    );
  } catch (error) {
    if (isRefusedCreation(error)) start.giveBack();
    else if (owned(start)) {
      save(start, inPhase(pending, "unconfirmed"));
      returnDraft(deps, start.text, files);
    }
    reportFailure(deps, error);
  } finally {
    running.delete(start.key);
  }
}

function reportFailure(deps: BossStartDeps, error: unknown): void {
  deps.showToast(
    `${deps.t("newSessionStartError")}: ${error instanceof Error ? error.message : String(error)}`,
    "error",
  );
}

/**
 * Finishes the starts a reload or a closed tab cut off: one that was sent is
 * settled with the server, one that was not goes back into the draft. Returns
 * how long until another tab's start may count as abandoned, if there is one.
 */
export function resumeBossStarts(deps: BossStartDeps): number | null {
  let wait: number | null = null;
  for (const [key, pending] of savedBossStarts(deps.creationKey)) {
    const { tab, phase } = pending.bossStart!;
    if (running.has(key) || phase === "unconfirmed") continue;
    const left =
      tab === browserTabId()
        ? 0
        : pending.clientTimestamp +
          ABANDONED_START_MS -
          getServerClockTimestamp();
    if (left > 0) {
      wait = Math.min(wait ?? left, left);
      continue;
    }
    const start: BossStart = {
      key,
      text: pending.draftText ?? "",
      files: JSON.parse(pending.draftAttachments ?? "[]"),
      uploads: [],
      pending,
      giveBack: (text = start.text) => {
        if (settle(start)) returnDraft(deps, text, start.files);
      },
    };
    saved.add(start);
    if (phase === "preparing") {
      start.giveBack();
      continue;
    }
    running.add(key);
    // Asked first: a start saved before the feature was turned off stands.
    void finish(deps, start, () =>
      getSessionCreation(deps.transport, pending.requestId).catch(() =>
        sendSessionCreation(deps.transport, key, pending),
      ),
    );
  }
  return wait;
}
