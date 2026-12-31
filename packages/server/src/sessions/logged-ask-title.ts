import { GROK_SESSIONS_DIR } from "../projects/paths.js";
import { antigravityAllSessionsDirs } from "../sdk/providers/antigravity-runtime.js";
import { readAntigravityAskTitle } from "./antigravity-ask-questions.js";
import { GROK_CHAT_ID_PREFIX, readGrokAskTitle } from "./grok-ask-questions.js";
import { findGrokSession } from "./grok-session-scan.js";

const ANTIGRAVITY_STEP_TEXT = /^([^:]+):step-(\d+):text$/;

interface Stores {
  antigravity: readonly string[];
  grok: string;
}

/**
 * The question asked by a message known only by its id in a provider's log.
 * Question previews name Antigravity and Grok messages so, a live transcript
 * names them otherwise, and a preview is gone once its question is answered.
 */
export async function readLoggedAskTitle(
  sessionId: string,
  messageId: string,
  stores?: Stores,
): Promise<string | undefined> {
  const step = ANTIGRAVITY_STEP_TEXT.exec(messageId);
  if (step) {
    for (const scope of stores?.antigravity ?? antigravityAllSessionsDirs()) {
      const title = await readAntigravityAskTitle(
        scope,
        step[1]!,
        Number(step[2]),
      ).catch(() => undefined);
      if (title) return title;
    }
    return undefined;
  }
  if (!messageId.startsWith(GROK_CHAT_ID_PREFIX)) return undefined;
  const session = await findGrokSession(
    { sessionsDir: stores?.grok ?? GROK_SESSIONS_DIR },
    sessionId,
    { isCancelled: () => false },
  ).catch(() => undefined);
  return (
    session &&
    readGrokAskTitle(session.dirPath, messageId).catch(() => undefined)
  );
}
