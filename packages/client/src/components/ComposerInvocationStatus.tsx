import type { useComposerBangCompletion } from "../hooks/useComposerBangCompletion";
import type { useComposerSlashCompletion } from "../hooks/useComposerSlashCompletion";
import { useI18n } from "../i18n";
import styles from "./MessageInput.module.css";

/** What the draft will be read as: a `!!` command, or named skills. */
export function ComposerInvocationStatus({
  bangCompletion: { showBangChip, showBangEscapedChip },
  slashCompletion: { recognizedSkillTokens, unrecognizedSkillTokens },
}: {
  bangCompletion: Pick<
    ReturnType<typeof useComposerBangCompletion>,
    "showBangChip" | "showBangEscapedChip"
  >;
  slashCompletion: Pick<
    ReturnType<typeof useComposerSlashCompletion>,
    "recognizedSkillTokens" | "unrecognizedSkillTokens"
  >;
}) {
  const { t } = useI18n();
  return (
    <>
      {(showBangChip || showBangEscapedChip) && (
        <div
          className={`${styles.bangComposerChip}${showBangEscapedChip ? ` ${styles.bangComposerChipEscaped}` : ""}`}
          role="status"
        >
          {showBangEscapedChip
            ? t("bangComposerEscapedChip")
            : t("bangComposerChip")}
        </div>
      )}

      {recognizedSkillTokens.length > 0 && (
        <div className={styles.skillInvocationStatus} role="status">
          <span>{t("skillInvocationRecognized")}</span>
          <code>{recognizedSkillTokens.join(", ")}</code>
        </div>
      )}

      {unrecognizedSkillTokens.length > 0 && (
        <div
          className={`${styles.skillInvocationStatus} ${styles.skillInvocationStatusWarning}`}
          role="status"
        >
          <span>{t("skillInvocationUnrecognized")}</span>
          <code>{unrecognizedSkillTokens.join(", ")}</code>
          <span>{t("skillInvocationStillSent")}</span>
        </div>
      )}
    </>
  );
}
