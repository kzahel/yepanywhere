import {
  SERVER_CAPABILITIES,
  type TimedAccessSnapshot,
  type TimedAccessState,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { activityBus } from "../lib/activityBus";
import { useVersion } from "./useVersion";

/** How long the panel confirms an access it opened itself for. */
const CONFIRMATION_MS = 2500;

const NONE: TimedAccessState[] = [];

/** A window the server reported open may have ended since. */
export function isAccessOpen(access: TimedAccessState, now: number): boolean {
  return access.open && (access.expiresAt === null || access.expiresAt > now);
}

/** Whether `access` is being asked for by one of `sessionIds`, or by no one named. */
function asksHere(access: TimedAccessState, sessionIds: readonly string[]) {
  const asked = access.request?.sessionIds;
  return (
    !!asked &&
    (asked.length === 0 || asked.some((id) => sessionIds.includes(id)))
  );
}

/**
 * The configured accesses, kept current by server events, and this session
 * page's panel: it opens by itself once per question asked from the session.
 */
export function useTimedAccess(
  sessionId: string,
  routeSessionId: string,
  active: boolean,
) {
  const { transport } = useCurrentSourceRuntime();
  const { version } = useVersion();
  const enabled =
    active && serverHasCapability(version, SERVER_CAPABILITIES.timedAccess);
  const [snapshot, setSnapshot] = useState<TimedAccessSnapshot | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  /** The question that opened the panel, so its answer can close it. */
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const answered = useRef(new Set<string>());

  const reload = useCallback(async () => {
    try {
      setSnapshot(
        await transport.fetch<TimedAccessSnapshot>("/timed-access/status"),
      );
    } catch {
      /* Keep what is shown; the next event or reconnect corrects it. */
    }
  }, [transport]);

  useEffect(() => {
    if (!enabled) {
      setSnapshot(null);
      return;
    }
    void reload();
    const quietly = () => void reload();
    const stops = [
      activityBus.on("timed-access-changed", (event) =>
        setSnapshot(event.snapshot),
      ),
      activityBus.on("reconnect", quietly),
      activityBus.on("refresh", quietly),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [enabled, reload]);

  const accesses = snapshot?.enabled ? snapshot.accesses : NONE;
  const pending = useMemo(
    () =>
      accesses.find((access) => asksHere(access, [sessionId, routeSessionId])),
    [accesses, sessionId, routeSessionId],
  );
  const question = pending ? `${pending.id}:${pending.request?.since}` : null;

  useEffect(() => {
    if (!question || answered.current.has(question)) return;
    answered.current.add(question);
    setOpenedFor(question);
    setPanelOpen(true);
  }, [question]);

  useEffect(() => {
    if (!openedFor || question) return;
    const timer = window.setTimeout(() => {
      setOpenedFor(null);
      setPanelOpen(false);
    }, CONFIRMATION_MS);
    return () => window.clearTimeout(timer);
  }, [openedFor, question]);

  const open = useCallback(
    async (id: string, code: string, hours: number) => {
      try {
        await transport.fetch(`/timed-access/${id}/open`, {
          method: "POST",
          body: JSON.stringify({ code, hours }),
        });
        return true;
      } catch {
        return false;
      } finally {
        await reload();
      }
    },
    [transport, reload],
  );
  const decline = useCallback(
    async (id: string) => {
      await transport
        .fetch(`/timed-access/${id}/decline`, { method: "POST" })
        .catch(() => undefined);
      await reload();
    },
    [transport, reload],
  );
  const close = useCallback(
    async (id: string) => {
      await transport
        .fetch(`/timed-access/${id}/close`, { method: "POST" })
        .catch(() => undefined);
      await reload();
    },
    [transport, reload],
  );
  const setPanel = useCallback((next: boolean) => {
    // A panel the user opened or closed is theirs; it no longer follows a question.
    setOpenedFor(null);
    setPanelOpen(next);
  }, []);

  return {
    accesses,
    pendingId: pending?.id ?? null,
    panelOpen: panelOpen && accesses.length > 0,
    setPanelOpen: setPanel,
    open,
    close,
    decline,
    reload,
  };
}

export type TimedAccess = ReturnType<typeof useTimedAccess>;
