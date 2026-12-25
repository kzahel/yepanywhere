import { hostedRouterApi } from "../api/hostedRouter";
import { MultiRouterSettings } from "./MultiRouterSettings";
import { HostedRouterControls } from "./HostedRouterControls";
import { SegmentedControl } from "./ui/SegmentedControl";
import { RouterDashboardShortcut } from "./RouterDashboardShortcut";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  SERVER_CAPABILITIES,
  serverHasCapability,
  type AgentAuthRouterRecovery,
  type AgentAuthRouterStatus,
} from "@yep-anywhere/shared";
import { useClientSummarySourceKey } from "../lib/clientSummaryStore";
import { api } from "../api/client";
import { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { SettingsPanel } from "../pages/settings/SettingsPanel";
import styles from "./AgentAuthRouterControls.module.css";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";
import { Field, TextInput } from "./ui/Field";

type Account = Awaited<
  ReturnType<typeof api.routerAccounts>
>["accounts"][number];
type AccountUsage = Awaited<ReturnType<typeof api.routerQuotas>>;
const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

export function AgentAuthRouterSettings() {
  const source = useClientSummarySourceKey();
  return <RouterSettingsForSource key={source} />;
}
function RouterSettingsForSource() {
  const { version } = useVersion();
  const supportsMulti = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterMulti.name,
  );
  return supportsMulti ? (
    <MultiRouterSettings />
  ) : (
    <SingleRouterSettings version={version} />
  );
}

/** What the connection is doing now, with whatever explains or qualifies it. */
function RouterStatusSummary({
  status,
  recovery,
  supportsRecovery,
  hosted,
  loaded,
  busy,
}: {
  status: AgentAuthRouterStatus;
  recovery: AgentAuthRouterRecovery | null;
  supportsRecovery: boolean;
  hosted: boolean;
  loaded: boolean;
  busy: boolean;
}) {
  const { t } = useI18n();
  const state = status.state;
  const stateLabel =
    state === "connected"
      ? status.connectionKind === "hosted"
        ? t("routerHostedConnected", { host: status.host ?? "" })
        : t("routerConnected")
      : state === "pairing"
        ? t(hosted ? "routerHostedWaiting" : "routerPairing")
        : state === "revocation-pending"
          ? t("routerRevocationPending")
          : t("routerDisconnected");
  const checkedAt = recovery?.checkedAt
    ? new Date(recovery.checkedAt).toLocaleTimeString()
    : null;
  return (
    <div className={styles.status} role="status">
      <strong>
        {!loaded
          ? t(busy ? "routerChecking" : "routerStatusUnknown")
          : stateLabel}
      </strong>
      {status.pairingIssue && <p>{status.pairingIssue.message}</p>}
      {recovery?.issue && (
        <p>
          {state === "revocation-pending" &&
          recovery.issue.code === "unavailable"
            ? t("routerNotReachable")
            : recovery.issue.message}
        </p>
      )}
      {recovery?.reachable === true &&
        !recovery.issue &&
        state === "connected" && (
          <p>{t("routerReadyAt", { time: checkedAt ?? "" })}</p>
        )}
      {state !== "disconnected" && status.customSocket !== undefined && (
        <p className={styles.muted}>
          {status.customSocket ? (
            t("routerSocketCustom")
          ) : (
            <>
              {t("routerSocketDefault")}{" "}
              <code className={styles.path}>
                ~/.agent-auth-router/control.sock
              </code>
            </>
          )}
        </p>
      )}
      {!supportsRecovery && state === "connected" && (
        <p>{t("routerLegacyStatus")}</p>
      )}
      {state === "revocation-pending" && (
        <p>
          {t(hosted ? "routerHostedRevocationHelp" : "routerRevocationHelp")}
        </p>
      )}
      {state === "pairing" && !hosted && <p>{t("routerPairingHelp")}</p>}
      {loaded && state === "disconnected" && (
        <p>{t("routerDisconnectedHelp")}</p>
      )}
    </div>
  );
}

