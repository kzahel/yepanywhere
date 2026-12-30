import { type ReactNode, useContext } from "react";
import { BossSessionLinksContext } from "../contexts/BossSessionLinksContext";
import {
  BOSS_SESSION_LINK_ATTRIBUTE,
  matchBossSessionLinks,
} from "../lib/bossSessionLinks";
import styles from "./ui/LinkifiedText.module.css";

/** Plain boss prose with the same session links its rendered form has. */
export function BossSessionText({ text }: { text: string }) {
  const links = useContext(BossSessionLinksContext)?.links;
  const matches = links ? matchBossSessionLinks(text, links) : [];
  if (!matches.length) return <>{text}</>;
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of matches) {
    parts.push(
      text.slice(end, match.index),
      <a
        key={match.index}
        className={styles.link}
        href={match.link.href}
        {...{ [BOSS_SESSION_LINK_ATTRIBUTE]: match.link.sessionId }}
      >
        {match.text}
      </a>,
    );
    end = match.index + match.text.length;
  }
  parts.push(text.slice(end));
  return <>{parts}</>;
}
