import {
  HELPER_SIDE_MODEL_CHEAPEST,
  type PromptSuggestionMode,
  type RecapMode,
  SERVER_CAPABILITIES,
  serverHasCapability,
  type SessionSandboxLevel,
  type ShowThinking,
} from "@yep-anywhere/shared";
import { useCallback } from "react";
import type { useVersion } from "../hooks/useVersion";
import { type TranslationFn, useI18n } from "../i18n";
import type { LaunchLock } from "../lib/limitedLaunchLock";
import {
  PROMPT_SUGGESTION_MODE_ORDER,
  RECAP_MODE_ORDER,
} from "../lib/newSessionOptions";
import { getRecapModeDescription } from "../lib/recapModes";
import { serviceTierLabel } from "../lib/serviceTiers";
import { usePermissionModeAdvisory } from "../hooks/usePermissionModeAdvisory";
import type { PermissionMode } from "../types";
import { FilterDropdown } from "./FilterDropdown";
import { MachineControlSessionSelection } from "./MachineControlSessionSelection";
import styles from "./NewSessionForm.module.css";
import { ModeOptionDot, SelectedChoice } from "./NewSessionOptionChoice";
import type { NewSessionOptionProps } from "./newSessionOptionProps";
import { NewSessionOptionSection } from "./NewSessionOptionSection";
import optionStyles from "./NewSessionOptionsPanel.module.css";
import { RecapAfterSecondsControl } from "./RecapAfterSecondsControl";
import { RouterClaudeAiConnectorsSelection } from "./RouterClaudeAiConnectorsSelection";
import { RouterPoolSelector, type RouterSelection } from "./RouterPoolSelector";
import { Banner } from "./ui/Banner";

type VersionInfo = ReturnType<typeof useVersion>["version"];

/** One line per secondary option that differs from its plain default. */
export function activeSecondaryOptionLabels(
  {
    options,
    copy,
    labels,
    showThinking,
  }: Pick<NewSessionOptionProps, "options" | "copy" | "labels"> & {
    showThinking: ShowThinking;
  },
  t: TranslationFn,
): string[] {
  const {
    effectivePermissionMode,
    effectiveSandboxLevel,
    effectiveServiceTier,
    machineControlSelected,
    routerClaudeAiConnectors,
    selectedPromptSuggestionMode,
    selectedRecapMode,
    serviceTierOptions,
  } = options;
  return [
    effectivePermissionMode !== "default"
      ? `${copy.permission.title}: ${labels.mode[effectivePermissionMode]}`
      : null,
    effectiveServiceTier
      ? `${t("newSessionServiceTierTitle")}: ${serviceTierLabel(effectiveServiceTier, serviceTierOptions, t)}`
      : null,
    showThinking !== "default"
      ? `${copy.showThinking.title}: ${showThinking === "on" ? t("showThinkingOn") : t("showThinkingOff")}`
      : null,
    selectedRecapMode !== "off"
      ? `${copy.recap.title}: ${labels.recapMode[selectedRecapMode]}`
      : null,
    selectedPromptSuggestionMode !== "off"
      ? `${copy.suggestions.title}: ${labels.promptSuggestionMode[selectedPromptSuggestionMode]}`
      : null,
    effectiveSandboxLevel === "project-write" ? copy.sandbox.title : null,
    machineControlSelected ? t("newSessionMachineControlTitle") : null,
    routerClaudeAiConnectors ? t("newSessionClaudeAiConnectorsTitle") : null,
  ].filter((label): label is string => label !== null);
}

function serverRoutesProvider(
  provider: NewSessionOptionProps["options"]["selectedProvider"],
  versionInfo: VersionInfo,
): provider is "claude" | "codex" | "antigravity" {
  if (
    !serverHasCapability(versionInfo, SERVER_CAPABILITIES.agentAuthRouter.name)
  ) {
    return false;
  }
  if (provider === "antigravity") {
    return serverHasCapability(
      versionInfo,
      SERVER_CAPABILITIES.agentAuthRouterAntigravity.name,
    );
  }
  return provider === "claude" || provider === "codex";
}

