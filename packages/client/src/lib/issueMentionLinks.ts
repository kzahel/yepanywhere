import {
  BARE_CHANGE_NUMBER,
  canonicalJiraCloudBrowseUrl,
  type IssueItem,
} from "@yep-anywhere/shared/issues";

export interface IssueMentionLinks {
  /** Where a match of `pattern` leads. */
  destination(mention: string): string | undefined;
  pattern: RegExp;
}

/**
 * Resolve issue mentions only when this session supplies one destination. A
 * link to one item also teaches its repository or Gerrit project, so another
 * `repo#43` links on its first mention.
 */
export function createIssueMentionLinks(
  items: readonly Pick<IssueItem, "key" | "url" | "provider">[],
): IssueMentionLinks | null {
  const candidates = new Map<string, string | null>();
  const sites = new Map<string, string | null>();
  const learn = (
    into: Map<string, string | null>,
    key: string,
    url: string,
  ) => {
    into.set(key, into.has(key) && into.get(key) !== url ? null : url);
  };
  const add = (key: string, url: string) => learn(candidates, key, url);
  const addSite = (key: string, url: string) => {
    const name = key.slice(0, key.lastIndexOf("#"));
    // GitHub redirects an `issues` URL to the pull request of that number.
    const base = url.replace(/\d+$/, "").replace(/\/pull\/$/, "/issues/");
    for (const alias of new Set([name, name.slice(name.lastIndexOf("/") + 1)]))
      if (alias) learn(sites, alias, base);
  };
  const numbers: string[] = [];
  const bareNumber = new RegExp(`^${BARE_CHANGE_NUMBER.digits}$`);
  for (const item of items) {
    if (!item.url || !/^https?:\/\//i.test(item.url)) continue;
    const url =
      item.provider === "jira"
        ? canonicalJiraCloudBrowseUrl(item.url)
        : item.url;
    add(item.key, url);
    if (item.provider === "github" || item.provider === "gerrit")
      addSite(item.key, url);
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
          numbers.push(number, `#${number}`);
        }
      }
    }
  }
  const destinations = new Map<string, string>();
  for (const [key, url] of candidates) {
    if (url) destinations.set(key, url);
  }
  if (!destinations.size) return null;
  const anyOf = (texts: Iterable<string>) =>
    [...texts]
      .sort((a, b) => b.length - a.length)
      .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
  const bare = new Set(numbers.filter((number) => destinations.has(number)));
  const keys = [...destinations.keys()].filter((key) => !bare.has(key));
  const names = [...sites].flatMap(([name, base]) => (base ? [name] : []));
  const named = [
    ...(keys.length ? [anyOf(keys)] : []),
    ...(names.length ? [`(?:${anyOf(names)})#[1-9]\\d*`] : []),
  ].join("|");
  const sources = [
    ...(named ? [`(?<![\\w/.-])(?:${named})(?![\\w/-])`] : []),
    ...(bare.size
      ? [
          `${BARE_CHANGE_NUMBER.before}(?:${anyOf(bare)})${BARE_CHANGE_NUMBER.after}`,
        ]
      : []),
  ];
  return {
    destination(mention) {
      const known = destinations.get(mention);
      if (known) return known;
      const hash = mention.lastIndexOf("#");
      const base = sites.get(mention.slice(0, hash));
      return base ? `${base}${mention.slice(hash + 1)}` : undefined;
    },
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
      anchor.href = links.destination(match[0])!;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = mention.data;
      mention.replaceWith(anchor);
      changed = true;
    }
  }
  return changed ? template.innerHTML : html;
}
