import type { DeliveredBySession } from "@yep-anywhere/shared/transcript/message";
import { Link } from "react-router-dom";
import { useOptionalSessionMetadata } from "../../contexts/SessionMetadataContext";
import {
  isLimitedPrincipal,
  useActingPrincipal,
} from "../../hooks/useActingPrincipal";
import { useRemoteBasePath } from "../../hooks/useRemoteBasePath";
import { useI18n } from "../../i18n";
import { useSessionCollectionRecord } from "../../lib/clientSummaryStore";
import styles from "./UserPromptSenderLink.module.css";

/** Links a cross-session user turn back to the session that sent it. */
export function UserPromptSenderLink({
  sender,
}: {
  sender: DeliveredBySession;
}) {
  const { t } = useI18n();
  const { principal, resolved } = useActingPrincipal();
  // Until the principal is known, a limited user looks like the superuser.
  const canSeeSender = resolved && !isLimitedPrincipal(principal);
  const basePath = useRemoteBasePath();
  const current = useOptionalSessionMetadata();
  const record = useSessionCollectionRecord(
    canSeeSender ? sender.sessionId : null,
  );
  const sessionId = record?.id ?? sender.sessionId;
  // A session in another project redirects from the current one, so the current
  // project still reaches a sender whose own project is unknown.
  const projectId = record?.projectId ?? sender.projectId ?? current?.projectId;
  if (!canSeeSender || !projectId || sessionId === current?.sessionId)
    return null;

  const title =
    record?.customTitle ||
    record?.title ||
    sender.title ||
    t("userPromptSenderFallback");
  return (
    <Link
      to={`${basePath.replace(/\/$/, "")}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`}
      className={styles.senderLink}
      title={title}
      data-user-prompt-sender
    >
      <span aria-hidden="true">↩</span>
      <span className={styles.label}>{t("userPromptSenderLabel")}</span>
      <span className={styles.title}>{title}</span>
    </Link>
  );
}
