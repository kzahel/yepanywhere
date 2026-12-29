import type sanitizeHtml from "sanitize-html";
import { MATHML_LAYOUT_ATTRIBUTES, MATHML_TAGS } from "./mathml-allowlist.js";

/**
 * Prefix on every id a rendered document defines, as GitHub uses, so a
 * document's `root` or `app` cannot collide with or clobber the page's own
 * elements.
 */
const DOCUMENT_ANCHOR_ID_PREFIX = "user-content-";

export const MARKDOWN_SANITIZE_OPTIONS = {
  allowedTags: [
    ...MATHML_TAGS,
    "a",
    "blockquote",
    "br",
    "button",
    "code",
    "del",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "img",
    "input",
    "li",
    "ol",
    "p",
    "pre",
    "span",
    "strong",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "ul",
  ],
  allowedAttributes: {
    a: [
      "href",
      "title",
      "class",
      "data-media-type",
      "data-ya-resource",
      "data-ya-path",
      "data-ya-project-id",
      "data-ya-private-project-file-link",
      "data-ya-line",
      "data-ya-line-end",
      "data-ya-column",
      "data-ya-render-markdown",
      "data-ya-download",
      "data-ya-media-type",
    ],
    button: [
      "type",
      "class",
      "data-media-path",
      "data-media-type",
      "data-expanded",
      "aria-label",
      "aria-expanded",
      "title",
    ],
    code: ["class"],
    img: [
      "src",
      "alt",
      "title",
      "data-ya-resource",
      "data-ya-path",
      "data-ya-media-type",
    ],
    input: ["type", "checked", "disabled"],
    ol: ["start"],
    span: [
      "class",
      "title",
      "data-media-path",
      "data-media-type",
      "data-expanded",
      "data-ya-script",
    ],
    td: ["align", "colspan", "rowspan"],
    th: ["align", "colspan", "rowspan"],
    ...Object.fromEntries(
      MATHML_TAGS.filter((tag) => tag !== "annotation").map((tag) => [
        tag,
        MATHML_LAYOUT_ATTRIBUTES,
      ]),
    ),
    annotation: ["encoding"],
  },
  allowedSchemes: ["http", "https", "mailto"],
  allowedSchemesByTag: {
    a: ["http", "https", "mailto"],
    img: ["http", "https"],
  },
  allowedSchemesAppliedToAttributes: ["href", "src"],
  allowProtocolRelative: false,
  disallowedTagsMode: "escape" as const,
};

const DOCUMENT_ANCHOR_TAGS = ["a", "h1", "h2", "h3", "h4", "h5", "h6"];

/** An id or fragment usable as written: non-empty, no whitespace or controls. */
export function isDocumentAnchorName(name: string): boolean {
  return name !== "" && !/[\p{C}\s]/u.test(name);
}

function documentAnchorId(name: string): string {
  return name.startsWith(DOCUMENT_ANCHOR_ID_PREFIX)
    ? name
    : `${DOCUMENT_ANCHOR_ID_PREFIX}${name}`;
}

/**
 * Keep a target's `id`, or a legacy `<a name>`, as one prefixed `id`, and aim
 * a `#fragment` href at it. Every id and fragment in a document render passes
 * here, generated heading slugs and Markdown links included, so the prefix
 * has one owner.
 */
function prefixDocumentAnchorId(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const { id, name, ...rest } = attribs;
  const anchor = id ?? (tagName === "a" ? name : undefined);
  if (anchor !== undefined && isDocumentAnchorName(anchor)) {
    rest.id = documentAnchorId(anchor);
  }
  const fragment = rest.href?.startsWith("#") ? rest.href.slice(1) : null;
  if (fragment !== null && isDocumentAnchorName(fragment)) {
    rest.href = `#${documentAnchorId(fragment)}`;
  }
  return { tagName, attribs: rest };
}

const markdownAllowedAttributes: Record<string, string[]> =
  MARKDOWN_SANITIZE_OPTIONS.allowedAttributes;

export const DOCUMENT_SANITIZE_OPTIONS = {
  ...MARKDOWN_SANITIZE_OPTIONS,
  allowedAttributes: {
    ...markdownAllowedAttributes,
    ...Object.fromEntries(
      DOCUMENT_ANCHOR_TAGS.map((tag) => [
        tag,
        [...(markdownAllowedAttributes[tag] ?? []), "id"],
      ]),
    ),
  },
  transformTags: Object.fromEntries(
    DOCUMENT_ANCHOR_TAGS.map((tag) => [tag, prefixDocumentAnchorId]),
  ),
};
