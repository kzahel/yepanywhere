import type { ProviderName } from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { type MessageKey, type TranslationFn, useI18n } from "../i18n";
import { formatContextWindowLabel } from "../lib/contextWindowLabel";
import { getEffortLevelLabel } from "../lib/effortLevels";
import { knownLockedEffort, type LaunchLock } from "../lib/limitedLaunchLock";
import {
  type RouterModelUnavailable,
  startsAdditionalModelGroup,
} from "../lib/modelCatalog";
import { formatBriefAge } from "../lib/sessionAge";
import dotStyles from "./ComposerOptionDot.module.css";
import { composerOptionDotStateClasses } from "./composerStateClasses";
import { FilterDropdown, type FilterOption } from "./FilterDropdown";
import { ModelSubscriptionUsage } from "./ModelSubscriptionUsage";
import { NewSessionFixedLaunch } from "./NewSessionFixedLaunch";
import styles from "./NewSessionForm.module.css";
import { ModeOptionDot, SelectedChoice } from "./NewSessionOptionChoice";
import type { NewSessionOptionProps } from "./newSessionOptionProps";
import { NewSessionOptionSection } from "./NewSessionOptionSection";
import optionStyles from "./NewSessionOptionsPanel.module.css";
import { ProviderBadge } from "./ProviderBadge";
import { Button } from "./ui/Button";

type Options = NewSessionOptionProps["options"];
type VisibleModel = Options["visibleModels"][number];

const ROUTER_MODEL_UNAVAILABLE = {
  unresolved: "routerModelUnresolved",
  conflict: "routerModelConflict",
  missing: "routerModelMissing",
} as const satisfies Record<RouterModelUnavailable, MessageKey>;

