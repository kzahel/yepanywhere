import type { DeliveredBySession } from "@yep-anywhere/shared/transcript/message";
import { Link, type To } from "react-router-dom";
import { usePublicShareContext } from "../../contexts/PublicShareContext";
import { usePublicShareDelegation } from "../../contexts/PublicShareDelegationContext";
import type { PromptSender } from "@yep-anywhere/shared/transcript/turnSender";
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
export function UserPromptSenderLink({ sender }: { sender: PromptSender }) {
  const share = usePublicShareContext();
  const delegation = usePublicShareDelegation();
  if ("memberKey" in sender) {
    if (!share || !delegation || sender.memberKey === delegation.currentKey)
      return null;
    const member = delegation.members.find(
      ({ key }) => key === sender.memberKey,
    );
    const to = member && delegation.memberLink(member.key);
    return member && to ? <SenderLink to={to} title={member.title} /> : null;
  }
  return share ? null : <PrivateSenderLink sender={sender} />;
}

/** Where another session opens; nothing where the reader may not open it. */
function useOtherSession(
  sessionRef: Pick<DeliveredBySession, "sessionId" | "projectId">,
) {
  const { principal, resolved } = useActingPrincipal();
  // Until the principal is known, a limited user looks like the superuser.
  const canSeeSender = resolved && !isLimitedPrincipal(principal);
  const basePath = useRemoteBasePath();
  const current = useOptionalSessionMetadata();
  const record = useSessionCollectionRecord(
    canSeeSender ? sessionRef.sessionId : null,
  );
  const sessionId = record?.id ?? sessionRef.sessionId;
  // A session in another project redirects from the current one, so the current
  // project still reaches a sender whose own project is unknown.
  const projectId =
    record?.projectId ?? sessionRef.projectId ?? current?.projectId;
  if (!canSeeSender || !projectId || sessionId === current?.sessionId)
    return null;
  return {
    record,
    to: `${basePath.replace(/\/$/, "")}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`,
  };
}

/** A session named in a message, as a link where the reader can open it. */
export function NamedSessionLink({
  sessionId,
  title,
}: {
  sessionId: string | undefined;
  title: string;
}) {
  const share = usePublicShareContext();
  return sessionId && !share ? (
    <PrivateSessionLink sessionId={sessionId} title={title} />
  ) : (
    title
  );
}

function PrivateSessionLink({
  sessionId,
  title,
}: {
  sessionId: string;
  title: string;
}) {
  const { t } = useI18n();
  const session = useOtherSession({ sessionId });
  if (!session) return title;
  return (
    <Link
      to={session.to}
      className={styles.namedSession}
      title={t("userPromptOpenSession", { title })}
    >
      {title}
    </Link>
  );
}

function PrivateSenderLink({ sender }: { sender: DeliveredBySession }) {
  const { t } = useI18n();
  const session = useOtherSession(sender);
  if (!session) return null;
  const title =
    session.record?.customTitle ||
    session.record?.title ||
    sender.title ||
    t("userPromptSenderFallback");
  return <SenderLink to={session.to} title={title} />;
}

function SenderLink({ to, title }: { to: To; title: string }) {
  const { t } = useI18n();
  return (
    <Link
      to={to}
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
