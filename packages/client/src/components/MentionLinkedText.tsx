import { useContext, useMemo } from "react";
import { BossSessionLinksContext } from "../contexts/BossSessionLinksContext";
import { matchBossSessionLinks } from "../lib/bossSessionLinks";
import { BossSessionText } from "./BossSessionText";
import { IssueMentionLinksContext, IssueMentionText } from "./IssueMentionText";
import { LinkifiedText } from "./ui/LinkifiedText";

/**
 * Plain text with its URLs, known issues and, in a boss session, the ids of
 * sessions under it linked. An ancestor must carry `useBossSessionLinkEvents`.
 */
export function MentionLinkedText({ text }: { text: string }) {
  return (
    <LinkifiedText
      text={text}
      renderText={(plain) => (
        <IssueMentionText
          text={plain}
          renderText={(rest) => <BossSessionText text={rest} />}
        />
      )}
    />
  );
}

/** Click, hover and right-click on the session links inside one element. */
export function useBossSessionLinkEvents() {
  const boss = useContext(BossSessionLinksContext);
  return useMemo(
    () =>
      boss
        ? {
            onClick: boss.onClick,
            onContextMenu: boss.onContextMenu,
            onPointerOver: boss.onPointerOver,
          }
        : {},
    [boss],
  );
}

/** What a text names that `MentionLinkedText` would link, URLs aside. */
export function useMentionsIn(): (text: string) => string[] {
  const issues = useContext(IssueMentionLinksContext);
  const sessions = useContext(BossSessionLinksContext)?.links;
  return (text) => [
    ...(issues ? [...text.matchAll(issues.pattern)].map(([key]) => key) : []),
    ...(sessions
      ? matchBossSessionLinks(text, sessions).map(({ link }) => link.sessionId)
      : []),
  ];
}
