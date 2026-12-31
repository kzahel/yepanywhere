import {
  BARE_CHANGE_NUMBER,
  canonicalJiraCloudBrowseUrl,
  type IssueItem,
} from "@yep-anywhere/shared/issues";

export interface IssueMentionLinks {
  destinations: ReadonlyMap<string, string>;
  pattern: RegExp;
}

/** Resolve issue mentions only when this session supplies one destination. */
export function createIssueMentionLinks(
  items: readonly Pick<IssueItem, "key" | "url" | "provider">[],
): IssueMentionLinks | null {
  const candidates = new Map<string, string | null>();
  const add = (key: string, url: string) => {
    candidates.set(
      key,
      candidates.has(key) && candidates.get(key) !== url ? null : url,
    );
  };
  const bareNumber = new RegExp(`^${BARE_CHANGE_NUMBER.digits}$`);
  for (const item of items) {
    if (!item.url || !/^https?:\/\//i.test(item.url)) continue;
    const url =
      item.provider === "jira"
        ? canonicalJiraCloudBrowseUrl(item.url)
        : item.url;
    add(item.key, url);
    if (item.provider === "github") {
      const match = item.key.match(/^[^/]+\/([^#]+)(#[1-9]\d*)$/);
      if (match) {
        add(`${match[1]}${match[2]}`, url);
        add(match[2]!, url);
      }
    }
    if (item.provider === "gerrit") {
      // `group/project#43371` is also written `project#43371`, `#43371` and,
      // most often, `43371`. A short number alone could be anything.
      const [, name, number] =
        item.key.match(/^(?:.*\/)?([^/]+)#([1-9]\d*)$/) ?? [];
      if (name && number) {
        if (`${name}#${number}` !== item.key) add(`${name}#${number}`, url);
        if (bareNumber.test(number)) {
          add(`#${number}`, url);
          add(number, url);
        }
      }
    }
  }
  const destinations = new Map<string, string>();
  for (const [key, url] of candidates) {
    if (url) destinations.set(key, url);
  }
  if (!destinations.size) return null;
  const alternatives = [...destinations.keys()]
    .filter((key) => !bareNumber.test(key))
    .sort((a, b) => b.length - a.length)
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const numbers = [...destinations.keys()].filter((key) =>
    bareNumber.test(key),
  );
  const sources = [
    ...(alternatives.length
      ? [`(?<![\\w/.-])(?:${alternatives.join("|")})(?![\\w/-])`]
      : []),
    ...(numbers.length
      ? [
          `${BARE_CHANGE_NUMBER.before}(?:${numbers.join("|")})${BARE_CHANGE_NUMBER.after}`,
        ]
      : []),
  ];
  return {
    destinations,
    pattern: new RegExp(sources.join("|"), "g"),
  };
}

/** Decorate prose in a detached rendered fragment, leaving links/code intact. */
export function annotateIssueMentionsHtml(
  html: string,
  links: IssueMentionLinks | null,
): string {
  if (
    !links ||
    typeof document === "undefined" ||
    html.search(links.pattern) < 0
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
        "a, code, pre, button, script, style, textarea, .katex",
      )
    )
      nodes.push(node);
  }
  let changed = false;
  for (const node of nodes) {
    const matches = [...node.data.matchAll(links.pattern)];
    for (const match of matches.reverse()) {
      const start = match.index;
      node.splitText(start + match[0].length);
      const mention = node.splitText(start);
      const anchor = document.createElement("a");
      anchor.href = links.destinations.get(match[0])!;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = mention.data;
      mention.replaceWith(anchor);
      changed = true;
    }
  }
  return changed ? template.innerHTML : html;
}