function RouterPoolOption({
  options,
  isStarting,
  showOptionCaptions,
  launchLock,
  clientSummarySourceKey,
  versionInfo,
}: NewSessionOptionProps & {
  launchLock: LaunchLock;
  clientSummarySourceKey: string;
  versionInfo: VersionInfo;
}) {
  const {
    customizeOptions,
    effectiveSandboxLevel,
    effectiveServiceTier,
    routerDiscovery,
    routerRestorePending,
    routerSelection,
    routerThinking,
    selectedModel,
    selectedProvider,
  } = options;
  const retryRouterDiscovery = useCallback(
    () => void routerDiscovery.reload(),
    [routerDiscovery.reload],
  );
  const chooseRouter = useCallback(
    (selection: RouterSelection | null, options?: { model?: string }) => {
      customizeOptions({
        type: "chooseRouter",
        selection,
        model: options?.model,
      });
    },
    [customizeOptions],
  );
  if (
    launchLock.limited ||
    effectiveSandboxLevel !== "none" ||
    !serverRoutesProvider(selectedProvider, versionInfo)
  ) {
    return null;
  }
  return (
    <RouterPoolSelector
      provider={selectedProvider}
      model={selectedModel}
      thinking={routerThinking}
      serviceTier={effectiveServiceTier}
      routers={routerDiscovery.routers}
      failedRouters={routerDiscovery.failedRouters}
      busy={routerDiscovery.busy}
      restorePending={routerRestorePending}
      error={routerDiscovery.error}
      retry={retryRouterDiscovery}
      sourceKey={clientSummarySourceKey}
      value={
        routerSelection?.sourceKey === clientSummarySourceKey
          ? routerSelection
          : null
      }
      onChange={chooseRouter}
      disabled={isStarting}
      showCaption={showOptionCaptions}
    />
  );
}

function PermissionOption({
  options: {
    effectivePermissionMode,
    handleModeSelect,
    permissionModeOptions,
    selectedProvider,
    supportsPermissionMode,
  },
  copy,
  labels,
  isStarting,
  showOptionCaptions,
}: NewSessionOptionProps) {
  const selectMode = usePermissionModeAdvisory(
    selectedProvider,
    handleModeSelect,
  );
  if (!supportsPermissionMode) return null;
  return (
    <NewSessionOptionSection
      className={optionStyles.newSessionModeSection}
      title={copy.permission.title}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown<PermissionMode>
        label={copy.permission.title}
        options={permissionModeOptions.map((permissionMode) => ({
          value: permissionMode,
          label: labels.mode[permissionMode],
          icon: <ModeOptionDot state={`mode-${permissionMode}`} />,
          description: labels.modeDescription[permissionMode],
          disabled: isStarting,
        }))}
        selected={[effectivePermissionMode]}
        onChange={([value]) => {
          if (value && !isStarting) selectMode(value);
        }}
        multiSelect={false}
        fullWidth
        triggerContent={
          <SelectedChoice
            icon={
              <ModeOptionDot
                state={`mode-${effectivePermissionMode}`}
                aria-hidden="true"
              />
            }
          >
            {labels.mode[effectivePermissionMode]}
          </SelectedChoice>
        }
      />
    </NewSessionOptionSection>
  );
}

function ServiceTierOption({
  options: { customizeOptions, effectiveServiceTier, serviceTierOptions },
  showOptionCaptions,
}: NewSessionOptionProps) {
  const { t } = useI18n();
  if (serviceTierOptions.length === 0) return null;
  return (
    <NewSessionOptionSection
      className={optionStyles.newSessionHelperSection}
      title={t("newSessionServiceTierTitle")}
      caption={t("newSessionServiceTierDescription")}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown<string>
        label={t("newSessionServiceTierTitle")}
        options={[
          {
            value: "",
            label: t("serviceTierStandardLabel"),
            description: t("serviceTierStandardDescription"),
          },
          ...serviceTierOptions.map((tier) => ({
            value: tier.id,
            label: tier.name,
            description: tier.description,
          })),
        ]}
        selected={[effectiveServiceTier ?? ""]}
        onChange={([value]) => {
          customizeOptions({
            type: "choose",
            field: "selectedServiceTier",
            value: value || null,
          });
        }}
        multiSelect={false}
        fullWidth
        triggerClassName={styles.leftAlignedTrigger}
      />
    </NewSessionOptionSection>
  );
}

