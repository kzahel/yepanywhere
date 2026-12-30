import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useQuestionOtherDrafts } from "../hooks/useDrafts";
import { useI18n } from "../i18n";
import type { IssueMentionLinks } from "../lib/issueMentionLinks";
import type { InputRequest, UserQuestionAnswers } from "../types";
import type { AskUserQuestionInput, Question } from "./renderers/tools/types";
import styles from "./QuestionAnswerPanel.module.css";
import { IssueLinkedText, IssueMentionLinksContext } from "./IssueMentionText";
import { Button } from "./ui/Button";
import { TextInput } from "./ui/Field";
import { LinkableCard } from "./ui/LinkableCard";
import { Tabs } from "./ui/Tabs";

const OTHER_ANSWER = "__other__";

function cx(...classNames: (string | false | undefined)[]): string {
  return classNames.filter(Boolean).join(" ");
}
function issueMentions(text: string, links: IssueMentionLinks): string[] {
  return [...text.matchAll(links.pattern)].map(([key]) => key);
}

type SelectedAnswers = Record<string, string[]>;

function getSelections(
  answers: SelectedAnswers,
  questionKey: string | undefined,
): string[] {
  return questionKey ? (answers[questionKey] ?? []) : [];
}

function getQuestionKey(question: Question | undefined): string | undefined {
  return question?.id ?? question?.question;
}

function isQuestionAnswered(selected: string[], otherText: string): boolean {
  if (selected.length === 0) return false;
  const hasOther = selected.includes(OTHER_ANSWER);
  const hasRegularAnswer = selected.some((answer) => answer !== OTHER_ANSWER);
  if (hasOther && !otherText.trim()) {
    return false;
  }
  return hasRegularAnswer || hasOther;
}

interface Props {
  request: InputRequest;
  sessionId: string;
  onSubmit: (answers: UserQuestionAnswers) => Promise<void>;
  onDeny: () => Promise<void>;
}

/**
 * Panel for answering AskUserQuestion tool calls.
 * Shows one question at a time with tabs to navigate between them.
 */
