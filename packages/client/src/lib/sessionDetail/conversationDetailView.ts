import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import {
  getConversationViewPreference,
  subscribeConversationViewPreference,
} from "../../hooks/useConversationView";
import {
  getTrimmedConversationLoadingEnabled,
  subscribeDeveloperMode,
} from "../../hooks/useDeveloperMode";
import { ensureVersionInfo, refreshVersionInfo } from "../../hooks/useVersion";
import {
  getWorkflowTagsEnabled,
  subscribeWorkflowTagsEnabled,
} from "../../hooks/useWorkflowTags";
import type { ClientSummarySourceKey } from "../clientSummarySourceKey";
import { readVersionInfo } from "../versionQuery";

/**
 * Whether a session's detail may arrive without the bodies Conversation View
 * hides. Each fact is read from its own store at the moment it matters, so the
 * loading layer holds no second copy of the reader's view choice.
 */
export interface ConversationDetailView {
  /**
   * Whether to ask for a trimmed window now. Answers synchronously unless the
   * server's support is the only fact still unknown, and then as soon as the
   * reader makes that fact irrelevant.
   */
  shouldTrim(): boolean | Promise<boolean>;
  /** The reader's view shows bodies, so every loaded message needs its own. */
  needsFullBodies(): boolean;
  /** False only when this server is known not to offer hydration. */
  mayHydrate(): boolean;
  /** Ask the server again whether it offers hydration. */
  refreshSupport(): Promise<void>;
  /** Called when `needsFullBodies` may have changed. */
  subscribe(listener: () => void): () => void;
}

/** Loads complete windows only, as before trimming existed. */
export const FULL_DETAIL_VIEW: ConversationDetailView = {
  shouldTrim: () => false,
  needsFullBodies: () => false,
  mayHydrate: () => true,
  refreshSupport: async () => {},
  subscribe: () => () => {},
};

const CAPABILITY = SERVER_CAPABILITIES.condensedSessionDetail.name;

function readerHidesBodies(): boolean {
  // Workflow tag schemas are client-side and decide which rows are visible, so
  // the server cannot know what that view hides.
  return getConversationViewPreference() && !getWorkflowTagsEnabled();
}

function readerWantsTrimming(): boolean {
  return getTrimmedConversationLoadingEnabled() && readerHidesBodies();
}

function subscribeReader(listener: () => void): () => void {
  const unsubscribeView = subscribeConversationViewPreference(listener);
  const unsubscribeTags = subscribeWorkflowTagsEnabled(listener);
  return () => {
    unsubscribeView();
    unsubscribeTags();
  };
}

/** Wait for the server's answer, but no longer than the reader needs it. */
function resolveServerSupport(
  sourceKey: ClientSummarySourceKey,
): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (supported: boolean) => {
      unsubscribeReader();
      unsubscribeFlag();
      resolve(supported);
    };
    const release = () => {
      if (!readerWantsTrimming()) settle(false);
    };
    const unsubscribeReader = subscribeReader(release);
    const unsubscribeFlag = subscribeDeveloperMode(release);
    void ensureVersionInfo(sourceKey).then((version) =>
      settle(serverHasCapability(version, CAPABILITY)),
    );
  });
}

export function createConversationDetailView(
  sourceKey: ClientSummarySourceKey,
): ConversationDetailView {
  return {
    shouldTrim: () => {
      if (!readerWantsTrimming()) return false;
      const version = readVersionInfo(sourceKey);
      if (version) return serverHasCapability(version, CAPABILITY);
      return resolveServerSupport(sourceKey);
    },
    needsFullBodies: () => !readerHidesBodies(),
    mayHydrate: () => {
      const version = readVersionInfo(sourceKey);
      return !version || serverHasCapability(version, CAPABILITY);
    },
    refreshSupport: () => refreshVersionInfo(sourceKey),
    subscribe: subscribeReader,
  };
}