function ShowThinkingOption({
  copy,
  showOptionCaptions,
  showThinking,
  setShowThinking,
}: NewSessionOptionProps & {
  showThinking: ShowThinking;
  setShowThinking: (value: ShowThinking) => void;
}) {
  const { t } = useI18n();
  return (
    <NewSessionOptionSection
      className={optionStyles.newSessionHelperSection}
      data-new-session-show-thinking-section=""
      title={copy.showThinking.title}
      caption={copy.showThinking.description}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown<"default" | "on" | "off">
        label={copy.showThinking.title}
        options={[
          { value: "default", label: t("showThinkingDefault") },
          { value: "on", label: t("showThinkingOn") },
          { value: "off", label: t("showThinkingOff") },
        ]}
        selected={[showThinking]}
        onChange={([value]) => setShowThinking(value ?? "default")}
        multiSelect={false}
        fullWidth
        triggerClassName={styles.leftAlignedTrigger}
      />
    </NewSessionOptionSection>
  );
}

function RecapOption({
  options: {
    customizeOptions,
    effectiveSandboxLevel,
    recapAfterSeconds,
    selectedProvider,
    selectedRecapMode,
  },
  copy,
  labels,
  isStarting,
  showOptionCaptions,
}: NewSessionOptionProps) {
  const { t } = useI18n();
  if (!selectedProvider) return null;
  return (
    <NewSessionOptionSection
      className={optionStyles.newSessionHelperSection}
      title={copy.recap.title}
      caption={getRecapModeDescription(selectedRecapMode, t, recapAfterSeconds)}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown<RecapMode>
        label={copy.recap.title}
        options={RECAP_MODE_ORDER.map((modeValue) => ({
          value: modeValue,
          label: labels.recapMode[modeValue],
          icon: <ModeOptionDot state={`recap-${modeValue}`} />,
          description: showOptionCaptions
            ? getRecapModeDescription(modeValue, t, recapAfterSeconds)
            : undefined,
          disabled:
            isStarting ||
            (effectiveSandboxLevel === "project-write" &&
              modeValue === "side-session"),
        }))}
        selected={[selectedRecapMode]}
        onChange={([value]) => {
          if (isStarting) return;
          customizeOptions({
            type: "choose",
            field: "selectedRecapMode",
            value: value ?? "off",
          });
        }}
        multiSelect={false}
        fullWidth
        triggerContent={
          <SelectedChoice
            icon={
              <ModeOptionDot
                state={`recap-${selectedRecapMode}`}
                aria-hidden="true"
              />
            }
          >
            {labels.recapMode[selectedRecapMode]}
          </SelectedChoice>
        }
      />
      {selectedRecapMode !== "off" && (
        <RecapAfterSecondsControl
          value={recapAfterSeconds}
          disabled={isStarting}
          className={
            showOptionCaptions ? styles.captionedRecapDuration : undefined
          }
          label={
            showOptionCaptions
              ? labels.recapAfterSecondsInline[selectedRecapMode]
              : undefined
          }
          mode={selectedRecapMode}
          onCommit={(seconds) => {
            customizeOptions({
              type: "choose",
              field: "recapAfterSeconds",
              value: seconds,
            });
          }}
        />
      )}
    </NewSessionOptionSection>
  );
}

