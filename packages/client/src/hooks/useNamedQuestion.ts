import type { YaAskTarget } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { useContext, useEffect, useMemo } from "react";
import { useAsyncQuestions } from "../contexts/AsyncQuestionsContext";
import { BossSessionLinksContext } from "../contexts/BossSessionLinksContext";
import { isQuestionAnswered } from "../lib/asyncQuestionRecords";
import type { AsyncQuestion } from "../lib/asyncQuestions";
import {
  type BossSessionLink,
  onlySessionNamed,
} from "../lib/bossSessionLinks";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";
import { findQuestionMeant } from "../lib/namedQuestion";

/**
 * The question of a session under this boss that the boss's own question is
 * about, where only its words, or else the message around it, name the session.
 * It is for showing: the answer still goes to the boss.
 */
export function useNamedQuestion(
  question: AsyncQuestion,
  message: string,
): { link: BossSessionLink; target: YaAskTarget } | null {
  const { records, update } = useAsyncQuestions()!;
  const links = useContext(BossSessionLinksContext)?.links;
  const { id, title, target } = question;
  const saved = records[id];
  const known = saved?.about;
  const named = useMemo(() => {
    if (!links || target) return undefined;
    return known
      ? links.byId(known.sessionId)
      : (onlySessionNamed(title, links) ?? onlySessionNamed(message, links));
  }, [links, target, title, message, known]);
  const session = useSessionCollectionRecord(named?.sessionId ?? null);
  const found =
    named && !known && !isQuestionAnswered(saved)
      ? findQuestionMeant(question, session)
      : undefined;
  const ask = known ?? found;
  const messageId = found?.messageId;
  const index = found?.index;
  const sessionId = named?.sessionId;
  // Kept, because the session lists it only until it is answered.
  useEffect(() => {
    if (sessionId && messageId !== undefined && index !== undefined)
      update(id, { about: { sessionId, messageId, index } });
  }, [id, sessionId, messageId, index, update]);
  return named && ask
    ? {
        link: named,
        target: {
          sessionId: named.sessionId,
          ask: { messageId: ask.messageId, index: ask.index },
        },
      }
    : null;
}
