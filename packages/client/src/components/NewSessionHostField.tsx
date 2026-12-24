import styles from "./NewSessionHostField.module.css";
import { useCallback, useId, useLayoutEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { createNewSessionDraftKey } from "../hooks/useDrafts";
import { useI18n } from "../i18n";
import {
  type ClientSummarySourceKey,
  useClientSummarySourceKey,
} from "../lib/clientSummarySourceKey";
import {
  draftStorageValueForText,
  hasDraftContentValue,
  readDraftTextValue,
} from "../lib/draftEnvelope";
import { publishDraftPresenceChange } from "../lib/draftPresenceEvents";
import { draftStorage } from "../lib/draftSyncStorage";
import { mergeCarriedNewSessionDraft } from "../lib/hostScopeNavigation";
import { setNewSessionPrefill } from "../lib/newSessionPrefill";
import { preservedRelayRouteState } from "../lib/relayRouteHost";
import { generateUUID } from "../lib/uuid";
import { HostScopeDropdown, useHostScopeEnabled } from "./HostScopeDropdown";

/**
 * Unsent New Session text moving to another host (docs/tactical/203,
 * Slice 3). It rides in the route state of that one navigation, so a switch
 * that never arrives writes nothing anywhere.
 */
interface NewSessionDraftHandoff {
  id: string;
  /** The origin host's source, whose draft held `text` when it left. */
  from: string;
  text: string;
}

const HANDOFF_STATE_KEY = "yaNewSessionDraftHandoff";

/** Handoffs taken in this tab; one arrival takes each exactly once. */
const takenHandoffs = new Set<string>();

const newSessionPath = (basePath: string) => `${basePath}/new-session`;

function draftKey(sourceKey: string): string {
  return createNewSessionDraftKey(sourceKey as ClientSummarySourceKey);
}

function readDraftText(sourceKey: string): string {
  try {
    return readDraftTextValue(draftStorage.getItem(draftKey(sourceKey)));
  } catch {
    return "";
  }
}

/**
 * Saves a host's draft text, keeping its attachments, as the form does.
 * True only once storage holds exactly that text.
 */
function writeDraftText(sourceKey: string, text: string): boolean {
  const key = draftKey(sourceKey);
  try {
    const previous = draftStorage.getItem(key);
    const next = draftStorageValueForText(text, previous);
    if (next) draftStorage.setItem(key, next);
    else draftStorage.removeItem(key);
    if (hasDraftContentValue(previous) !== hasDraftContentValue(next)) {
      publishDraftPresenceChange({
        storageKey: key,
        hasContent: hasDraftContentValue(next),
      });
    }
  } catch {
    return false;
  }
  return readDraftText(sourceKey) === text;
}

function readHandoff(state: unknown): NewSessionDraftHandoff | null {
  if (!state || typeof state !== "object") return null;
  const handoff = (state as Record<string, unknown>)[HANDOFF_STATE_KEY];
  if (!handoff || typeof handoff !== "object") return null;
  const { id, from, text } = handoff as Partial<NewSessionDraftHandoff>;
  return typeof id === "string" &&
    typeof from === "string" &&
    typeof text === "string"
    ? { id, from, text }
    : null;
}

/** Moves the text when its origin still holds exactly that text. */
function takeHandoff(handoff: NewSessionDraftHandoff, sourceKey: string): void {
  if (handoff.from === sourceKey) return;
  if (readDraftText(handoff.from) !== handoff.text) return;
  const text = mergeCarriedNewSessionDraft(
    handoff.text,
    readDraftText(sourceKey),
  );
  if (text !== null) {
    // The destination's draft holds the text durably before the origin
    // lets it go; if it cannot, the text stays where it was.
    if (!writeDraftText(sourceKey, text)) return;
    // The form already read its draft this commit; the prefill updates it.
    setNewSessionPrefill(sourceKey as ClientSummarySourceKey, text);
  }
  writeDraftText(handoff.from, "");
}

/**
 * Takes this host's arriving handoff, if any. Rendered just before the form:
 * the text goes into this host's New Session prefill in the commit that
 * mounts the form, whose passive effects take it in that same commit.
 *
 * The text moves rather than copies: it applies only while the origin still
 * holds exactly that text, and the origin's draft then lets it go, so moving
 * on and back never brings back an older copy. A handoff whose origin was
 * since edited, sent or moved is stale and applies nowhere. The history
 * entry drops it either way, so Back and Forward never replay it.
 */
export function NewSessionDraftHandoffReceiver() {
  const location = useLocation();
  const navigate = useNavigate();
  const sourceKey = useClientSummarySourceKey();
  const handoff = readHandoff(location.state);
  const handoffId = handoff?.id;

  // biome-ignore lint/correctness/useExhaustiveDependencies: one arrival per handoff id; its entry is read at that moment.
  useLayoutEffect(() => {
    if (!handoff) return;
    if (!takenHandoffs.has(handoff.id)) {
      takenHandoffs.add(handoff.id);
      takeHandoff(handoff, sourceKey);
    }
    void navigate(
      {
        pathname: location.pathname,
        search: location.search,
        hash: location.hash,
      },
      { replace: true, state: preservedRelayRouteState(location.state) },
    );
  }, [handoffId]);
  return null;
}

/**
 * New Session's Host row, before the project chooser, while the multi-host
 * workspace is on. Switching host opens New Session on that host without
 * this host's project, provider or model; the unsent text travels with the
 * navigation (see NewSessionDraftHandoffReceiver). Every edit is already
 * saved, so the text is read only when the user switches.
 */
export function NewSessionHostField() {
  return useHostScopeEnabled() ? <NewSessionHostRow /> : null;
}

function NewSessionHostRow() {
  const { t } = useI18n();
  const labelId = useId();
  const sourceKey = useClientSummarySourceKey();
  const carryDraft = useCallback(() => {
    const text = readDraftText(sourceKey);
    if (!text.trim()) return undefined;
    const handoff: NewSessionDraftHandoff = {
      id: generateUUID(),
      from: sourceKey,
      text,
    };
    return { [HANDOFF_STATE_KEY]: handoff };
  }, [sourceKey]);
  return (
    <div className={styles.row} data-new-session-host-field>
      <span id={labelId} className={styles.label}>
        {t("newSessionHostLabel")}
      </span>
      <HostScopeDropdown
        variant="field"
        labelId={labelId}
        pathFor={newSessionPath}
        stateFor={carryDraft}
      />
    </div>
  );
}
