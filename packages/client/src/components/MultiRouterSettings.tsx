import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentAuthRouterRecovery,
  AgentAuthRouterRecoveryList,
  AgentAuthRouterStatus,
} from "@yep-anywhere/shared";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { SettingsPanel } from "../pages/settings/SettingsPanel";
import { AgentAuthRouterPools } from "./AgentAuthRouterPools";
import { HostedRouterControls } from "./HostedRouterControls";
import styles from "./AgentAuthRouterControls.module.css";
import { Badge } from "./ui/Badge";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";
import { Field, TextInput } from "./ui/Field";
import { SegmentedControl } from "./ui/SegmentedControl";

type Reload = () => Promise<void>;

function announceConnectionChange() {
  window.dispatchEvent(new Event("router-connection-changed"));
}

function useRouterAction(reload: Reload) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = async (action?: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    let succeeded = false;
    try {
      await action?.();
      succeeded = true;
    } catch (failure) {
      if (mounted.current)
        setError(
          failure instanceof Error ? failure.message : t("routerUnavailable"),
        );
    } finally {
      if (mounted.current) {
        // A failed request can still have saved a pairing or pending revocation.
        if (action) announceConnectionChange();
        await reload();
      }
      running.current = false;
      if (mounted.current) setBusy(false);
    }
    return mounted.current && succeeded;
  };
  return { busy, error, run };
}

export function MultiRouterSettings() {
  const { t } = useI18n();
  const [recovery, setRecovery] = useState<AgentAuthRouterRecoveryList>();
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const request = useRef(0);
  const reload = useCallback(async () => {
    const id = ++request.current;
    try {
      const result = await api.routerConnectionsRecovery();
      if (id !== request.current) return;
      setRecovery(result);
      setError("");
    } catch (failure) {
      if (id === request.current)
        setError(
          failure instanceof Error ? failure.message : t("routerStatusUnknown"),
        );
    }
  }, [t]);
  useEffect(() => {
    void reload();
    return () => {
      request.current++;
    };
  }, [reload]);
  const routers =
    recovery?.routers.filter((router) => router.state !== "disconnected") ?? [];
  const loading = !recovery && !error;
  return (
    <SettingsPanel
      heading="strong"
      className={styles.panel}
      id="agent-auth-router"
      title={t("routerTitle")}
      description={t("routerDescription")}
      doc="site/src/content/docs/agent-auth-router.md#connect-a-router"
      keywords={[
        "AAR",
        t("routerAdd"),
        t("routerSocket"),
        t("routerHostedUrl"),
        t("routerPoolsTitle"),
      ]}
      busy={loading}
    >
      {loading && <p role="status">{t("routerChecking")}</p>}
      {error && (
        <Banner
          tone="error"
          compact
          actions={
            <Button onClick={() => void reload()}>{t("routerRetry")}</Button>
          }
        >
          {error}
        </Banner>
      )}
      {!loading && (
        // Keep the form's position and key while independently refreshing cards.
        <div className={styles.addRouter}>
          {adding || routers.length === 0 ? (
            <AddRouterForm
              defaultName={recovery?.defaultPairingName}
              reload={reload}
              onAdded={() => setAdding(false)}
              onCancel={routers.length ? () => setAdding(false) : undefined}
            />
          ) : (
            <div className={styles.actions}>
              <Button onClick={() => setAdding(true)}>
                + {t("routerAdd")}
              </Button>
            </div>
          )}
        </div>
      )}
      {routers.map((router) => {
        const id = router.id ?? router.routerId;
        return (
          id && (
            <RouterConnectionCard
              key={id}
              id={id}
              recovery={router}
              reload={reload}
            />
          )
        );
      })}
    </SettingsPanel>
  );
}