/** One account of a router too old for pools, with its last usage reading. */
function DirectRouterAccount({
  account,
  usage,
  disabled,
  onRefreshUsage,
}: {
  account: Account;
  usage: AccountUsage | undefined;
  disabled: boolean;
  onRefreshUsage: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.account}>
      <strong>
        {account.provider} · {account.id}
      </strong>
      {!account.enabled && <p>{t("routerAccountDisabled")}</p>}
      <span>{t("routerRenewal", { state: account.renewal })}</span>
      <Button disabled={disabled} onClick={onRefreshUsage}>
        {t("routerRefreshUsage")}
      </Button>
      {usage && (
        <div>
          <p>
            {t("routerUsageObserved", {
              time: new Date(usage.observedAt).toLocaleString(),
            })}
          </p>
          {usage.status === "ok"
            ? usage.windows.map((window) => (
                <div key={window.bucket}>
                  {window.bucket}:{" "}
                  {window.remainingPercent === null
                    ? "?"
                    : `${window.remainingPercent}%`}{" "}
                  {t("routerRemaining")}{" "}
                  {window.resetsAt
                    ? new Date(window.resetsAt).toLocaleString()
                    : ""}
                </div>
              ))
            : t("routerUsageUnavailable")}
        </div>
      )}
    </div>
  );
}

