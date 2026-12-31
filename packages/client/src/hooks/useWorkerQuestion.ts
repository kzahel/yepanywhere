import type { YaAskTarget } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { targetPointer } from "@yep-anywhere/shared/transcript/askPointers";
import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import { useEffect, useState } from "react";
import { useClientSummarySourceKey } from "../lib/clientSummaryStore";
import {
  loadWorkerQuestion,
  type WorkerQuestion,
} from "../lib/workerQuestions";
import { useRetainedVersionInfo } from "./useVersion";

/** Whether the server reads a question's surroundings and notes its answer. */
export function useDirectAnswers(): boolean {
  return serverHasCapability(
    useRetainedVersionInfo(useClientSummarySourceKey()),
    SERVER_CAPABILITIES.projectBossDirectAnswers,
  );
}

interface Loaded {
  key: string;
  question?: WorkerQuestion;
  failed?: true;
}

/** A question of a session under this boss, read while `enabled`. */
export function useWorkerQuestion(
  sessionId: string | undefined,
  target: YaAskTarget | undefined,
  { enabled, version }: { enabled: boolean; version?: string },
): Pick<Loaded, "question" | "failed"> {
  const sourceKey = useClientSummarySourceKey();
  const context = useDirectAnswers();
  const pointer = target && targetPointer(target);
  const key = JSON.stringify([sourceKey, sessionId, pointer]);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` names the target, whose object changes with every transcript update.
  useEffect(() => {
    if (!enabled || !sessionId || !target || !pointer) return;
    let current = true;
    loadWorkerQuestion(sourceKey, sessionId, target, {
      version,
      context,
    }).then(
      (question) => current && setLoaded({ key, question }),
      // What was read before still stands.
      () =>
        current &&
        setLoaded((known) =>
          known?.key === key && known.question ? known : { key, failed: true },
        ),
    );
    return () => {
      current = false;
    };
  }, [enabled, key, version]);
  return loaded?.key === key ? loaded : {};
}