function modelDetailLine(model: VisibleModel): string | undefined {
  const parts: string[] = [];
  if (model.parameterSize) parts.push(model.parameterSize);
  if (model.contextWindow) {
    parts.push(formatContextWindowLabel(model.contextWindow));
  }
  if (model.parentModel) parts.push(model.parentModel);
  if (model.quantizationLevel) parts.push(model.quantizationLevel);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The model picker's rows, in catalog order. */
export function buildModelOptions({
  visibleModels,
  unavailableModels,
  selectedProvider,
  subscriptionUsage,
  t,
}: {
  visibleModels: Options["visibleModels"];
  unavailableModels: Options["routerModelList"]["unavailable"];
  selectedProvider: Options["selectedProvider"];
  subscriptionUsage: Options["subscriptionUsage"];
  t: TranslationFn;
}): FilterOption<string>[] {
  return visibleModels.map((model, index) => {
    const unavailable = unavailableModels.get(model.id);
    const description = unavailable
      ? t(ROUTER_MODEL_UNAVAILABLE[unavailable])
      : model.description;
    return {
      value: model.id,
      label: model.size
        ? `${model.name} (${(model.size / (1024 * 1024 * 1024)).toFixed(1)} GB)`
        : model.name,
      description: description || (modelDetailLine(model) ?? description),
      disabled: !!unavailable,
      groupLabelBefore: startsAdditionalModelGroup(visibleModels, index)
        ? t("previousModelsGroup")
        : undefined,
      // Reuse the session-header/tooltip badge so the model's route (e.g.
      // pi's "copilot") is visible in the picker, in the same provider →
      // route → model order the badge already establishes.
      icon: selectedProvider ? (
        <ProviderBadge provider={selectedProvider} model={model.id} />
      ) : undefined,
      meta: (
        <ModelSubscriptionUsage usage={subscriptionUsage} modelId={model.id} />
      ),
    };
  });
}

/**
 * An inert stand-in that keeps a field's layout while it has nothing to
 * offer. Called as a function so the field keeps its section element when its
 * options arrive.
 */
function renderOptionPlaceholder({
  className,
  title,
  caption,
  showCaption,
  triggerClassName,
  triggerContent,
}: {
  className: string | undefined;
  title: string;
  caption: string | undefined;
  showCaption: boolean;
  triggerClassName?: string;
  triggerContent?: ReactNode;
}) {
  return (
    <NewSessionOptionSection
      className={className}
      title={title}
      caption={caption}
      showCaption={showCaption}
      placeholder
    >
      <FilterDropdown
        label={title}
        options={[]}
        selected={[]}
        onChange={() => {}}
        fullWidth
        triggerClassName={triggerClassName}
        triggerContent={triggerContent}
      />
    </NewSessionOptionSection>
  );
}

function providerStatusKey(
  provider: Options["providerChoices"][number],
): MessageKey | null {
  if (provider.installed === false) {
    return "newSessionProviderStatusNotInstalled";
  }
  return provider.authenticated === false && provider.enabled === false
    ? "newSessionProviderStatusAuthenticationNeeded"
    : null;
}

function SelectedProviderChoice({
  options: {
    providerChoices,
    routerSelection,
    selectedProvider,
    selectedProviderInfo,
  },
}: Pick<NewSessionOptionProps, "options">) {
  const { t } = useI18n();
  return (
    <SelectedChoice
      icon={
        <span
          className={`${dotStyles["provider-option-dot"]} ${composerOptionDotStateClasses[`provider-${selectedProvider}`] ?? ""}`}
          aria-hidden="true"
        />
      }
    >
      <span>
        {providerChoices.find((provider) => provider.name === selectedProvider)
          ?.displayName ?? selectedProvider}
      </span>
      {selectedProviderInfo &&
        !routerSelection &&
        !selectedProviderInfo.authenticated &&
        !selectedProviderInfo.enabled && (
          <span className={styles.choiceStatus}>
            {t("newSessionProviderStatusAuthenticationNeeded")}
          </span>
        )}
    </SelectedChoice>
  );
}

function ProviderField({
  options,
  copy,
  labels,
  isStarting,
  showOptionCaptions,
}: NewSessionOptionProps) {
  const { t } = useI18n();
  const {
    displayDefaultsPending,
    handleProviderSelect,
    providerChoices,
    providersLoading,
    providersStale,
    selectedProvider,
  } = options;
  const className = `${optionStyles.newSessionProviderSection} ${styles.compactProviderSection}`;
  if (providerChoices.length <= 1) {
    return renderOptionPlaceholder({
      className,
      title: copy.provider.title,
      caption: copy.provider.description,
      showCaption: showOptionCaptions,
      triggerClassName: styles.providerTrigger,
    });
  }
  return (
    <NewSessionOptionSection
      className={className}
      title={copy.provider.title}
      caption={copy.provider.description}
      showCaption={showOptionCaptions}
    >
      <div
        aria-busy={providersLoading || providersStale || displayDefaultsPending}
      >
        <FilterDropdown<ProviderName>
          label={copy.provider.title}
          triggerClassName={styles.providerTrigger}
          options={providerChoices.map((provider) => {
            const statusKey = providerStatusKey(provider);
            return {
              value: provider.name,
              label: provider.displayName,
              icon: (
                <span
                  className={`${dotStyles["provider-option-dot"]} ${composerOptionDotStateClasses[`provider-${provider.name}`] ?? ""}`}
                />
              ),
              description: [
                labels.providerDescription[provider.name],
                statusKey && t(statusKey),
              ]
                .filter(Boolean)
                .join(" · "),
              disabled: provider.installed === false,
            };
          })}
          selected={selectedProvider ? [selectedProvider] : []}
          onChange={([provider]) => {
            if (provider && !isStarting) handleProviderSelect(provider);
          }}
          multiSelect={false}
          fullWidth
          triggerContent={
            selectedProvider ? (
              <SelectedProviderChoice options={options} />
            ) : undefined
          }
        />
      </div>
    </NewSessionOptionSection>
  );
}

function ModelField({
  options: { handleModelSelect, selectedModel, selectedProvider },
  copy,
  showOptionCaptions,
  modelOptions,
}: NewSessionOptionProps & { modelOptions: FilterOption<string>[] }) {
  const { t } = useI18n();
  if (!selectedProvider || modelOptions.length === 0) {
    return renderOptionPlaceholder({
      className: optionStyles.newSessionModelField,
      title: copy.model.title,
      caption: copy.model.description,
      showCaption: showOptionCaptions,
      triggerContent: (
        <span className={styles.selectedChoice}>
          <ProviderBadge provider={selectedProvider ?? "claude"} />
          <span>{copy.model.title}</span>
        </span>
      ),
    });
  }
  return (
    <NewSessionOptionSection
      className={optionStyles.newSessionModelField}
      title={copy.model.title}
      caption={copy.model.description}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown
        panelVariant="model"
        label={copy.model.title}
        options={modelOptions}
        selected={selectedModel ? [selectedModel] : []}
        onChange={handleModelSelect}
        multiSelect={false}
        placeholder={t("newSessionModelPlaceholder")}
        fullWidth
        triggerClassName={styles.leftAlignedTrigger}
        triggerContent={
          selectedModel ? (
            <span className={styles.selectedChoice}>
              <ProviderBadge
                provider={selectedProvider}
                model={selectedModel}
              />
              <span className={styles.selectedChoiceText}>
                {modelOptions.find((option) => option.value === selectedModel)
                  ?.label ?? selectedModel}
              </span>
            </span>
          ) : undefined
        }
      />
    </NewSessionOptionSection>
  );
}

function thinkingModeLabelKey(mode: string): MessageKey {
  return mode === "off"
    ? "modelSettingsThinkingOffLabel"
    : "modelSettingsThinkingAutoLabel";
}

function SelectedEffortChoice({
  options: { effectiveEffortLevel, effectiveThinkingMode, effortOptions },
}: Pick<NewSessionOptionProps, "options">) {
  const { t } = useI18n();
  const isOn = effectiveThinkingMode === "on";
  return (
    <SelectedChoice
      icon={
        <span
          className={
            isOn
              ? `${dotStyles.modelSwitchIndicatorDot} ${composerOptionDotStateClasses[`tone-${effectiveEffortLevel}`] ?? ""}`
              : `${dotStyles["mode-option-dot"]} ${composerOptionDotStateClasses[`thinking-${effectiveThinkingMode}`] ?? ""}`
          }
          data-model-switch-indicator-dot={isOn || undefined}
          data-mode-option-dot={!isOn || undefined}
          aria-hidden="true"
        />
      }
    >
      {isOn
        ? (effortOptions.find((option) => option.value === effectiveEffortLevel)
            ?.label ?? effectiveEffortLevel)
        : t(thinkingModeLabelKey(effectiveThinkingMode))}
    </SelectedChoice>
  );
}

function EffortField({
  options,
  copy,
  isStarting,
  showOptionCaptions,
  launchLock,
}: NewSessionOptionProps & { launchLock: LaunchLock }) {
  const { t } = useI18n();
  const {
    customizeOptions,
    effectiveEffortLevel,
    effectiveThinkingMode,
    effortOptions,
    showThinkingControls,
    thinkingModeOptions,
  } = options;
  const className = `${optionStyles.newSessionHelperSection} ${styles.effortSection}`;
  if (!showThinkingControls) {
    if (launchLock.effort) return null;
    return renderOptionPlaceholder({
      className,
      title: t("newSessionThinkingEffortTitle"),
      caption: copy.thinking.description,
      showCaption: showOptionCaptions,
    });
  }
  return (
    <NewSessionOptionSection
      className={className}
      title={t("newSessionThinkingEffortTitle")}
      caption={copy.thinking.description}
      showCaption={showOptionCaptions}
    >
      <FilterDropdown<string>
        label={t("newSessionThinkingEffortTitle")}
        options={[
          ...thinkingModeOptions
            .filter((option) => option !== "on")
            .map((option) => ({
              value: option,
              label: t(thinkingModeLabelKey(option)),
              icon: <ModeOptionDot state={`thinking-${option}`} />,
            })),
          ...(thinkingModeOptions.includes("on")
            ? effortOptions.map((option) => ({
                value: `on:${option.value}`,
                label: option.label,
                icon: (
                  <span
                    className={`${dotStyles.modelSwitchIndicatorDot} ${composerOptionDotStateClasses[`tone-${option.value}`] ?? ""}`}
                  />
                ),
                description: showOptionCaptions
                  ? option.description
                  : undefined,
              }))
            : []),
        ]}
        selected={[
          effectiveThinkingMode === "on"
            ? `on:${effectiveEffortLevel}`
            : effectiveThinkingMode,
        ]}
        onChange={([selection]) => {
          if (!selection || isStarting) return;
          customizeOptions({
            type: "chooseThinking",
            selection,
            effortOptions,
          });
        }}
        multiSelect={false}
        fullWidth
        triggerContent={<SelectedEffortChoice options={options} />}
      />
    </NewSessionOptionSection>
  );
}

interface CatalogNotice {
  warning: boolean;
  message: string;
  action: string;
}

/** Pool launches read their rows from the router, not this provider list. */
function routerCatalogNotice(
  { routerCatalogAt, routerCatalogRefresh, routerSelection }: Options,
  hasModels: boolean,
  t: TranslationFn,
): CatalogNotice | null {
  if (!routerSelection || !hasModels) return null;
  const action = t("newSessionModelCatalogRefresh");
  if (routerCatalogRefresh === "refreshing") {
    return {
      warning: false,
      message: t("newSessionModelCatalogRefreshing"),
      action,
    };
  }
  const age = formatBriefAge(routerCatalogAt);
  if (!age) return null;
  const failed = routerCatalogRefresh === "failed";
  return {
    warning: failed,
    message: failed
      ? t("newSessionModelCatalogRefreshFailed", { age })
      : t("newSessionModelCatalogUpdated", { age }),
    action,
  };
}

function modelCatalogNotice(
  {
    availableModels,
    routerSelection,
    selectedProvider,
    selectedProviderInfo,
    selectedProviderQuery,
  }: Options,
  hasModels: boolean,
  t: TranslationFn,
): CatalogNotice | null {
  if (
    selectedProvider === "claude-gateway" &&
    (!selectedProviderQuery.fresh || availableModels.length === 0)
  ) {
    return {
      warning: true,
      message: selectedProviderQuery.refreshing
        ? t("newSessionGatewayCatalogLoading")
        : t("newSessionGatewayCatalogUnavailable"),
      action: t("newSessionGatewayCatalogRetry"),
    };
  }
  const catalog = selectedProviderInfo?.modelCatalog;
  if (
    routerSelection ||
    !catalog ||
    catalog.source === "static" ||
    !hasModels
  ) {
    return null;
  }
  const action = t("newSessionModelCatalogRefresh");
  if (selectedProviderQuery.refreshing) {
    return {
      warning: false,
      message: t("newSessionModelCatalogRefreshing"),
      action,
    };
  }
  if (catalog.source === "fallback") {
    return {
      warning: true,
      message: t("newSessionModelCatalogFallback"),
      action,
    };
  }
  const age = formatBriefAge(catalog.fetchedAt);
  return {
    warning: catalog.error !== undefined,
    message: catalog.error
      ? t("newSessionModelCatalogRefreshFailed", { age: age ?? "?" })
      : t("newSessionModelCatalogUpdated", { age: age ?? "0m" }),
    action,
  };
}

/** The refresh for whichever source the model rows currently come from. */
function catalogRefresh({
  providersLoading,
  refetchProviders,
  refreshRouterCatalog,
  routerCatalogRefresh,
  routerSelection,
  selectedProvider,
  selectedProviderQuery,
}: Options): { busy: boolean; run: () => Promise<unknown> } {
  if (routerSelection) {
    return {
      busy: routerCatalogRefresh === "refreshing",
      run: () => refreshRouterCatalog(),
    };
  }
  if (selectedProvider) {
    return {
      busy: selectedProviderQuery.refreshing,
      run: () => selectedProviderQuery.refresh(),
    };
  }
  return { busy: providersLoading, run: () => refetchProviders() };
}

function ModelCatalogStatus({
  options,
  hasModels,
}: Pick<NewSessionOptionProps, "options"> & { hasModels: boolean }) {
  const { t } = useI18n();
  const { routerSelection, selectedProviderInfo } = options;
  const catalogError = selectedProviderInfo?.modelCatalog?.error;
  const routerNotice = routerCatalogNotice(options, hasModels, t);
  const notice = routerNotice ?? modelCatalogNotice(options, hasModels, t);
  const refresh = catalogRefresh(options);
  return (
    <div
      className={
        notice?.warning ? styles.catalogStatus : styles.catalogStatusMuted
      }
      role="status"
      aria-live="polite"
      title={routerNotice ? undefined : catalogError}
    >
      <span
        className={styles.catalogMessage}
        data-sizing-text={t("newSessionGatewayCatalogUnavailable")}
        title={routerSelection ? undefined : catalogError}
      >
        <span>{notice?.message}</span>
      </span>
      <Button
        variant="ghost"
        size="small"
        className={styles.catalogAction}
        disabled={refresh.busy}
        onClick={() => void refresh.run()}
      >
        {notice?.action ?? t("newSessionModelCatalogRefresh")}
      </Button>
    </div>
  );
}

/**
 * What this account settles, stated where the withheld pickers would sit.
 * An effort this client cannot name is stated as stored.
 */
function FixedLaunchSummary({
  options: { selectedProviderInfo, supportsSessionSandboxing, visibleModels },
  launchLock,
}: Pick<NewSessionOptionProps, "options"> & { launchLock: LaunchLock }) {
  const { t } = useI18n();
  if (!launchLock.limited) return null;
  const lockedEffortLevel = knownLockedEffort(launchLock);
  return (
    <NewSessionFixedLaunch
      lock={launchLock}
      modelLabel={
        launchLock.model
          ? (visibleModels.find((model) => model.id === launchLock.model)
              ?.name ?? null)
          : null
      }
      effortLabel={
        lockedEffortLevel
          ? getEffortLevelLabel(lockedEffortLevel, selectedProviderInfo, t)
          : null
      }
      sandboxAvailable={supportsSessionSandboxing}
    />
  );
}

/** Provider, model and effort, with the state of the model catalog. */
export function NewSessionProviderSlot({
  showProviderPicker,
  showModelPicker,
  launchLock,
  modelOptions,
  ...optionProps
}: NewSessionOptionProps & {
  showProviderPicker: boolean;
  showModelPicker: boolean;
  launchLock: LaunchLock;
  modelOptions: FilterOption<string>[];
}) {
  return (
    <div
      className={optionStyles.newSessionProviderSlot}
      data-new-session-provider-slot
    >
      <FixedLaunchSummary
        options={optionProps.options}
        launchLock={launchLock}
      />
      {showProviderPicker && <ProviderField {...optionProps} />}
      {showModelPicker && (
        <div
          className={optionStyles.newSessionModelSection}
          data-new-session-model-section
        >
          <ModelField {...optionProps} modelOptions={modelOptions} />
        </div>
      )}
      <EffortField {...optionProps} launchLock={launchLock} />
      {showModelPicker && (
        <ModelCatalogStatus
          options={optionProps.options}
          hasModels={modelOptions.length > 0}
        />
      )}
    </div>
  );
}
