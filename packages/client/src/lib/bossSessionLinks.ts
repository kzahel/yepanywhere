import type { ProjectBossMember } from "@yep-anywhere/shared";
import type { DraftControls } from "../hooks/useDraftPersistence";

/** A session a boss can name in its prose by part of its id. */
export interface BossSessionLink {
  sessionId: string;
  projectId: string;
  title?: string;
  /** A browser address, for the parts of a link the browser handles. */
  href: string;
  /** The same address for the router. */
  path: string;
}

export interface BossSessionLinks {
  /** The one session whose id contains this text. */
  find(text: string): BossSessionLink | undefined;
}

/** Marks a link to a session under the boss; its value is the session id. */
export const BOSS_SESSION_LINK_ATTRIBUTE = "data-boss-session-link";

const MIN_ID_LENGTH = 8;
/** Whole words as long as part of an id; not pieces of a path or address. */
const CANDIDATE =
  /(?<![\w./@#=-])[A-Za-z0-9][\w-]{6,}[A-Za-z0-9](?![\w/@-]|\.\w)/g;

/** Null when nothing is under the boss, so ordinary prose is not searched. */
export function createBossSessionLinks(
  members: readonly ProjectBossMember[],
  addressOf: (
    projectId: string,
    sessionId: string,
  ) => Pick<BossSessionLink, "href" | "path">,
): BossSessionLinks | null {
  if (!members.length) return null;
  const links = members.map((member) => {
    const projectId = member.sessionProjectId ?? member.projectId;
    return {
      sessionId: member.sessionId,
      projectId,
      title: member.title,
      ...addressOf(projectId, member.sessionId),
    };
  });
  // Streaming asks about the same words many times.
  const known = new Map<string, BossSessionLink | undefined>();
  return {
    find(text) {
      if (text.length < MIN_ID_LENGTH) return undefined;
      if (known.has(text)) return known.get(text);
      const matches = links.filter(({ sessionId }) => sessionId.includes(text));
      const link = matches.length === 1 ? matches[0] : undefined;
      if (known.size > 5000) known.clear();
      known.set(text, link);
      return link;
    },
  };
}

export function matchBossSessionLinks(
  text: string,
  links: BossSessionLinks,
): { index: number; text: string; link: BossSessionLink }[] {
  const matches = [];
  for (const match of text.matchAll(CANDIDATE)) {
    const link = links.find(match[0]);
    if (link) matches.push({ index: match.index, text: match[0], link });
  }
  return matches;
}

/** Links session ids in a rendered fragment, inline code included. */
export function annotateBossSessionLinksHtml(
  html: string,
  links: BossSessionLinks | null,
): string {
  if (
    !links ||
    typeof document === "undefined" ||
    !matchBossSessionLinks(html.replace(/<[^>]*>/g, " "), links).length
  )
    return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  const walker = document.createTreeWalker(
    template.content,
    NodeFilter.SHOW_TEXT,
  );
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (
      !node.parentElement?.closest(
        "a, pre, button, script, style, textarea, .katex",
      )
    )
      nodes.push(node);
  }
  let changed = false;
  for (const node of nodes) {
    for (const { index, text, link } of matchBossSessionLinks(
      node.data,
      links,
    ).reverse()) {
      node.splitText(index + text.length);
      const mention = node.splitText(index);
      const anchor = document.createElement("a");
      anchor.setAttribute("href", link.href);
      anchor.setAttribute(BOSS_SESSION_LINK_ATTRIBUTE, link.sessionId);
      anchor.textContent = mention.data;
      mention.replaceWith(anchor);
      changed = true;
    }
  }
  return changed ? template.innerHTML : html;
}

/**
 * Puts a session reference where the composer's caret is, or at the end of a
 * draft whose field has not been used, with a space where it would touch text.
 */
export function insertSessionReference(
  controls: Pick<
    DraftControls,
    | "getDraft"
    | "setDraft"
    | "replaceDraftRangeUndoably"
    | "getSelectionRange"
    | "isFocused"
  >,
  reference: string,
): number {
  const draft = controls.getDraft();
  const selection = controls.getSelectionRange?.();
  const untouched =
    !selection || (selection.end === 0 && !controls.isFocused?.());
  const start = untouched ? draft.length : selection.start;
  const end = untouched ? draft.length : selection.end;
  const before = /[^\s([{"'`]$/.test(draft.slice(0, start)) ? " " : "";
  const after = /^[^\s)\]}"'`.,;:!?]/.test(draft.slice(end)) ? " " : "";
  const text = `${before}${reference}${after}`;
  if (controls.replaceDraftRangeUndoably?.(start, end, text) == null)
    controls.setDraft(`${draft.slice(0, start)}${text}${draft.slice(end)}`);
  return start + before.length + reference.length;
}
