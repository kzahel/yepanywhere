import { useEffect, useRef, useState } from "react";
import {
  isSessionCreationPending,
  type SessionCreationStatus,
} from "@yep-anywhere/shared";
import { type MessageKey, useI18n } from "../i18n";
import type { SourceTransportStatus } from "../lib/transport/types";
import styles from "./SessionCreationNotice.module.css";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";

/** Failures with their own explanation; any other shows the generic one. */
const FAILURE_LABELS: Partial<
  Record<NonNullable<SessionCreationStatus["failure"]>, MessageKey>
> = {
  "claude-executable-unavailable": "sessionCreationClaudeExecutableUnavailable",
  "router-login-required": "sessionCreationRouterLoginRequired",
  "router-refused": "sessionCreationRouterRefused",
  "router-credits-required": "sessionCreationRouterCreditsRequired",
  "provider-host-outdated": "sessionCreationProviderHostOutdated",
};

function creationLabel(creation: SessionCreationStatus): MessageKey {
  const preparing = creation.initialInputExpected === false;
  switch (creation.state) {
    case "failed":
      return (
        (creation.failure && FAILURE_LABELS[creation.failure]) ??
        (preparing ? "sessionPreparationFailed" : "sessionCreationFailed")
      );
    case "uncertain":
      return preparing
        ? "sessionPreparationUncertain"
        : "sessionCreationUncertain";
    case "queued":
      return "sessionCreationQueued";
    default:
      return "sessionCreationStarting";
  }
}

function creationTone(state: SessionCreationStatus["state"]) {
  if (state === "failed") return "error";
  return state === "uncertain" ? "warning" : "info";
}

/** The provider's own words, for failures whose label does not cover them. */
function creationFailureDetail(creation: SessionCreationStatus) {
  if (creation.state !== "failed") return undefined;
  return creation.failure?.startsWith("router-") ||
    creation.failure === "startup-unavailable"
    ? creation.failureDetail
    : undefined;
}

export function SessionCreationNotice({
  creation,
  prompt,
  onRefresh,
  onStartFresh,
  paused = false,
  transportStatus,
}: {
  creation?: SessionCreationStatus;
  prompt?: string;
  onRefresh: () => Promise<void>;
  /** Opens a new-session form holding the saved prompt; sends nothing. */
  onStartFresh?: (prompt: string) => void;
  paused?: boolean;
  transportStatus?: SourceTransportStatus;
}) {
  const { t } = useI18n();
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;
  const [copyFailed, setCopyFailed] = useState(false);
  const [exhaustedAttempt, setExhaustedAttempt] = useState<string>();
  const attemptId = creation?.attemptId;
  const [checkedAttempt, setCheckedAttempt] = useState<string>();
  const checksExhausted = !!attemptId && exhaustedAttempt === attemptId;
  const currentAttempt = useRef(attemptId);
  currentAttempt.current = attemptId;
  const pending =
    !!creation &&
    isSessionCreationPending(creation) &&
    creation.state !== "deleted";
  const active =
    !!creation &&
    ["saved", "queued", "dispatching", "bound"].includes(creation.state) &&
    isSessionCreationPending(creation);
  useEffect(() => {
    setExhaustedAttempt(undefined);
    if (!pending || paused) return;
    let stopped = false;
    let running = false;
    let resumeRequested = false;
    let checks = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (
        stopped ||
        currentAttempt.current !== attemptId ||
        document.visibilityState === "hidden"
      )
        return;
      if (running) {
        resumeRequested = true;
        return;
      }
      running = true;
      try {
        await refresh.current();
      } catch {
        /* Explicit refresh remains available. */
      }
      running = false;
      if (stopped || currentAttempt.current !== attemptId) return;
      if (resumeRequested) {
        resumeRequested = false;
        void check();
      } else if (active && ++checks < 15) {
        timer = setTimeout(check, 2000);
      } else if (active) {
        setExhaustedAttempt(attemptId);
      }
    };
    const resume = () => {
      if (document.visibilityState === "hidden") return;
      clearTimeout(timer);
      checks = 0;
      setExhaustedAttempt(undefined);
      void check();
    };
    // A suspended check has no timer. Foregrounding explicitly renews its
    // bounded budget; closed/parked views retain neither listeners nor polls.
    document.addEventListener("visibilitychange", resume);
    let previous = transportStatus?.getSnapshot();
    const unsubscribe = transportStatus?.subscribe(() => {
      const next = transportStatus.getSnapshot();
      const restored =
        next.state === "ready" &&
        (previous?.state !== "ready" ||
          next.channels.some(
            (channel) =>
              channel.state === "connected" &&
              previous?.channels.find((old) => old.name === channel.name)
                ?.state !== "connected",
          ));
      previous = next;
      if (restored) resume();
    });
    if (active) timer = setTimeout(check, 500);
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe?.();
      document.removeEventListener("visibilitychange", resume);
    };
  }, [active, pending, paused, transportStatus, attemptId]);
  if (!creation || paused || !pending || (active && !checksExhausted))
    return null;
  const failureDetail = creationFailureDetail(creation);
  return (
    <section className={styles.notice} aria-label={t("sessionCreationLabel")}>
      <Banner
        tone={creationTone(creation.state)}
        role="none"
        actions={
          <>
            {prompt && (
              <Button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(prompt);
                    setCopyFailed(false);
                  } catch {
                    setCopyFailed(true);
                  }
                }}
              >
                {t("sessionCreationCopyPrompt")}
              </Button>
            )}
            {(!active || checksExhausted) && (
              <Button
                onClick={async () => {
                  setCheckedAttempt(undefined);
                  await refresh.current().catch(() => {});
                  setCheckedAttempt(attemptId);
                }}
              >
                {t("sessionCreationRefresh")}
              </Button>
            )}
            {prompt && onStartFresh && (
              <Button onClick={() => onStartFresh(prompt)}>
                {t("sessionCreationStartFresh")}
              </Button>
            )}
          </>
        }
      >
        <p role="status">{t(creationLabel(creation))}</p>
        {checkedAttempt === attemptId && (
          <p role="status">{t("sessionCreationStillUnconfirmed")}</p>
        )}
        {failureDetail && <p>{failureDetail}</p>}
        {prompt && (
          <pre role="region" aria-label={t("sessionCreationSavedPrompt")}>
            {prompt}
          </pre>
        )}
        {copyFailed && <p role="status">{t("sessionCreationCopyFailed")}</p>}
      </Banner>
    </section>
  );
}