function AddRouterForm({
  defaultName,
  reload,
  onAdded,
  onCancel,
}: {
  defaultName?: string;
  reload: Reload;
  onAdded: () => void;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useRouterAction(reload);
  const [kind, setKind] = useState<"local" | "hosted">("local");
  const [url, setUrl] = useState("");
  const [editedName, setName] = useState<string>();
  const [label, setLabel] = useState("");
  const [socketPath, setSocketPath] = useState("");
  const name = editedName ?? defaultName ?? "Yep Anywhere";
  return (
    <form
      className={styles.card}
      aria-label={t("routerAdd")}
      onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          if (kind === "hosted")
            await api.routerConnectHosted({
              url: url.trim(),
              name: name.trim(),
              label: label.trim() || undefined,
            });
          else
            await api.routerConnectLocal({
              socketPath: socketPath || undefined,
              label: label.trim() || undefined,
            });
        }).then((added) => {
          if (added) onAdded();
        });
      }}
    >
      <strong>{t("routerAdd")}</strong>
      <SegmentedControl
        aria-label={t("routerConnectionKind")}
        value={kind}
        onChange={setKind}
        options={[
          { value: "local", label: t("routerLocal") },
          { value: "hosted", label: t("routerHosted") },
        ]}
      />
      {kind === "hosted" ? (
        <>
          <Field label={t("routerHostedUrl")}>
            <TextInput
              type="url"
              value={url}
              required
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://aar.example.com"
            />
          </Field>
          <Field label={t("routerHostedName")} hint={t("routerHostedNameHelp")}>
            <TextInput
              value={name}
              required
              maxLength={120}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        </>
      ) : (
        <Field label={t("routerSocket")}>
          <TextInput
            value={socketPath}
            onChange={(event) => setSocketPath(event.target.value)}
            placeholder={t("routerDefaultSocket")}
          />
        </Field>
      )}
      <Field label={t("routerNicknameOptional")}>
        <TextInput
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          maxLength={200}
          placeholder={
            kind === "local"
              ? t("routerLocalLabel")
              : t("routerHostedNicknamePlaceholder")
          }
        />
      </Field>
      {error && (
        <Banner tone="error" compact>
          {error}
        </Banner>
      )}
      <div className={styles.actions}>
        <Button
          type="submit"
          variant="primary"
          busy={busy}
          disabled={kind === "hosted" && (!url.trim() || !name.trim())}
        >
          {t(kind === "hosted" ? "routerHostedConnect" : "routerConnect")}
        </Button>
        {onCancel && (
          <Button disabled={busy} onClick={onCancel}>
            {t("cancel")}
          </Button>
        )}
      </div>
    </form>
  );
}

function RouterConnectionCard({
  id,
  recovery,
  reload,
}: {
  id: string;
  recovery: AgentAuthRouterRecovery;
  reload: Reload;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useRouterAction(reload);
  const [checks, setChecks] = useState(0);
  const [nickname, setNickname] = useState<string | null>(null);
  const [socketPath, setSocketPath] = useState<string | null>(null);
  const status = useHostedPairingStatus(id, recovery, busy, reload);
  const hosted = status.connectionKind === "hosted";
  const connected = status.state === "connected";
  const revoking = status.state === "revocation-pending";
  const pairing = status.state === "pairing";
  const label = recovery.label || recovery.host || t("routerLocalLabel");
  const showSocket =
    !hosted &&
    !revoking &&
    (socketPath !== null || pairing || recovery.reachable === false);
  const healthy = connected && recovery.reachable !== false && !recovery.issue;
  const issue = status.pairingIssue ?? recovery.issue;
  const stateLabel = connected
    ? hosted
      ? t("routerHostedPaired")
      : t("routerConnected")
    : revoking
      ? t("routerRevocationPending")
      : t(hosted ? "routerHostedWaiting" : "routerPairing");
  return (
    <section className={styles.card} aria-label={label}>
      <div className={styles.cardHeading}>
        <strong>{label}</strong>
        {recovery.isDefault && <Badge>{t("routerDefaultBadge")}</Badge>}
      </div>
      <div className={styles.status} role="status">
        <strong>{stateLabel}</strong>
        {hosted ? (
          <p className={styles.muted}>
            {t("routerHostedLocation", { host: status.host ?? "" })}
          </p>
        ) : (
          <p className={styles.muted}>
            {status.customSocket ? (
              t("routerSocketCustom")
            ) : (
              <>
                {t("routerSocketDefault")}{" "}
                <code>~/.agent-auth-router/control.sock</code>
              </>
            )}
          </p>
        )}
        {issue ? (
          <p>{issue.message}</p>
        ) : recovery.reachable === false ? (
          <p>{t("routerNotReachable")}</p>
        ) : null}
        {healthy && recovery.reachable && (
          <p>
            {t("routerReadyAt", {
              time: new Date(recovery.checkedAt).toLocaleTimeString(),
            })}
          </p>
        )}
        {revoking && (
          <p>
            {t(hosted ? "routerHostedRevocationHelp" : "routerRevocationHelp")}
          </p>
        )}
        {pairing && !hosted && <p>{t("routerPairingHelp")}</p>}
      </div>
      {hosted && pairing && (
        <HostedRouterControls
          status={status}
          connectionId={id}
          busy={busy}
          run={run}
        />
      )}
      {nickname !== null && (
        <form
          className={styles.editor}
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api.routerUpdateConnection(id, {
                label: nickname.trim() || null,
              });
              setNickname(null);
            });
          }}
        >
          <Field label={t("routerNicknameOptional")}>
            <TextInput
              value={nickname}
              onChange={(event) => setNickname(event.target.value)}
              maxLength={200}
            />
          </Field>
          <div className={styles.actions}>
            <Button type="submit" variant="primary" disabled={busy}>
              {t("routerSaveNickname")}
            </Button>
            <Button disabled={busy} onClick={() => setNickname(null)}>
              {t("cancel")}
            </Button>
          </div>
        </form>
      )}
      {showSocket && (
        <form
          className={styles.editor}
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api.routerConnectLocal({
                connectionId: id,
                socketPath: socketPath || undefined,
              });
              setSocketPath(null);
              setChecks((count) => count + 1);
            });
          }}
        >
          <Field label={t("routerSocket")}>
            <TextInput
              value={socketPath ?? ""}
              onChange={(event) => setSocketPath(event.target.value)}
              placeholder={t("routerSavedSocket")}
            />
          </Field>
          <div className={styles.actions}>
            <Button type="submit" disabled={busy}>
              {t("routerRetryConnection")}
            </Button>
          </div>
        </form>
      )}
      <div className={styles.actions}>
        {nickname === null && (
          <Button
            disabled={busy}
            onClick={() => setNickname(recovery.nickname ?? "")}
          >
            {t("routerRename")}
          </Button>
        )}
        {connected && !recovery.isDefault && (
          <Button
            disabled={busy}
            onClick={() =>
              void run(() =>
                api.routerUpdateConnection(id, { isDefault: true }),
              )
            }
          >
            {t("routerSetDefault")}
          </Button>
        )}
        <Button
          disabled={busy}
          onClick={() => void run().then(() => setChecks((count) => count + 1))}
        >
          {t("routerCheckStatus")}
        </Button>
        {connected && !hosted && !showSocket && (
          <Button disabled={busy} onClick={() => setSocketPath("")}>
            {t("routerChangeSocket")}
          </Button>
        )}
        {(!hosted || !pairing || status.pairingExpired) && (
          <Button
            variant="danger-outline"
            disabled={busy}
            onClick={() => void run(() => api.routerDisconnectConnection(id))}
          >
            {t(revoking ? "routerFinishDisconnect" : "routerDisconnectAction")}
          </Button>
        )}
      </div>
      {error && (
        <Banner tone="error" compact>
          {error}
        </Banner>
      )}
      {recovery.pendingCancellations > 0 && (
        <div className={styles.status}>
          <strong>
            {t("routerPendingCleanup", {
              count: recovery.pendingCancellations,
            })}
          </strong>
          <p>{t("routerPendingCleanupHelp")}</p>
          {connected && (
            <div className={styles.actions}>
              <Button
                disabled={busy}
                onClick={() =>
                  void run(() => api.routerRetryConnectionCancellations(id))
                }
              >
                {t("routerRetryCleanup")}
              </Button>
            </div>
          )}
        </div>
      )}
      {healthy && (
        <AgentAuthRouterPools connectionId={id} reloadToken={checks} />
      )}
    </section>
  );
}

