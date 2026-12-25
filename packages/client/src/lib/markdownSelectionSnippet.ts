export interface MarkdownSelectionSnippet {
  markdown: string;
  selectedText: string;
  sourceElement: HTMLElement;
  range: Range;
  /** Literal displays already expose source syntax; no Markdown alternative. */
  isLiteral?: boolean;
  sourceStart?: number;
  sourceEnd?: number;
  sourceLocation?: SelectionSourceLocation;
}

export interface SelectionSourceLocation {
  projectId: string;
  filePath: string;
  lineStart: number;
  lineEnd: number;
}
