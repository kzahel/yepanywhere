import { useEffect, useState } from "react";
import type { AgentAuthRouterStatus } from "@yep-anywhere/shared";
import { api } from "../api/client";
import { hostedRouterApi } from "../api/hostedRouter";
import { subscribeSecond } from "../hooks/useRelativeNow";
import { useI18n } from "../i18n";
import { Button, buttonClassName } from "./ui/Button";
import { Field, TextInput } from "./ui/Field";
import styles from "./AgentAuthRouterControls.module.css";

export function HostedRouterControls({
  status,
  connectionId,
  busy,
  run,
}: {
  status: AgentAuthRouterStatus;
  connectionId?: string;
  busy: boolean;
  run: (action?: () => Promise<unknown>) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [url, setUrl] = useState(status.origin ?? "");
  const [name, setName] = useState(
    status.pairingName ?? status.defaultPairingName ?? "Yep Anywhere",
  );
  const [now, setNow] = useState(Date.now);
  const pairing = status.pairing;
  const expiresAt = pairing ? Date.parse(pairing.expiresAt) : 0;
  useEffect(() => {
    if (!expiresAt || status.pairingExpired) return;
    setNow(Date.now());
    const stop = subscribeSecond(() => {
      const current = Date.now();
      setNow(current);
      if (current >= expiresAt) stop();
    });
    return stop;
  }, [expiresAt, status.pairingExpired]);
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const expired = status.pairingExpired || (pairing && seconds === 0);
  const pairingUrl = connectionId && status.origin ? status.origin : url;
  if (status.state === "connected" || status.state === "revocation-pending")
    return status.state === "connected" ? null : (
      <p>{t("routerHostedCancelPending")}</p>
    );
  const cancelPairing = status.state === "pairing" &&
    !status.pairingExpired && (
      <Button
        disabled={busy}
        onClick={() =>
          void run(() =>
            connectionId
              ? api.routerCancelConnectionPairing(connectionId)
              : hostedRouterApi.cancel(),
          )
        }
      >
        {t("routerHostedCancel")}
      </Button>
    );
  return (
    <>
      {status.state !== "pairing" || expired ? (
        <>
          {expired && <p role="status">{t("routerHostedExpired")}</p>}
          <Field label={t("routerHostedUrl")}>
            <TextInput
              type="url"
              value={pairingUrl}
              readOnly={!!(connectionId && status.origin)}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://aar.example.com"
            />
          </Field>
          <Field label={t("routerHostedName")} hint={t("routerHostedNameHelp")}>
            <TextInput
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={120}
            />
          </Field>
          <div className={styles.actions}>
            <Button
              variant="primary"
              disabled={busy || !pairingUrl.trim() || !name.trim()}
              onClick={() =>
                void run(() =>
                  connectionId
                    ? api.routerConnectHosted({
                        url: pairingUrl.trim(),
                        name: name.trim(),
                      })
                    : hostedRouterApi.connect(pairingUrl.trim(), name.trim()),
                )
              }
            >
              {expired ? t("routerHostedNewCode") : t("routerHostedConnect")}
            </Button>
            {cancelPairing}
          </div>
        </>
      ) : (
        <div className={styles.status}>
          {pairing ? (
            <>
              <strong className={styles.pairingCode}>{pairing.userCode}</strong>
              <p>{t("routerHostedInstructions")}</p>
              <a
                className={buttonClassName({ variant: "secondary" })}
                href={pairing.verificationUri}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("routerHostedDashboard")}
              </a>
              <p className={styles.muted}>
                {t("routerHostedExpiry", {
                  time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
                })}
              </p>
            </>
          ) : (
            <p>{t("routerHostedPreparing")}</p>
          )}
          {cancelPairing}
        </div>
      )}
    </>
  );
}
