import rowsStyles from "./SettingsRows.module.css";
import { Banner } from "../../components/ui/Banner";
import { Button } from "../../components/ui/Button";
import { TextInput } from "../../components/ui/Field";
import { type TranslationFn, useI18n } from "../../i18n";
import {
  LOCAL_PASSWORD_MIN_LENGTH,
  type PasswordFeedback,
  passwordFeedback,
} from "./localPasswordFeedback";
import { SettingsItem } from "./SettingsItem";
import { HideInSettingsSearch } from "./SettingsSearchContext";
import styles from "./LocalAccessSettings.module.css";

/** What applying the staged choice would do, or null for nothing. */
export type StagedPasswordAction = "enable" | "change" | "disable" | null;

function feedbackText(feedback: PasswordFeedback, t: TranslationFn): string {
  switch (feedback?.kind) {
    case "short":
      return t("localAccessPasswordTooShortCount", {
        count: feedback.length,
        min: LOCAL_PASSWORD_MIN_LENGTH,
      });
    case "mismatch":
      return t("localAccessErrorPasswordMismatch");
    case "match":
      return t("localAccessPasswordMatch");
    default:
      return "";
  }
}

/**
 * The staged password choice: its state, the new password with live feedback,
 * and the button that alone applies it.
 */
export function LocalAccessPasswordBlock({
  authEnabled,
  required,
  password,
  confirm,
  action,
  changed,
  applying,
  submitBlocked,
  error,
  onPasswordChange,
  onConfirmChange,
  onDiscard,
}: {
  authEnabled: boolean;
  /** The staged toggle, which may differ from `authEnabled`. */
  required: boolean;
  password: string;
  confirm: string;
  action: StagedPasswordAction;
  changed: boolean;
  applying: boolean;
  /** Another apply is running, or the typed password is not acceptable. */
  submitBlocked: boolean;
  error: string | null;
  onPasswordChange: (password: string) => void;
  onConfirmChange: (confirm: string) => void;
  onDiscard: () => void;
}) {
  const { t } = useI18n();
  const feedback = passwordFeedback(password, confirm);
  // Password and confirmation are one edit; neither field works on its own.
  const searchTerms = [
    t("localAccessRequirePasswordTitle"),
    t("localAccessRequirePasswordDescription"),
    t(authEnabled ? "localAccessPasswordNewTitle" : "localAccessPasswordTitle"),
    t(
      authEnabled
        ? "localAccessPasswordKeepCurrent"
        : "localAccessPasswordMinLength",
    ),
    t("localAccessConfirmPasswordTitle"),
  ];

  return (
    <div
      className={`${rowsStyles.subsection} ${styles.passwordBlock}`}
      data-local-access-password-block="true"
    >
      <Banner
        tone={required && authEnabled ? "success" : "warning"}
        compact
        className={styles.passwordState}
      >
        {!required
          ? t("localAccessPasswordDisableWarning")
          : authEnabled
            ? t("localAccessPasswordActive")
            : t("localAccessPasswordPending")}
      </Banner>
      {required && (
        <>
          {/* Hidden username field to prevent Chrome from using port as username */}
          <HideInSettingsSearch>
            <TextInput
              name="username"
              autoComplete="username"
              style={{
                position: "absolute",
                visibility: "hidden",
                pointerEvents: "none",
              }}
              tabIndex={-1}
            />
          </HideInSettingsSearch>
          <SettingsItem
            keywords={searchTerms}
            label={
              authEnabled
                ? t("localAccessPasswordNewTitle")
                : t("localAccessPasswordTitle")
            }
            description={
              authEnabled
                ? t("localAccessPasswordKeepCurrent")
                : t("localAccessPasswordMinLength")
            }
            className={rowsStyles.itemInlineField}
          >
            <TextInput
              type="password"
              className={styles.inlineField}
              aria-label={
                authEnabled
                  ? t("localAccessPasswordNewTitle")
                  : t("localAccessPasswordTitle")
              }
              value={password}
              disabled={applying}
              onChange={(e) => {
                onPasswordChange(e.target.value);
              }}
              autoComplete="new-password"
              placeholder={
                authEnabled
                  ? t("localAccessPasswordNewPlaceholder")
                  : t("localAccessPasswordPlaceholder")
              }
            />
          </SettingsItem>
          {(action === "enable" || action === "change") && (
            <SettingsItem
              keywords={searchTerms}
              label={t("localAccessConfirmPasswordTitle")}
              className={rowsStyles.itemInlineField}
            >
              <TextInput
                type="password"
                className={styles.inlineField}
                invalid={feedback?.kind === "mismatch"}
                aria-label={t("localAccessConfirmPasswordTitle")}
                aria-describedby="local-access-password-feedback"
                value={confirm}
                disabled={applying}
                onChange={(e) => {
                  onConfirmChange(e.target.value);
                }}
                autoComplete="new-password"
                placeholder={t("localAccessConfirmPasswordPlaceholder")}
              />
            </SettingsItem>
          )}
        </>
      )}
      <div className={styles.passwordActions}>
        <p
          id="local-access-password-feedback"
          className={`${styles.passwordFeedback} ${
            error || feedback?.kind === "mismatch"
              ? styles.passwordFeedbackBad
              : feedback?.kind === "match"
                ? styles.passwordFeedbackGood
                : ""
          }`}
          aria-live="polite"
          data-local-access-password-feedback={
            error ? "error" : (feedback?.kind ?? "none")
          }
        >
          {error ?? feedbackText(feedback, t)}
        </p>
        {changed && (
          <Button disabled={applying} onClick={onDiscard}>
            {t("localAccessDiscard")}
          </Button>
        )}
        {action && (
          <Button
            type="submit"
            busy={applying}
            variant={action === "disable" ? "danger" : "primary"}
            className={action === "disable" ? undefined : styles.passwordApply}
            disabled={applying || submitBlocked}
          >
            {action === "disable"
              ? t("localAccessPasswordDisableAction")
              : action === "enable"
                ? t("localAccessPasswordEnableAction")
                : t("localAccessPasswordChangeAction")}
          </Button>
        )}
      </div>
      {!authEnabled && required && (
        <p className={styles.passwordHint}>
          {t("localAccessPasswordResetHint")}
        </p>
      )}
    </div>
  );
}
