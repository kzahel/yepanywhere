import { useCallback, useEffect, useRef, useState } from "react";
import {
  type BossStart,
  type BossStartDeps,
  holdBossStart,
  resumeBossStarts,
  sendBossStart,
  unconfirmedBossStart,
} from "../lib/bossStarts";
import type { ComposerAttachment } from "../lib/sessionComposerAttachments";
import { subscribeSessionCreations } from "../lib/sessionCreation";
import type { useSessionComposerAttachments } from "./useSessionComposerAttachments";

type ComposerAttachments = ReturnType<typeof useSessionComposerAttachments>;

/** This session page's starts under its boss; resumes any a reload cut off. */
export function useBossStarts({
  takeFiles,
  setComposerAttachments,
  creationPrincipalResolved,
  ...given
}: Omit<BossStartDeps, "showFiles"> &
  Pick<ComposerAttachments, "takeFiles" | "setComposerAttachments"> & {
    creationPrincipalResolved: boolean;
  }) {
  const deps: BossStartDeps = {
    ...given,
    showFiles: (files: readonly ComposerAttachment[]) => {
      const ids = new Set(files.map(({ id }) => id));
      setComposerAttachments(
        (current) => [...files, ...current.filter(({ id }) => !ids.has(id))],
        { persistDraft: false },
      );
    },
  };
  const latest = useRef(deps);
  latest.current = deps;
  const { creationKey } = given;

  useEffect(() => {
    if (!creationPrincipalResolved) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resume = () => {
      const wait = resumeBossStarts({ ...latest.current, creationKey });
      if (wait !== null) timer = setTimeout(resume, wait);
    };
    resume();
    return () => clearTimeout(timer);
  }, [creationKey, creationPrincipalResolved]);

  const hold = useCallback(
    (text: string, label: string): BossStart =>
      holdBossStart(latest.current, { text, label, ...takeFiles() }),
    [takeFiles],
  );
  const send = useCallback(
    (start: BossStart, request: Parameters<typeof sendBossStart>[2]) =>
      sendBossStart(latest.current, start, request),
    [],
  );
  return { holdBossStart: hold, sendBossStart: send };
}

/** The storage key of a start the user must settle, if there is one. */
export function useUnconfirmedBossStart(creationKey: string): string | null {
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setKey(unconfirmedBossStart(creationKey));
    read();
    return subscribeSessionCreations(read);
  }, [creationKey]);
  return key;
}
