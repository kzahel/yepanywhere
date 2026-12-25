import type { NavigateFunction } from "react-router-dom";
import { api } from "../api/client";
import { Button } from "../components/ui/Button";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import pageStyles from "../layouts/PageLayout.module.css";
import styles from "./SessionPage.module.css";

export function isSessionNotFoundError(error: Error): boolean {
  const errorStatus =
    typeof (error as { status?: unknown }).status === "number"
      ? (error as { status?: number }).status
      : undefined;
  return (
    error.message?.includes("Session not found") ||
    error.message?.includes("not found") ||
    errorStatus === 404
  );
}

/** Shown in place of a session the server does not have. */
export function SessionNotFound({
  actualSessionId,
  projectId,
  basePath,
  navigate,
}: {
  actualSessionId: string;
  projectId: string;
  basePath: string;
  navigate: NavigateFunction;
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  return (
    <div
      className={pageStyles.error}
      data-error
      style={{ maxWidth: 520, margin: "40px auto" }}
    >
      <h2 style={{ marginTop: 0 }}>{t("sessionNotFoundTitle")}</h2>
      <p style={{ color: "#666" }}>{t("sessionNotFoundDescription")}</p>
      <div
        style={{
          display: "flex",
          gap: 12,
          marginTop: 16,
          flexWrap: "wrap",
        }}
      >
        <Button
          onClick={async () => {
            try {
              await api.updateSessionMetadata(actualSessionId, {
                archived: true,
              });
              showToast("Archived and hidden from lists.", "success");
              void navigate(`${basePath}/sessions?project=${projectId}`, {
                replace: true,
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              showToast(`Failed to archive: ${message}`, "error");
            }
          }}
        >
          {t("sessionNotFoundArchive")}
        </Button>
        <Button onClick={() => window.history.back()}>
          {t("sessionNotFoundGoBack")}
        </Button>
      </div>
      <p className={styles.notFoundSessionId}>
        {t("sessionNotFoundSessionId")} <code>{actualSessionId}</code>
      </p>
    </div>
  );
}
