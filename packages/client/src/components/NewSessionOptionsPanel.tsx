import type { ShowThinking } from "@yep-anywhere/shared";
import { useMemo, useState } from "react";
import type { useNewSessionOptions } from "../hooks/useNewSessionOptions";
import type { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import type { LaunchLock } from "../lib/limitedLaunchLock";
import { getNewSessionOptionLabels } from "../lib/newSessionOptionLabels";
import { getSessionDefaultControlCopy } from "../lib/sessionDefaultControlCopy";
import { UI_KEYS } from "../lib/storageKeys";
import styles from "./NewSessionForm.module.css";
import {
  buildModelOptions,
  NewSessionProviderSlot,
} from "./NewSessionProviderSlot";
import {
  activeSecondaryOptionLabels,
  NewSessionSecondaryOptions,
} from "./NewSessionSecondaryOptions";
import { Button, IconButton } from "./ui/Button";

/**
 * The New Session options: the provider slot (provider, model, effort and the
 * catalog status), the advanced-options toggle with its summary, and the
 * secondary options. Three adjacent elements of the form's grid, returned as
 * a fragment so the layout is unchanged
 * (docs/tactical/180-new-session-options-and-start.md, slice 3).
 */
export function NewSessionOptionsPanel({
  options,
  providerSlotFilled,
  showProviderPicker,
  showModelPicker,
  launchLock,
  isStarting,
  isProjectChooserExpanded,
  showThinking,
  setShowThinking,
  clientSummarySourceKey,
  versionInfo,
}: {
  options: ReturnType<typeof useNewSessionOptions>;
  providerSlotFilled: boolean;
  showProviderPicker: boolean;
  showModelPicker: boolean;
  launchLock: LaunchLock;
  isStarting: boolean;
  isProjectChooserExpanded: boolean;
  showThinking: ShowThinking;
  setShowThinking: (value: ShowThinking) => void;
  clientSummarySourceKey: string;
  versionInfo: ReturnType<typeof useVersion>["version"];
}) {
  const { t } = useI18n();
  const {
    routerModelList: { unavailable: unavailableModels },
    selectedProvider,
    subscriptionUsage,
    visibleModels,
  } = options;
  const [showOptionCaptions, setShowOptionCaptions] = useState(false);
  const [showAdvancedOptions, setShowAdvancedOptions] = useState(
    () =>
      localStorage.getItem(UI_KEYS.newSessionAdvancedOptionsExpanded) ===
      "true",
  );
  const optionProps = {
    options,
    copy: getSessionDefaultControlCopy(t),
    labels: getNewSessionOptionLabels(t),
    isStarting,
    showOptionCaptions,
  };
  const modelOptions = useMemo(
    () =>
      buildModelOptions({
        visibleModels,
        unavailableModels,
        selectedProvider,
        subscriptionUsage,
        t,
      }),
    [unavailableModels, selectedProvider, subscriptionUsage, t, visibleModels],
  );
  const activeAdvancedOptions = activeSecondaryOptionLabels(
    { ...optionProps, showThinking },
    t,
  );

  return (
    <>
      {providerSlotFilled && (
        <NewSessionProviderSlot
          {...optionProps}
          showProviderPicker={showProviderPicker}
          showModelPicker={showModelPicker}
          launchLock={launchLock}
          modelOptions={modelOptions}
        />
      )}
      <div className={styles.advancedSection}>
        <Button
          aria-expanded={showAdvancedOptions}
          aria-controls="new-session-advanced-options"
          onClick={() => {
            const expanded = !showAdvancedOptions;
            setShowAdvancedOptions(expanded);
            localStorage.setItem(
              UI_KEYS.newSessionAdvancedOptionsExpanded,
              String(expanded),
            );
          }}
        >
          <span>
            {t(
              showAdvancedOptions
                ? "newSessionHideAdvancedOptions"
                : "newSessionShowAdvancedOptions",
            )}
          </span>
          <span aria-hidden="true">{showAdvancedOptions ? "▴" : "▾"}</span>
        </Button>
        {!showAdvancedOptions && activeAdvancedOptions.length > 0 && (
          <span className={styles.advancedSummary}>
            {activeAdvancedOptions.join(" · ")}
          </span>
        )}
        <IconButton
          size="small"
          label={
            showOptionCaptions
              ? t("newSessionHideOptionCaptions")
              : t("newSessionShowOptionCaptions")
          }
          className={styles.captionToggle}
          aria-pressed={showOptionCaptions}
          onClick={() => setShowOptionCaptions((shown) => !shown)}
        >
          <span aria-hidden="true">?</span>
        </IconButton>
      </div>
      <div
        id="new-session-advanced-options"
        className={`${styles.secondaryOptions}${isProjectChooserExpanded ? ` ${styles.secondaryOptionsHidden}` : ""}`}
        data-new-session-secondary-options="true"
        hidden={!showAdvancedOptions}
      >
        <NewSessionSecondaryOptions
          {...optionProps}
          launchLock={launchLock}
          showThinking={showThinking}
          setShowThinking={setShowThinking}
          clientSummarySourceKey={clientSummarySourceKey}
          versionInfo={versionInfo}
        />
      </div>
    </>
  );
}
