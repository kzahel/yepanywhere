import type { HTMLAttributes } from "react";
import codeStyles from "../renderers/CodeOutput.module.css";
import { InnerHtml } from "./InnerHtml";

type FixedFontMathPanelProps = {
  /** Trusted HTML from the local KaTeX/rich fixed-font renderers. */
  html: string;
  /** Added to the content element, e.g. to keep terminal columns. */
  contentClassName?: string;
} & Omit<HTMLAttributes<HTMLDivElement>, "children">;

/** The rendered side of a {@link FixedFontMathToggle}, as a code block. */
export function FixedFontMathPanel({
  html,
  className = codeStyles.codeBlock,
  contentClassName,
  ...attributes
}: FixedFontMathPanelProps) {
  return (
    <div
      {...attributes}
      className={`${className} ${codeStyles.fixedFontRenderedPanel}`}
      data-fixed-font-rendered-panel
    >
      <InnerHtml
        className={
          contentClassName
            ? `${codeStyles.fixedFontRenderedContent} ${contentClassName}`
            : codeStyles.fixedFontRenderedContent
        }
        data-fixed-font-rendered__content
        trustedHtml={html}
      />
    </div>
  );
}
