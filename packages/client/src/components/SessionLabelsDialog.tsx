import {
  MAX_SESSION_LABELS,
  SESSION_INBOX_VISIBILITIES,
  type SessionInboxVisibility,
} from "@yep-anywhere/shared";
import { type KeyboardEvent, useState } from "react";
import { useI18n } from "../i18n";
import {
  addSessionLabels,
  invalidSessionLabelToken,
  sessionLabelSuggestions,
} from "../lib/sessionLabelDraft";
import styles from "./SessionLabelsDialog.module.css";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";
import { Radio } from "./ui/Checkbox";
import { Dialog } from "./ui/Dialog";
import { Field, TextInput } from "./ui/Field";

/** Only the fields the user changed, so a save cannot clobber the others. */
export interface SessionLabelsUpdate {
  labels?: string[];
  inboxVisibility?: SessionInboxVisibility;
}

export interface SessionLabelsDialogProps {
  labels?: readonly string[];
  inboxVisibility?: SessionInboxVisibility;
  /** Labels already used elsewhere, offered before the common ones. */
  knownLabels?: readonly string[];
  onSave: (update: SessionLabelsUpdate) => Promise<void>;
  onClose: () => void;
}

const VISIBILITY_KEYS = {
  default: {
    label: "sessionInboxVisibilityDefault",
    description: "sessionInboxVisibilityDefaultDescription",
  },
  "active-only": {
    label: "sessionInboxVisibilityActiveOnly",
    description: "sessionInboxVisibilityActiveOnlyDescription",
  },
  "attention-only": {
    label: "sessionInboxVisibilityAttentionOnly",
    description: "sessionInboxVisibilityAttentionOnlyDescription",
  },
} as const satisfies Record<
  SessionInboxVisibility,
  { label: string; description: string }
>;

/** Edit a session's labels and Inbox visibility (`session-labels`). */
export function SessionLabelsDialog({
  labels: initialLabels = [],
  inboxVisibility: initialVisibility = "default",
  knownLabels,
  onSave,
  onClose,
}: SessionLabelsDialogProps) {
  const { t } = useI18n();
  // Live row updates must not move the baseline a save is compared against.
  const [opening] = useState(() => ({
    labels: [...initialLabels],
    inboxVisibility: initialVisibility,
  }));
  const [labels, setLabels] = useState<string[]>(() => [...initialLabels]);
  const [visibility, setVisibility] =
    useState<SessionInboxVisibility>(initialVisibility);
  const [text, setText] = useState("");
  const [tooMany, setTooMany] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const invalidToken = invalidSessionLabelToken(text);
  const inputError = invalidToken
    ? t("sessionLabelsInvalid", { label: invalidToken })
    : tooMany
      ? t("sessionLabelsTooMany", { max: MAX_SESSION_LABELS })
      : undefined;
  const suggestions = sessionLabelSuggestions(labels, knownLabels);

  /** Adds the typed labels; returns the resulting list, or null on error. */
  const commitText = (): string[] | null => {
    if (!text.trim()) return labels;
    const result = addSessionLabels(labels, text);
    if ("error" in result) {
      setTooMany(result.error === "too-many");
      return null;
    }
    setLabels(result.labels);
    setText("");
    setTooMany(false);
    return result.labels;
  };

  const addLabel = (label: string) => {
    const result = addSessionLabels(labels, label);
    if ("error" in result) {
      setTooMany(result.error === "too-many");
      return;
    }
    setLabels(result.labels);
    setTooMany(false);
  };

  const removeLabel = (label: string) => {
    setLabels((current) => current.filter((value) => value !== label));
    setTooMany(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    commitText();
  };

  const save = async () => {
    const nextLabels = commitText();
    if (!nextLabels || saving) return;
    const update: SessionLabelsUpdate = {};
    if (
      nextLabels.length !== opening.labels.length ||
      nextLabels.some((label, index) => label !== opening.labels[index])
    ) {
      update.labels = nextLabels;
    }
    if (visibility !== opening.inboxVisibility) {
      update.inboxVisibility = visibility;
    }
    if (Object.keys(update).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(update);
      onClose();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={t("sessionLabelsDialogTitle")}
      description={t("sessionLabelsDialogDescription")}
      onClose={onClose}
      size="medium"
      data-testid="session-labels-dialog"
      footer={
        <>
          <Button onClick={onClose}>{t("cancel")}</Button>
          <Button
            variant="primary"
            busy={saving}
            disabled={!!invalidToken}
            onClick={() => void save()}
          >
            {t(saving ? "sessionLabelsSaving" : "sessionLabelsSave")}
          </Button>
        </>
      }
    >
      {saveError && (
        <Banner tone="error" role="alert">
          {t("sessionLabelsSaveFailed", { message: saveError })}
        </Banner>
      )}
      {labels.length > 0 ? (
        <ul className={styles.chips} aria-label={t("sessionLabelsApplied")}>
          {labels.map((label) => (
            <li key={label}>
              <Button
                size="small"
                variant="outline"
                aria-label={t("sessionLabelsRemove", { label })}
                onClick={() => removeLabel(label)}
              >
                {label}
                <span aria-hidden="true">×</span>
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.muted}>{t("sessionLabelsNone")}</p>
      )}
      <Field label={t("sessionLabelsField")} error={inputError}>
        <div className={styles.addRow}>
          <TextInput
            className={styles.input}
            value={text}
            placeholder={t("sessionLabelsAddPlaceholder")}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setText(event.target.value);
              setTooMany(false);
            }}
            onKeyDown={handleKeyDown}
          />
          <Button
            disabled={!text.trim() || !!invalidToken}
            onClick={() => commitText()}
          >
            {t("sessionLabelsAdd")}
          </Button>
        </div>
      </Field>
      {suggestions.length > 0 && (
        <div className={styles.suggestions}>
          <span className={styles.muted}>{t("sessionLabelsSuggestions")}</span>
          {suggestions.map((label) => (
            <Button
              key={label}
              size="small"
              variant="ghost"
              aria-label={t("sessionLabelsSuggestionAdd", { label })}
              onClick={() => addLabel(label)}
            >
              + {label}
            </Button>
          ))}
        </div>
      )}
      <fieldset className={styles.visibility}>
        <legend className={styles.legend}>
          {t("sessionInboxVisibilityField")}
        </legend>
        {SESSION_INBOX_VISIBILITIES.map((value) => (
          <Radio
            key={value}
            name="session-inbox-visibility"
            variant="option"
            checked={visibility === value}
            onCheckedChange={() => setVisibility(value)}
            label={t(VISIBILITY_KEYS[value].label)}
            description={t(VISIBILITY_KEYS[value].description)}
          />
        ))}
      </fieldset>
    </Dialog>
  );
}