export function QuestionAnswerPanel({
  request,
  sessionId,
  onSubmit,
  onDeny,
}: Props) {
  const { t } = useI18n();
  const input = request.toolInput as AskUserQuestionInput;
  const questions = input?.questions || [];

  const [currentTab, setCurrentTab] = useState(0);
  const [answers, setAnswers] = useState<SelectedAnswers>({});
  // Persist "Other" text inputs to source-scoped localStorage.
  const [otherTexts, setOtherText, clearOtherTexts] =
    useQuestionOtherDrafts(sessionId);
  const [secretTexts, setSecretTexts] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  const optionId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const issueLinks = useContext(IssueMentionLinksContext);
  const otherInputRef = useRef<HTMLInputElement>(null);

  const currentQuestion = questions[currentTab];
  const currentQuestionKey = getQuestionKey(currentQuestion);
  const isLastQuestion = currentTab === questions.length - 1;
  const currentSelections = getSelections(answers, currentQuestionKey);
  const isOtherSelected = currentSelections.includes(OTHER_ANSWER);
  const getQuestionOtherText = useCallback(
    (question: Question): string => {
      const key = getQuestionKey(question);
      if (!key) return "";
      return question.isSecret
        ? (secretTexts[key] ?? "")
        : (otherTexts[key] ?? "");
    },
    [otherTexts, secretTexts],
  );
  const currentQuestionAnswered = currentQuestion
    ? isQuestionAnswered(
        currentSelections,
        getQuestionOtherText(currentQuestion),
      )
    : false;

  // Check if all questions are answered
  const allAnswered = questions.every((q) => {
    return isQuestionAnswered(
      getSelections(answers, getQuestionKey(q)),
      getQuestionOtherText(q),
    );
  });

  // Focus the "other" input when it's selected and scroll it into view
  useEffect(() => {
    if (isOtherSelected && otherInputRef.current) {
      otherInputRef.current.focus();
      // Scroll input into view after a short delay to allow keyboard to open
      setTimeout(() => {
        otherInputRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      }, 100);
    }
  }, [isOtherSelected]);

  const handleSelectOption = useCallback(
    (optionLabel: string) => {
      if (!currentQuestion) return;
      const questionKey = getQuestionKey(currentQuestion);
      if (!questionKey) return;
      setAnswers((prev) => ({
        ...prev,
        [questionKey]: currentQuestion.multiSelect
          ? getSelections(prev, questionKey).includes(optionLabel)
            ? getSelections(prev, questionKey).filter(
                (answer) => answer !== optionLabel,
              )
            : [...getSelections(prev, questionKey), optionLabel]
          : [optionLabel],
      }));
    },
    [currentQuestion],
  );

  const handleOtherTextChange = useCallback(
    (text: string) => {
      if (!currentQuestion) return;
      const questionKey = getQuestionKey(currentQuestion);
      if (!questionKey) return;
      if (currentQuestion.isSecret) {
        setSecretTexts((prev) => ({ ...prev, [questionKey]: text }));
        return;
      }
      setOtherText(questionKey, text);
    },
    [currentQuestion, setOtherText],
  );

  const advanceToNext = useCallback(() => {
    if (!isLastQuestion) {
      setCurrentTab((prev) => prev + 1);
    }
  }, [isLastQuestion]);

  const handleSubmit = useCallback(async () => {
    if (!allAnswered || submitting) return;

    const finalAnswers: UserQuestionAnswers = {};
    for (const q of questions) {
      const questionKey = getQuestionKey(q);
      if (!questionKey) continue;
      const selectedValues = getSelections(answers, questionKey).flatMap(
        (answer) => {
          if (answer === OTHER_ANSWER) {
            const otherAnswer = getQuestionOtherText(q).trim();
            return otherAnswer ? [otherAnswer] : [];
          }
          return [answer];
        },
      );
      if (selectedValues.length > 0) {
        finalAnswers[questionKey] = q.multiSelect
          ? selectedValues
          : (selectedValues[0] ?? "");
      }
    }

    setSubmitting(true);
    try {
      await onSubmit(finalAnswers);
      // Clear "Other" drafts from localStorage on successful submit
      clearOtherTexts();
      setSecretTexts({});
    } finally {
      setSubmitting(false);
    }
  }, [
    allAnswered,
    submitting,
    questions,
    answers,
    getQuestionOtherText,
    onSubmit,
    clearOtherTexts,
  ]);

  const handleDeny = useCallback(async () => {
    setSubmitting(true);
    try {
      await onDeny();
      setSecretTexts({});
    } finally {
      setSubmitting(false);
    }
  }, [onDeny]);

  // Keyboard handling. Bound to the panel, not the window: Enter, Escape,
  // and Tab are ordinary composer keystrokes (send, stop, completion), so
  // they act only while focus is inside this panel.
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (submitting) return;

      // Escape to deny
      if (e.key === "Escape") {
        e.preventDefault();
        void handleDeny();
        return;
      }

      // Enter behavior depends on context; on a link it opens the link.
      const onLink = e.target instanceof Element && e.target.closest("a");
      if (e.key === "Enter" && !e.shiftKey && !onLink) {
        // If "other" is selected and has text, or a regular option is selected
        if (currentQuestionAnswered) {
          e.preventDefault();
          if (isLastQuestion && allAnswered) {
            void handleSubmit();
          } else {
            advanceToNext();
          }
        }
      }

      // Tab/Shift+Tab to navigate between question tabs (when not in input).
      // It moves focus as usual when no question lies that way, or when this
      // one shows links, which the keyboard could not reach otherwise.
      const nextTab = currentTab + (e.shiftKey ? -1 : 1);
      if (
        e.key === "Tab" &&
        !isOtherSelected &&
        questions[nextTab] &&
        !contentRef.current?.querySelector("a[href]")
      ) {
        e.preventDefault();
        setCurrentTab(nextTab);
      }
    },
    [
      submitting,
      currentQuestionAnswered,
      isLastQuestion,
      allAnswered,
      isOtherSelected,
      currentTab,
      questions,
      handleDeny,
      handleSubmit,
      advanceToNext,
    ],
  );

  // A tab is a button and a lone question has no tab, so an issue only the
  // header names gets its link above the question.
  const headerAddsMention =
    issueLinks !== null &&
    !!currentQuestion?.header &&
    issueMentions(currentQuestion.header, issueLinks).some(
      (key) =>
        !issueMentions(currentQuestion.question, issueLinks).includes(key),
    );

  if (!questions.length) {
    return (
      <div className={styles.wrapper}>
        <div className={styles.panel}>
          <div className={styles.empty}>{t("questionPanelNoQuestions")}</div>
        </div>
      </div>
    );
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: keyboard shortcuts for the focusable buttons inside
    <div className={styles.wrapper} onKeyDown={handleKeyDown}>
      {/* Floating toggle button */}
      <Button
        variant="secondary"
        size="small"
        className={styles.toggle}
        onClick={() => setCollapsed(!collapsed)}
        aria-label={
          collapsed ? t("questionPanelExpand") : t("questionPanelCollapse")
        }
        aria-expanded={!collapsed}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          data-chevron-up={collapsed || undefined}
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </Button>

      {!collapsed && (
        <div className={styles.panel}>
          {/* Tab bar — only meaningful with more than one question; a lone
              tab is just noise (and an awkward "active" pill), so hide it. */}
          {questions.length > 1 && (
            <Tabs
              aria-label={t("asyncQuestionsTitle")}
              value={String(currentTab)}
              onChange={(value) => setCurrentTab(Number(value))}
              tabs={questions.map((q, idx) => {
                const answered = isQuestionAnswered(
                  getSelections(answers, getQuestionKey(q)),
                  getQuestionOtherText(q),
                );
                return {
                  value: String(idx),
                  label: q.header,
                  icon: answered ? (
                    <span className={styles.answeredCheck}>✓</span>
                  ) : undefined,
                  ariaLabel: answered
                    ? t("questionPanelTabAnswered", { header: q.header })
                    : undefined,
                };
              })}
            />
          )}

          {/* Current question */}
          {currentQuestion && (
            <div className={styles.content} ref={contentRef}>
              {headerAddsMention && (
                <div className={styles.text}>
                  <IssueLinkedText text={currentQuestion.header} />
                </div>
              )}
              <div className={styles.text}>
                <IssueLinkedText text={currentQuestion.question} />
              </div>

              <div className={styles.optionsList}>
                {currentQuestion.options.map((option, index) => {
                  const isSelected = currentSelections.includes(option.label);
                  return (
                    <LinkableCard
                      key={option.label}
                      className={cx(
                        styles.option,
                        isSelected && styles.selected,
                        isSelected && !!option.preview && styles.hasPreview,
                      )}
                      aria-label={option.label}
                      aria-describedby={
                        option.description ? `${optionId}-${index}` : undefined
                      }
                      aria-pressed={isSelected}
                      onClick={() => handleSelectOption(option.label)}
                    >
                      <span className={styles.optionRadio}>
                        {currentQuestion.multiSelect
                          ? isSelected
                            ? "☑"
                            : "☐"
                          : isSelected
                            ? "●"
                            : "○"}
                      </span>
                      <div className={styles.optionText}>
                        <span className={styles.optionLabel}>
                          <IssueLinkedText text={option.label} />
                        </span>
                        {option.description && (
                          <span
                            id={`${optionId}-${index}`}
                            className={styles.optionDesc}
                          >
                            <IssueLinkedText text={option.description} />
                          </span>
                        )}
                      </div>
                      {/* Preview is revealed for the focused (selected) option. */}
                      {isSelected && option.preview && (
                        <div className={styles.optionPreview} data-card-raised>
                          {option.preview}
                        </div>
                      )}
                    </LinkableCard>
                  );
                })}

                {/* Other option */}
                {currentQuestion.isOther !== false && (
                  <button
                    type="button"
                    className={cx(
                      styles.option,
                      "",
                      isOtherSelected && styles.selected,
                    )}
                    data-other=""
                    aria-pressed={isOtherSelected}
                    onClick={() => handleSelectOption(OTHER_ANSWER)}
                  >
                    <span className={styles.optionRadio}>
                      {currentQuestion.multiSelect
                        ? isOtherSelected
                          ? "☑"
                          : "☐"
                        : isOtherSelected
                          ? "●"
                          : "○"}
                    </span>
                    <div className={styles.optionText}>
                      <span className={styles.optionLabel}>
                        {t("questionPanelOther")}
                      </span>
                    </div>
                  </button>
                )}

                {/* Other text input */}
                {isOtherSelected && (
                  <div className={styles.otherInput}>
                    <TextInput
                      ref={otherInputRef}
                      type={currentQuestion.isSecret ? "password" : "text"}
                      aria-label={t("questionPanelOther")}
                      placeholder={t("questionPanelTypeAnswer")}
                      value={getQuestionOtherText(currentQuestion)}
                      onChange={(e) => handleOtherTextChange(e.target.value)}
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Actions */}
          <div className={styles.actions}>
            <Button
              className={styles.btn}
              onClick={handleDeny}
              disabled={submitting}
            >
              {t("questionPanelCancel")}
              <kbd className={styles.shortcut}>esc</kbd>
            </Button>

            {isLastQuestion ? (
              <Button
                variant="primary"
                className={styles.btn}
                onClick={handleSubmit}
                disabled={!allAnswered || submitting}
              >
                {t("questionPanelSubmit")}
                <kbd className={styles.shortcut}>↵</kbd>
              </Button>
            ) : (
              <Button
                className={styles.btn}
                onClick={advanceToNext}
                disabled={!currentQuestionAnswered || submitting}
              >
                {t("questionPanelNext")}
                <kbd className={styles.shortcut}>↵</kbd>
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
