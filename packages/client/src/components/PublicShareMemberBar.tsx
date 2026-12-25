import {
  PUBLIC_SHARE_ROOT_MEMBER_KEY,
  type PublicShareDelegationMember,
  type PublicShareMemberState,
} from "@yep-anywhere/shared";
import { type CSSProperties, useMemo } from "react";
import { Link, type To, useHref, useNavigate } from "react-router-dom";
import { useI18n } from "../i18n";
import {
  outlineShareMembers,
  shareMemberParent,
} from "../lib/publicShareDelegation";
import styles from "./PublicShareMemberBar.module.css";
import { Badge, type BadgeTone } from "./ui/Badge";
import { Button, buttonClassName } from "./ui/Button";
import { Menu, MenuLinkItem, useMenuTrigger } from "./ui/Menu";

const STATE_LABELS = {
  working: "publicShareMemberWorking",
  idle: "publicShareMemberIdle",
  waiting: "publicShareMemberWaiting",
  stopped: "publicShareMemberStopped",
  unknown: "publicShareMemberUnknown",
} as const satisfies Record<PublicShareMemberState, string>;

const STATE_TONES: Partial<Record<PublicShareMemberState, BadgeTone>> = {
  working: "accent",
  waiting: "warning",
};

const KIND_LABELS = {
  root: "publicShareMemberRoot",
  worker: "publicShareMemberWorker",
  subagent: "publicShareMemberSubagent",
} as const satisfies Record<PublicShareDelegationMember["kind"], string>;

/** A state is only as recent as the connection that reported it. */
function useStateLabel(stale: boolean) {
  const { t } = useI18n();
  return (state: PublicShareMemberState) => {
    const label = t(STATE_LABELS[state]);
    return stale ? t("publicShareMemberLastKnown", { state: label }) : label;
  };
}

function captureTime(iso: string | undefined): string | null {
  const captured = new Date(iso ?? "");
  return Number.isNaN(captured.getTime())
    ? null
    : captured.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

function MemberMenuItem({
  member,
  depth,
  current,
  stale,
  to,
}: {
  member: PublicShareDelegationMember;
  depth: number;
  current: boolean;
  stale: boolean;
  to: To;
}) {
  const { t } = useI18n();
  const stateLabel = useStateLabel(stale);
  const navigate = useNavigate();
  const captured = captureTime(member.capturedAt);
  const facts = [
    t(KIND_LABELS[member.kind]),
    member.projectName,
    captured
      ? t("publicShareMemberCaptured", { time: captured })
      : member.state && stateLabel(member.state),
  ].filter(Boolean);
  return (
    <MenuLinkItem
      href={useHref(to)}
      className={styles.menuItem}
      style={{ "--member-depth": Math.min(depth, 4) } as CSSProperties}
      aria-current={current ? "page" : undefined}
      // Every row keeps the marker's width, so only depth indents a title.
      icon={<span>{current ? "●" : null}</span>}
      description={facts.join(" · ")}
      onNavigate={(event) => {
        event.preventDefault();
        if (!current) void navigate(to);
      }}
    >
      {member.title || t("publicShareUntitled")}
    </MenuLinkItem>
  );
}

/** Which included session is on screen, how it is doing, and the way to the
 * others and back. */
export function PublicShareMemberBar({
  members,
  currentKey,
  memberLink,
  stale,
}: {
  members: readonly PublicShareDelegationMember[];
  currentKey: string;
  memberLink: (key: string) => To | null;
  /** The states shown may have changed since; the connection is down. */
  stale: boolean;
}) {
  const { t } = useI18n();
  const stateLabel = useStateLabel(stale);
  const menu = useMenuTrigger();
  const rows = useMemo(() => outlineShareMembers(members), [members]);
  const current = members.find(({ key }) => key === currentKey);
  const parent = shareMemberParent(members, currentKey);
  const parentLink = parent && memberLink(parent.key);
  const others = members.filter(
    ({ key }) => key !== PUBLIC_SHARE_ROOT_MEMBER_KEY,
  );
  const atRoot = currentKey === PUBLIC_SHARE_ROOT_MEMBER_KEY;
  // From the root, the reader wants to know which handoff needs a look.
  const summaries = atRoot
    ? (["waiting", "working"] as const).flatMap((state) => {
        const count = others.filter((member) => member.state === state).length;
        return count > 0 ? [{ state, count }] : [];
      })
    : [];
  return (
    <nav className={styles.bar} aria-label={t("publicShareMembersLabel")}>
      {parent && parentLink && (
        <Link
          to={parentLink}
          className={buttonClassName({
            variant: "ghost",
            size: "small",
            className: styles.back,
          })}
          aria-label={t("publicShareMemberBack", { title: parent.title })}
        >
          <span aria-hidden="true">←</span>
          <span className={styles.backTitle}>{parent.title}</span>
        </Link>
      )}
      <Button
        {...menu.triggerProps}
        size="small"
        variant="outline"
        className={styles.trigger}
      >
        <span className={styles.triggerTitle}>
          {atRoot
            ? t("publicShareMembersCount", { count: others.length })
            : current?.title || t("publicShareUntitled")}
        </span>
        <span aria-hidden="true">▾</span>
      </Button>
      <span className={styles.states} role="status">
        {!atRoot && current?.state && (
          <Badge
            size="small"
            tone={stale ? "neutral" : (STATE_TONES[current.state] ?? "neutral")}
          >
            {stateLabel(current.state)}
          </Badge>
        )}
        {summaries.map(({ state, count }) => (
          <Badge
            key={state}
            size="small"
            tone={stale ? "neutral" : STATE_TONES[state]}
          >
            {`${count} · ${stateLabel(state)}`}
          </Badge>
        ))}
      </span>
      <Menu
        open={menu.open}
        onClose={menu.close}
        anchorRef={menu.anchorRef}
        maxHeight="min(70vh, 480px)"
        aria-label={t("publicShareMembersLabel")}
      >
        {rows.map(({ member, depth }) => {
          const to = memberLink(member.key);
          return to ? (
            <MemberMenuItem
              key={member.key}
              member={member}
              depth={depth}
              current={member.key === currentKey}
              stale={stale}
              to={to}
            />
          ) : null;
        })}
      </Menu>
    </nav>
  );
}
