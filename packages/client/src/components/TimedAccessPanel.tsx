import type { TimedAccessState } from "@yep-anywhere/shared";
import { useEffect, useId, useRef, useState } from "react";
import { useSecondNow } from "../hooks/useRelativeNow";
import { type TimedAccess, isAccessOpen } from "../hooks/useTimedAccess";
import { useI18n } from "../i18n";
import {
  ENDING_SOON_MS,
  durationChoices,
  formatRemaining,
  secondsToNextCode,
} from "../lib/timedAccessTime";
import { Banner } from "./ui/Banner";
import { Button, IconButton } from "./ui/Button";
import { Field, Select, TextInput } from "./ui/Field";
import { Spinner } from "./ui/Spinner";
import styles from "./TimedAccessPanel.module.css";

/** Typing elsewhere is never interrupted: keystrokes belong to that field. */
function nobodyIsTyping(): boolean {
  const focused = document.activeElement;
  return !(
    focused instanceof HTMLInputElement ||
    focused instanceof HTMLSelectElement ||
    (focused instanceof HTMLTextAreaElement && focused.value !== "") ||
    (focused instanceof HTMLElement && focused.isContentEditable)
  );
}

function CodeForm({
  item,
  autoFocus,
  onOpen,
}: {
  item: TimedAccessState;
  autoFocus: boolean;
  onOpen: TimedAccess["open"];
}) {
  const { t } = useI18n();
  const now = useSecondNow();
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [hours, setHours] = useState(item.defaultHours);
  const [sending, setSending] = useState(false);
  const busy = sending || item.busy !== null;

  useEffect(() => {
    if (autoFocus && nobodyIsTyping()) input.current?.focus();
  }, [autoFocus]);

  const submit = async (value: string) => {
    if (busy || value.length !== item.codeDigits) return;
    setSending(true);
    // The code is spent whatever the answer, so it never stays on screen.
    setCode("");
    const opened = await onOpen(item.id, value, hours);
    setSending(false);
    if (!opened) input.current?.focus();
  };

  return (
    <form
      className={styles.form}
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(code);
      }}
    >
      <Field
        label={t("timedAccessCodeLabel")}
        hint={t("timedAccessNextCode", { seconds: secondsToNextCode(now) })}
      >
        <TextInput
          ref={input}
          className={styles.code}
          mono
          touchTarget="large"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          enterKeyHint="go"
          spellCheck={false}
          placeholder={"•".repeat(item.codeDigits)}
          value={code}
          readOnly={busy}
          onChange={(event) => {
            const digits = event.target.value
              .replace(/\D/g, "")
              .slice(0, item.codeDigits);
            setCode(digits);
            // The last digit sends it: the code is only valid for seconds.
            void submit(digits);
          }}
        />
      </Field>
      <Field label={t("timedAccessDurationLabel")}>
        <Select
          value={hours}
          disabled={busy}
          onChange={(event) => setHours(Number(event.target.value))}
        >
          {durationChoices(item.defaultHours, item.maxHours).map((choice) => (
            <option key={choice} value={choice}>
              {t("timedAccessHours", { count: choice })}
            </option>
          ))}
        </Select>
      </Field>
      {busy && (
        <p className={styles.progress} role="status">
          <Spinner size="small" /> {t("timedAccessOpening")}
        </p>
      )}
    </form>
  );
}

/** Asks first: ending an access cuts off whatever is using it. */
function RevokeConfirmation({
  busy,
  onConfirm,
  onCancel,
}: {
  busy: boolean;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div className={styles.form}>
      <p className={styles.note}>{t("timedAccessRevokeWarning")}</p>
      <div className={styles.actions}>
        <Button
          variant="danger"
          disabled={busy}
          onClick={() => void onConfirm()}
        >
          {t(busy ? "timedAccessRevoking" : "timedAccessRevoke")}
        </Button>
        <Button ref={cancel} disabled={busy} onClick={onCancel}>
          {t("timedAccessRevokeCancel")}
        </Button>
      </div>
    </div>
  );
}

