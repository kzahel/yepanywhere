import type { useI18n } from "../i18n";

/**
 * What an open question aside offers the message box: whether the draft may
 * be asked as one, whether to hint so, and whether an empty box saves the
 * shown answer, and what either one renames the main action to.
 */
export function describeQuestionAside({
  t,
  questionAside,
  text,
  btwActive,
  forkMode,
  correctionActive,
  hasNonTextComposerContent,
  disabled,
  speechOrCompositionActive,
}: {
  t: ReturnType<typeof useI18n>["t"];
  questionAside: { canAsk: boolean; onSave?: () => void } | undefined;
  text: string;
  btwActive: boolean;
  forkMode: boolean;
  correctionActive: boolean;
  hasNonTextComposerContent: boolean;
  disabled: boolean | undefined;
  speechOrCompositionActive: boolean;
}) {
  const questionAsideEligible =
    !!questionAside?.canAsk &&
    !btwActive &&
    !forkMode &&
    !correctionActive &&
    !hasNonTextComposerContent &&
    !disabled;
  const showQuestionAsideHint =
    questionAsideEligible &&
    text.endsWith("?") &&
    !text.trimStart().startsWith("/") &&
    !text.trimStart().startsWith("!!");
  const canSaveQuestionAside =
    !!questionAside?.onSave &&
    !forkMode &&
    text.length === 0 &&
    !hasNonTextComposerContent &&
    !speechOrCompositionActive;
  const questionActionLabel = canSaveQuestionAside
    ? t("questionAsideSave")
    : showQuestionAsideHint
      ? t("questionAsideTitle")
      : undefined;
  return {
    questionAsideEligible,
    showQuestionAsideHint,
    canSaveQuestionAside,
    questionActionLabel,
  };
}