function useHostedPairingStatus(
  id: string,
  recovery: AgentAuthRouterRecovery,
  busy: boolean,
  reload: Reload,
) {
  const [observation, setObservation] = useState<{
    baseline: AgentAuthRouterRecovery;
    status: AgentAuthRouterStatus;
  }>();
  const status =
    observation?.baseline === recovery ? observation.status : recovery;
  const { state, pairingExpired, connectionKind } = status;
  const expiresAt = status.pairing?.expiresAt;
  const interval = status.pairing?.interval ?? 5;
  const fallback = useRef<{ state: string; deadline: number }>(null);

  useEffect(() => {
    if (
      connectionKind !== "hosted" ||
      (state !== "pairing" && state !== "revocation-pending")
    ) {
      fallback.current = null;
      return;
    }
    if (busy || pairingExpired) return;
    if (fallback.current?.state !== state)
      fallback.current = { state, deadline: Date.now() + 10 * 60_000 };
    const deadline = expiresAt
      ? Date.parse(expiresAt)
      : fallback.current.deadline;
    const wait = Math.max(1, interval) * 1000;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (Date.now() + wait < deadline) timer = setTimeout(poll, wait);
    };
    const poll = async () => {
      if (Date.now() >= deadline) return;
      try {
        const result = await api.routerConnectionPairing(id);
        if (!active) return;
        if (result.state === "connected" || result.state === "disconnected") {
          announceConnectionChange();
          void reload();
          return;
        }
        setObservation({ baseline: recovery, status: result });
        if (result.pairingExpired) return;
      } catch {
        // A status check can retry while the server owns the pairing.
      }
      if (active) schedule();
    };
    schedule();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    id,
    recovery,
    state,
    pairingExpired,
    connectionKind,
    expiresAt,
    interval,
    busy,
    reload,
  ]);
  return status;
}
