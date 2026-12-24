import { useMemo } from "react";
import thinkingStyles from "../../components/blocks/ThinkingBlock.module.css";
import listStyles from "../../components/MessageList.module.css";
import promptStyles from "../../components/blocks/UserPromptBlock.module.css";
import textStyles from "../../components/blocks/TextBlock.module.css";
import { ThinkingText } from "../../components/ThinkingText";
import tooltipStyles from "../../components/ui/TooltipLayer.module.css";
import { renderFixedFontMath } from "../../components/ui/fixedFontRichContent";
import { InnerHtml } from "../../components/ui/InnerHtml";
import { useI18n } from "../../i18n";
import styles from "./AppearanceSettings.module.css";

const OUTPUT_INLINE_MATH_SAMPLE = "$E=mc^2$";

export function TypographySpecimen() {
  const { t } = useI18n();
  const outputInlineMathHtml = useMemo(
    () => renderFixedFontMath(OUTPUT_INLINE_MATH_SAMPLE).html,
    [],
  );
  return (
    <div
      className={styles.preview}
      role="region"
      aria-label={t("appearanceOutputPreviewLabel")}
    >
      <div className={tooltipStyles.specimen} data-tooltip-specimen>
        {t("appearanceTooltipPreview")}
      </div>
      <div className={styles.outputPreviewSystem}>
        <span className={styles.outputPreviewSystemIcon}>ok</span>
        <span>System note: applied after reconnect.</span>
      </div>
      <div className={styles.outputPreviewProse}>
        <p>
          Inline code like <code>codex update</code> stays fixed width; prose
          wraps at phone width.
        </p>
        <pre className={styles.outputPreviewFixed}>
          <code>
            {
              "f0 = (x: 0) => ({ ok: x + 1 });\nfn S(v) -> { return v[0] ?? false }"
            }
          </code>
        </pre>
        <p>
          Inline math:{" "}
          {/* KaTeX output from a static settings preview sample. */}
          <InnerHtml
            as="span"
            className={styles.outputPreviewMath}
            data-output-preview-math
            trustedHtml={outputInlineMathHtml}
          />
        </p>
        <ul>
          <li>
            Tokens: <code>fixed width</code>
          </li>
          <li>Math uses a TeX-like face.</li>
        </ul>
      </div>
      <div className={thinkingStyles.thinkingContent} data-thinking-content>
        <ThinkingText text="**Spacing** — thinking text stays quieter and smaller." />
      </div>
      <div className={styles.outputPreviewDiff} aria-hidden="true">
        <div>
          <span className={styles.outputPreviewDiffGutter}>+</span>
          <span>Diff prose follows the prose font.</span>
        </div>
        <div>
          <span className={styles.outputPreviewDiffGutter}>-</span>
          <span>Paragraph space can be dialed down.</span>
        </div>
      </div>
      <div className={styles.outputPreviewUi} aria-hidden="true">
        <div className={styles.outputPreviewUiTitle}>Session title</div>
        <div className={styles.outputPreviewUiComposer}>
          Composer: type a message to the agent…
        </div>
        <div
          className={`${listStyles.message} ${promptStyles.messageUserPrompt}`}
          data-message
          data-message-user-prompt
        >
          <div className={textStyles.textBlock} data-text-block>
            {t("appearanceUserTurnPreview")}
          </div>
        </div>
        <div className={styles.outputPreviewUiCaption}>
          Caption · updated 2m ago · 3 files
        </div>
      </div>
    </div>
  );
}
