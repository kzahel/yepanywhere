import type { CitationRenderOptions } from "./citation-sources.js";
import type { HostPathLookupOptions } from "./host-path-lookups.js";
import type { ProjectFileLinkOptions } from "./project-file-link-options.js";

export interface SafeMarkdownRenderOptions
  extends CitationRenderOptions,
    HostPathLookupOptions {
  /**
   * Directory that relative local markdown links are resolved against.
   *
   * Links and images may climb out of it with `..`; the project, local-file
   * and share endpoints they reach perform their own access checks. Quarto
   * includes, which inline the target's text, stay within it.
   */
  localFileBasePath?: string;
  /**
   * Directory for relative links and images in conversation prose. Unlike
   * `localFileBasePath` it does not make the text a document: `file://` links
   * keep working and Quarto includes gain nothing.
   */
  messageFileBasePath?: string;
  localHomePaths?: boolean;
  /**
   * Emit direct <img> tags for local images instead of the interactive YA
   * inline-media placeholder. Used by standalone rendered documents that do
   * not run the React inline-preview hydrator.
   */
  inlineLocalImages?: boolean;
  /** Interpret supported Quarto Markdown syntax without executing Quarto. */
  quartoMarkdown?: boolean;
  /**
   * Keep relative and fragment link and image references as written. A
   * document served by URL beside the files it names, as a file vhost serves
   * one, lets the browser resolve them, and its server decides what each
   * reaches.
   */
  siteRelativeReferences?: boolean;
  /**
   * Render as a whole document whose in-page links work: headings get slug
   * ids, author `id`/`name` targets survive, and `#fragment` links point at
   * them, all under `DOCUMENT_ANCHOR_ID_PREFIX`. Off for message fragments,
   * which share one page and would collide.
   */
  documentAnchors?: DocumentAnchorOptions;
  /** The text ends a message, which closes a `[YA-DONE]` block left open. */
  endsMessage?: boolean;
  /**
   * Project context for turning assistant inline-code filename references into
   * project-file viewer links. Public shares supply it too, with `publicShare`
   * set and no absolute-path resolver.
   */
  projectFileLinks?: ProjectFileLinkOptions;
}

interface DocumentAnchorOptions {
  /**
   * Base heading slugs of the same document's earlier text, in order, when
   * the document is rendered in parts; duplicate headings then keep the ids
   * a whole-document render gives them.
   */
  precedingHeadingSlugs?: readonly string[];
}