function HelperSideModelOption({
  options: {
    customizeOptions,
    helperSideModel,
    helperSideModelOptions,
    selectedRecapMode,
  },
  copy,
  showOptionCaptions,
}: NewSessionOptionProps) {
  const { t } = useI18n();
  if (selectedRecapMode !== "side-session") return null;
  return (
    <NewSessionOptionSection
      className={optionStyles.newSessionHelperSection}
      title={copy.helperModel.title}
      caption={copy.helperModel.description}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown
        label={copy.helperModel.title}
        options={helperSideModelOptions}
        selected={[helperSideModel]}
        onChange={(selected) => {
          customizeOptions({
            type: "choose",
            field: "helperSideModel",
            value: selected[0] ?? HELPER_SIDE_MODEL_CHEAPEST,
          });
        }}
        multiSelect={false}
        placeholder={t("helperSideModelCheapest")}
        fullWidth
        triggerClassName={styles.leftAlignedTrigger}
      />
    </NewSessionOptionSection>
  );
}

function PromptSuggestionOption({
  options: { customizeOptions, selectedPromptSuggestionMode, selectedProvider },
  copy,
  labels,
  isStarting,
  showOptionCaptions,
}: NewSessionOptionProps) {
  if (!selectedProvider) return null;
  return (
    <NewSessionOptionSection
      className={optionStyles.newSessionHelperSection}
      title={copy.suggestions.title}
      caption={
        labels.promptSuggestionModeDescription[selectedPromptSuggestionMode]
      }
      showCaption={showOptionCaptions}
    >
      <FilterDropdown<PromptSuggestionMode>
        label={copy.suggestions.title}
        options={PROMPT_SUGGESTION_MODE_ORDER.map((modeValue) => ({
          value: modeValue,
          label: labels.promptSuggestionMode[modeValue],
          icon: <ModeOptionDot state={`suggestion-${modeValue}`} />,
          description: showOptionCaptions
            ? labels.promptSuggestionModeDescription[modeValue]
            : undefined,
          disabled: isStarting,
        }))}
        selected={[selectedPromptSuggestionMode]}
        onChange={([value]) => {
          if (isStarting) return;
          customizeOptions({
            type: "choose",
            field: "selectedPromptSuggestionMode",
            value: value ?? "off",
          });
        }}
        multiSelect={false}
        fullWidth
        triggerContent={
          <SelectedChoice
            icon={
              <ModeOptionDot
                state={`suggestion-${selectedPromptSuggestionMode}`}
                aria-hidden="true"
              />
            }
          >
            {labels.promptSuggestionMode[selectedPromptSuggestionMode]}
          </SelectedChoice>
        }
      />
    </NewSessionOptionSection>
  );
}

function SandboxLevelOption({
  options: { customizeOptions, sandboxLevel, sandboxLocalAuthOpen },
  copy,
  isStarting,
  showOptionCaptions,
}: NewSessionOptionProps) {
  const { t } = useI18n();
  return (
    <NewSessionOptionSection
      className={`${optionStyles.newSessionHelperSection} ${optionStyles.newSessionSandboxSection}`}
      title={copy.sandbox.title}
      caption={copy.sandbox.description}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown<SessionSandboxLevel>
        label={copy.sandbox.title}
        options={[
          { value: "none", label: t("recapModeOff"), disabled: isStarting },
          {
            value: "project-write",
            label: t("newSessionSandboxLabel"),
            description: showOptionCaptions
              ? copy.sandbox.description
              : undefined,
            disabled: isStarting,
          },
        ]}
        selected={[sandboxLevel]}
        onChange={([value]) => {
          if (isStarting) return;
          const enabled = value === "project-write";
          customizeOptions({ type: "toggleSandbox", enabled });
        }}
        multiSelect={false}
        fullWidth
        triggerClassName={styles.leftAlignedTrigger}
      />
      {sandboxLocalAuthOpen && (
        <Banner
          tone="warning"
          compact
          className={styles.optionWarning}
          data-new-session-sandbox-local-auth-warning="true"
        >
          {t("newSessionSandboxLocalAuthWarning")}
        </Banner>
      )}
    </NewSessionOptionSection>
  );
}