function AccessCard({
  item,
  asked,
  access,
}: {
  item: TimedAccessState;
  asked: boolean;
  access: TimedAccess;
}) {
  const { t, locale } = useI18n();
  const now = useSecondNow();
  const heading = useId();
  const [renewing, setRenewing] = useState(false);
  const open = isAccessOpen(item, now);
  const [confirming, setRevoking] = useState(false);
  const revoking = confirming && open;
  const remaining = item.expiresAt === null ? null : item.expiresAt - now;
  const state = !open
    ? item.request
      ? "asking"
      : "closed"
    : remaining !== null && remaining < ENDING_SOON_MS
      ? "ending"
      : "open";
  // A renewal ends when the window it was for is replaced.
  const [renewedFrom, setRenewedFrom] = useState<number | null>(null);
  if (renewing && open && item.expiresAt !== renewedFrom) setRenewing(false);

  return (
    <section
      className={styles.card}
      aria-labelledby={heading}
      data-access-state={state}
      data-testid={`timed-access-${item.id}`}
    >
      <div className={styles.cardHeader}>
        <span className={styles.dot} aria-hidden="true" />
        <h3 id={heading} className={styles.name}>
          {item.label}
        </h3>
        <span className={styles.status}>
          {t(
            open
              ? "timedAccessOpen"
              : item.request
                ? "timedAccessAsking"
                : "timedAccessClosed",
          )}
        </span>
      </div>
      {open && remaining !== null && item.expiresAt !== null && (
        <p className={styles.remaining}>
          <strong>{formatRemaining(remaining)}</strong>
          <span>
            {t("timedAccessUntil", {
              time: new Date(item.expiresAt).toLocaleTimeString(locale, {
                hour: "2-digit",
                minute: "2-digit",
              }),
            })}
          </span>
        </p>
      )}
      {!open && item.request && item.request.waiting > 0 && (
        <p className={styles.note} role="status">
          {t(asked ? "timedAccessWaitingHere" : "timedAccessWaitingElsewhere")}
        </p>
      )}
      {item.error && !item.busy && (
        <Banner
          tone="error"
          compact
          title={t(
            item.error.during === "close"
              ? "timedAccessCloseFailed"
              : "timedAccessFailed",
          )}
        >
          <span className={styles.error}>{item.error.text}</span>
        </Banner>
      )}
      {!open || renewing ? (
        <CodeForm
          item={item}
          autoFocus={asked || renewing || access.accesses.length === 1}
          onOpen={access.open}
        />
      ) : (
        !revoking && (
          <div className={styles.actions}>
            <Button
              disabled={item.busy !== null}
              onClick={() => {
                setRenewedFrom(item.expiresAt);
                setRenewing(true);
              }}
            >
              {t("timedAccessRenew")}
            </Button>
            {item.canClose && (
              <Button
                variant="ghost"
                disabled={item.busy !== null}
                onClick={() => setRevoking(true)}
              >
                {t("timedAccessRevoke")}
              </Button>
            )}
          </div>
        )
      )}
      {revoking && (
        <RevokeConfirmation
          busy={item.busy === "close"}
          onConfirm={async () => {
            await access.close(item.id);
            setRevoking(false);
          }}
          onCancel={() => setRevoking(false)}
        />
      )}
      {!open && item.request && (
        <Button variant="ghost" onClick={() => void access.decline(item.id)}>
          {t("timedAccessDecline")}
        </Button>
      )}
    </section>
  );
}

/** Beside the transcript on a wide page, over its top on a narrow one. */
export function TimedAccessPanel({ access }: { access: TimedAccess }) {
  const { t } = useI18n();
  const { accesses, panelOpen, pendingId, setPanelOpen } = access;
  if (!panelOpen) return null;
  const ordered = [...accesses].sort(
    (a, b) => Number(b.id === pendingId) - Number(a.id === pendingId),
  );
  return (
    <aside
      className={styles.panel}
      aria-label={t("timedAccessTitle")}
      data-testid="timed-access-panel"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        setPanelOpen(false);
      }}
    >
      <header className={styles.header}>
        <h2 className={styles.title}>{t("timedAccessTitle")}</h2>
        <IconButton
          label={t("timedAccessClose")}
          onClick={() => setPanelOpen(false)}
        >
          ✕
        </IconButton>
      </header>
      <div className={styles.list}>
        {ordered.map((item) => (
          <AccessCard
            key={item.id}
            item={item}
            asked={item.id === pendingId}
            access={access}
          />
        ))}
      </div>
      <p className={styles.footnote}>{t("timedAccessPrivacy")}</p>
    </aside>
  );
}