function SingleRouterSettings({
  version,
}: {
  version: ReturnType<typeof useVersion>["version"];
}) {
  const { t } = useI18n();
  const supportsHosted = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterHosted.name,
  );
  const [connectionChoice, setConnectionChoice] = useState<
    "local" | "hosted" | null
  >(null);
  const supportsPools = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterPools.name,
  );
  const supportsRecovery = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterRecovery.name,
  );
  const [status, setStatus] = useState<AgentAuthRouterStatus>({
    state: "disconnected",
    routerId: null,
  });
  const [recovery, setRecovery] = useState<AgentAuthRouterRecovery | null>(
    null,
  );
  const [path, setPath] = useState("");
  const [editingSocket, setEditingSocket] = useState(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [usage, setUsage] = useState<Record<string, AccountUsage>>({});
  // Invalidate requests on unmount/source changes and before each new action.
  // A response from the previous source must not start a request on the next one.
  const request = useRef(0);
  const read = useCallback(
    async (id: number) => {
      if (supportsRecovery) {
        const result = await api.routerRecovery();
        if (request.current !== id) return;
        setStatus(result);
        setRecovery(result);
        setAccounts(result.accounts);
      } else {
        const result = await api.routerStatus();
        if (request.current !== id) return;
        setStatus(result);
        setRecovery(null);
        setAccounts([]);
        if (result.state === "connected") {
          const list = await api.routerAccounts();
          if (request.current !== id) return;
          setAccounts(list.accounts);
        }
      }
      setLoaded(true);
    },
    [supportsRecovery],
  );
  const run = useCallback(
    async (action?: (id: number) => Promise<unknown>) => {
      const id = ++request.current;
      setBusy(true);
      setError("");
      try {
        if (action) {
          await action(id);
          if (request.current !== id) return;
          window.dispatchEvent(new Event("router-connection-changed"));
        }
        if (request.current === id) await read(id);
      } catch (failure) {
        if (request.current !== id) return;
        setError(errorMessage(failure, t("routerUnavailable")));
        setAccounts([]);
        setRecovery(null);
        // A failed disconnect can still have durably changed local state.
        if (action) await read(id).catch(() => {});
      } finally {
        if (request.current === id) setBusy(false);
      }
    },
    [read, t],
  );
  useEffect(() => {
    void run();
    return () => {
      request.current++;
    };
  }, [run]);
  useEffect(() => {
    if (
      !supportsHosted ||
      status.connectionKind !== "hosted" ||
      !["pairing", "revocation-pending"].includes(status.state) ||
      status.pairingExpired
    )
      return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await api.routerStatus();
        if (!active) return;
        setStatus(result);
        if (result.state === "connected" || result.state === "disconnected") {
          void run();
          return;
        }
      } catch {
        /* The server keeps waiting; Check status reports connection failures. */
      }
      if (active)
        timer = setTimeout(poll, (status.pairing?.interval ?? 5) * 1000);
    };
    timer = setTimeout(poll, (status.pairing?.interval ?? 5) * 1000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    supportsHosted,
    status.connectionKind,
    status.state,
    status.pairingExpired,
    status.pairing?.interval,
    run,
  ]);
  const state = status.state;
  const connectionKind =
    state !== "disconnected"
      ? (status.connectionKind ?? "local")
      : (connectionChoice ?? status.connectionKind ?? "local");
  const hosted = supportsHosted && connectionKind === "hosted";
  const pending = recovery?.pendingCancellations ?? 0;
  const canReadAccounts = state === "connected" && !recovery?.issue && !error;
  const healthy = canReadAccounts && recovery?.reachable !== false;
  // A healthy pairing needs no socket choice; show it on trouble or request.
  const showSocket =
    !hosted &&
    state !== "revocation-pending" &&
    (state === "disconnected" || !healthy || editingSocket);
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
        t("routerSocket"),
        t("routerCheckStatus"),
        ...(supportsHosted
          ? [t("routerHostedUrl"), t("routerConnectionKind")]
          : []),
        ...(supportsPools ? [t("routerPoolsTitle")] : []),
      ]}
      busy={busy}
    >
      <RouterDashboardShortcut />
      <RouterStatusSummary
        status={status}
        recovery={recovery}
        supportsRecovery={supportsRecovery}
        hosted={hosted}
        loaded={loaded}
        busy={busy}
      />
      {supportsHosted && state === "disconnected" && (
        <SegmentedControl
          aria-label={t("routerConnectionKind")}
          value={connectionKind}
          onChange={setConnectionChoice}
          options={[
            { value: "local", label: t("routerLocal") },
            { value: "hosted", label: t("routerHosted") },
          ]}
        />
      )}
      {hosted && loaded && (
        <HostedRouterControls
          key={status.origin ?? "new"}
          status={status}
          busy={busy}
          run={run}
        />
      )}
      {showSocket && (
        <Field label={t("routerSocket")}>
          <TextInput
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder={
              state === "disconnected"
                ? t("routerDefaultSocket")
                : t("routerSavedSocket")
            }
          />
        </Field>
      )}
      <div className={styles.actions}>
        {showSocket && (
          <Button
            variant="primary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await api.routerConnect(path || undefined);
                setEditingSocket(false);
              })
            }
          >
            {state === "disconnected"
              ? t("routerConnect")
              : t("routerRetryConnection")}
          </Button>
        )}
        {hosted && recovery?.issue?.code === "revoked" && (
          <Button
            variant="primary"
            disabled={busy}
            onClick={() =>
              void run(async (id) => {
                await api.routerDisconnect();
                if (request.current === id && status.origin)
                  await hostedRouterApi.connect(
                    status.origin,
                    status.pairingName ??
                      status.defaultPairingName ??
                      "Yep Anywhere",
                  );
              })
            }
          >
            {t("routerHostedPairAgain")}
          </Button>
        )}
        <Button
          disabled={busy}
          onClick={() =>
            void run(
              status.pairingIssue || status.pairingExpired
                ? () => hostedRouterApi.pairing()
                : undefined,
            )
          }
        >
          {busy && loaded ? t("routerCheckingShort") : t("routerCheckStatus")}
        </Button>
        {!hosted && !showSocket && state === "connected" && (
          <Button disabled={busy} onClick={() => setEditingSocket(true)}>
            {t("routerChangeSocket")}
          </Button>
        )}
        {state !== "disconnected" &&
          !(hosted && state === "pairing" && !status.pairingExpired) && (
            <Button
              variant="danger-outline"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.routerDisconnect();
                  setUsage({});
                })
              }
            >
              {state === "revocation-pending"
                ? t("routerFinishDisconnect")
                : t("routerDisconnectAction")}
            </Button>
          )}
      </div>
      {error && error !== recovery?.issue?.message && (
        <Banner tone="error" compact>
          {error}
        </Banner>
      )}
      {pending > 0 && (
        <div className={styles.status}>
          <strong>{t("routerPendingCleanup", { count: pending })}</strong>
          <p>{t("routerPendingCleanupHelp")}</p>
          {state === "connected" && (
            <Button
              disabled={busy}
              onClick={() => void run(() => api.routerRetryCancellations())}
            >
              {t("routerRetryCleanup")}
            </Button>
          )}
        </div>
      )}
      {canReadAccounts && accounts.length === 0 && loaded && (
        <p>{t("routerNoAccounts")}</p>
      )}
      {!supportsPools &&
        accounts.map((account) => (
          <DirectRouterAccount
            key={account.id}
            account={account}
            usage={usage[account.id]}
            disabled={busy || !account.enabled || !canReadAccounts}
            onRefreshUsage={() =>
              void run(async (id) => {
                const snapshot = await api.routerQuotas(account.id);
                if (request.current === id)
                  setUsage((old) => ({ ...old, [account.id]: snapshot }));
              })
            }
          />
        ))}
    </SettingsPanel>
  );
}