function SandboxFirewallOption({
  options: { customizeOptions, sandboxNetworkFirewall },
  copy,
  isStarting,
  showOptionCaptions,
}: NewSessionOptionProps) {
  const { t } = useI18n();
  return (
    <NewSessionOptionSection
      className={optionStyles.newSessionHelperSection}
      title={copy.sandboxFirewall.title}
      caption={copy.sandboxFirewall.description}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown<"on" | "off">
        label={copy.sandboxFirewall.title}
        options={[
          { value: "on", label: t("showThinkingOn"), disabled: isStarting },
          {
            value: "off",
            label: t("showThinkingOff"),
            description: showOptionCaptions
              ? copy.sandboxFirewall.description
              : undefined,
            disabled: isStarting,
          },
        ]}
        selected={[sandboxNetworkFirewall ? "on" : "off"]}
        onChange={([value]) => {
          if (isStarting) return;
          customizeOptions({
            type: "choose",
            field: "sandboxNetworkFirewall",
            value: value === "on",
          });
        }}
        multiSelect={false}
        fullWidth
        triggerClassName={styles.leftAlignedTrigger}
      />
    </NewSessionOptionSection>
  );
}

/** The sandbox a user may set, or why this server cannot offer one. */
function SandboxOptions({
  launchLock,
  ...optionProps
}: NewSessionOptionProps & { launchLock: LaunchLock }) {
  const { options, copy, showOptionCaptions } = optionProps;
  if (options.canConfigureSessionSandbox) {
    if (launchLock.limited) return null;
    return (
      <>
        <SandboxLevelOption {...optionProps} />
        {options.effectiveSandboxLevel === "project-write" && (
          <SandboxFirewallOption {...optionProps} />
        )}
      </>
    );
  }
  if (!options.sessionSandboxUnavailableReason) return null;
  return (
    <NewSessionOptionSection
      className={`${optionStyles.newSessionHelperSection} ${optionStyles.newSessionSandboxSection}`}
      title={copy.sandbox.title}
      showCaption={showOptionCaptions}
    >
      <p
        className={styles.optionCaption}
        data-new-session-sandbox-unavailable="true"
      >
        {options.sessionSandboxUnavailableReason}
      </p>
    </NewSessionOptionSection>
  );
}

/** The options behind the advanced toggle, in display order. */
export function NewSessionSecondaryOptions({
  launchLock,
  showThinking,
  setShowThinking,
  clientSummarySourceKey,
  versionInfo,
  ...optionProps
}: NewSessionOptionProps & {
  launchLock: LaunchLock;
  showThinking: ShowThinking;
  setShowThinking: (value: ShowThinking) => void;
  clientSummarySourceKey: string;
  versionInfo: VersionInfo;
}) {
  const { options, isStarting, showOptionCaptions } = optionProps;
  return (
    <>
      <RouterPoolOption
        {...optionProps}
        launchLock={launchLock}
        clientSummarySourceKey={clientSummarySourceKey}
        versionInfo={versionInfo}
      />
      {!launchLock.limited && options.effectiveSandboxLevel === "none" && (
        <RouterClaudeAiConnectorsSelection
          support={options.claudeAiConnectorsSupport}
          selected={options.routerClaudeAiConnectors}
          onChange={(value) => {
            options.customizeOptions({
              type: "choose",
              field: "routerConnectorsChoice",
              value,
            });
          }}
          disabled={isStarting}
          showCaption={showOptionCaptions}
        />
      )}
      <PermissionOption {...optionProps} />
      <ServiceTierOption {...optionProps} />
      <ShowThinkingOption
        {...optionProps}
        showThinking={showThinking}
        setShowThinking={setShowThinking}
      />
      <RecapOption {...optionProps} />
      <HelperSideModelOption {...optionProps} />
      <PromptSuggestionOption {...optionProps} />
      <SandboxOptions {...optionProps} launchLock={launchLock} />
      <MachineControlSessionSelection
        available={options.machineControlAvailable}
        selected={options.machineControlSelected}
        onChange={options.selectMachineControl}
        disabled={isStarting}
        showCaption={showOptionCaptions}
      />
    </>
  );
}
