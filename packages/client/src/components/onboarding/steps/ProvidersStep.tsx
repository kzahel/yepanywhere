import onboardingStyles from "../OnboardingStep.module.css";
import type { ProviderInfo, ProviderName } from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { useProviders } from "../../../hooks/useProviders";
import { useI18n } from "../../../i18n";
import { getProvider } from "../../../providers/registry";
import { Badge } from "../../ui/Badge";
import { Banner } from "../../ui/Banner";
import { Button, buttonClassName } from "../../ui/Button";
import { Spinner } from "../../ui/Spinner";
import type { OnboardingStepProps } from "../types";

/**
 * Local agent CLIs a new user is likely to have, listed even when absent.
 * Configured providers (gateways, OSS model routes) appear only once the
 * server reports them installed, so a first run is not a wall of "not
 * detected" rows for features the user never asked about.
 */
const LOCAL_AGENT_CLIS: readonly ProviderName[] = [
  "claude",
  "codex",
  "antigravity",
  "grok",
  "pi",
  "opencode",
];

/** Install guides where the provider registry's website is not one. */
const SETUP_URLS: Partial<Record<ProviderName, string>> = {
  claude: "https://code.claude.com/docs/en/setup",
  codex: "https://openai.com/codex/get-started/",
  antigravity: "https://antigravity.google/docs/",
};

/** Shown when the server listed no rows at all, so there is still a path. */
const INSTALL_POINTERS = [
  { name: "Claude Code", provider: "claude" },
  { name: "Codex", provider: "codex" },
  { name: "Antigravity", provider: "antigravity" },
] as const;

/** Opt-in extras, linked to their guides; the wizard turns nothing on. */
const OPTIONAL_EXTRAS = [
  {
    labelKey: "onboardingProvidersExtraRouter",
    href: "https://yepanywhere.com/docs/providers#use-your-subscription-plan",
  },
  {
    labelKey: "onboardingProvidersExtraNotificationsVoice",
    href: "https://yepanywhere.com/docs/notifications-and-voice",
  },
] as const;

function setupUrl(provider: ProviderName): string | undefined {
  return (
    SETUP_URLS[provider] ??
    (getProvider(provider).metadata.website || undefined)
  );
}

function onboardingProviderRows(
  providers: readonly ProviderInfo[],
): ProviderInfo[] {
  const shown = providers.filter(
    (provider) =>
      provider.installed || LOCAL_AGENT_CLIS.includes(provider.name),
  );
  return [
    ...shown.filter((provider) => provider.installed),
    ...shown.filter((provider) => !provider.installed),
  ];
}

function ExternalLink({
  href,
  label,
  children,
}: {
  href: string;
  label?: string;
  children: ReactNode;
}) {
  return (
    <a
      className={buttonClassName({ variant: "outline" })}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
    >
      {children}
    </a>
  );
}

/**
 * Onboarding step reporting which agent CLIs the server detected. Detection
 * is informational: loading, failure and an empty result all leave Skip and
 * Next available. Rows kept from an earlier answer are labelled as such
 * whenever the current check has not confirmed them.
 */
export function ProvidersStep() {
  const { t } = useI18n();
  const { providers, loading, stale, error, refetch } = useProviders();
  const rows = onboardingProviderRows(providers);
  const anyDetected = rows.some((provider) => provider.installed);
  const confirmed = !error && !stale && !(loading && rows.length === 0);
  const lastKnown = rows.length > 0 && !confirmed;

  const installPointers =
    rows.length === 0 ? (
      <div className={onboardingStyles.linkRow}>
        {INSTALL_POINTERS.map((pointer) => (
          <a
            key={pointer.provider}
            className={buttonClassName()}
            href={SETUP_URLS[pointer.provider]}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("onboardingProvidersInstallLink", { provider: pointer.name })}
          </a>
        ))}
      </div>
    ) : null;

  let banner: ReactNode = null;
  let announcement = "";
  if (loading) {
    announcement = t("onboardingProvidersLoading");
  }
  if (error) {
    announcement ||= t("onboardingProvidersErrorTitle");
    banner = (
      <Banner
        tone="warning"
        role="none"
        compact
        title={t("onboardingProvidersErrorTitle")}
      >
        <p className={onboardingStyles.bannerText}>
          {rows.length > 0
            ? t("onboardingProvidersErrorBodyLastKnown")
            : t("onboardingProvidersErrorBody")}
        </p>
        {installPointers}
      </Banner>
    );
  } else if (confirmed && anyDetected) {
    announcement ||= t("onboardingProvidersReadyTitle");
    banner = (
      <Banner
        tone="success"
        role="none"
        compact
        title={t("onboardingProvidersReadyTitle")}
      >
        {t("onboardingProvidersReadyBody")}
      </Banner>
    );
  } else if (confirmed) {
    announcement ||= t("onboardingProvidersNoneTitle");
    banner = (
      <Banner
        tone="info"
        role="none"
        compact
        title={t("onboardingProvidersNoneTitle")}
      >
        <p className={onboardingStyles.bannerText}>
          {t("onboardingProvidersNoneBody")}
        </p>
        {installPointers}
      </Banner>
    );
  }

  return (
    <div className={onboardingStyles.stepContent}>
      <p className={onboardingStyles.stepDescription}>
        {t("onboardingProvidersDescription")}
      </p>
      {banner}
      {rows.length > 0 && (
        <div className={onboardingStyles.providerGroup}>
          {lastKnown && (
            <p className={onboardingStyles.stepHint}>
              {t("onboardingProvidersLastKnown")}
            </p>
          )}
          <ul
            className={onboardingStyles.providerList}
            aria-label={
              lastKnown
                ? t("onboardingProvidersListLabelLastKnown")
                : t("onboardingProvidersListLabel")
            }
          >
            {rows.map((provider) => {
              const href = provider.installed
                ? undefined
                : setupUrl(provider.name);
              return (
                <li
                  key={provider.name}
                  className={onboardingStyles.providerRow}
                >
                  <span className={onboardingStyles.providerName}>
                    {provider.displayName}
                  </span>
                  <Badge tone={provider.installed ? "success" : "neutral"}>
                    {provider.installed
                      ? t("providersDetected")
                      : t("providersNotDetected")}
                  </Badge>
                  {href && (
                    <ExternalLink
                      href={href}
                      label={t("onboardingProvidersSetupLinkLabel", {
                        provider: provider.displayName,
                      })}
                    >
                      {t("onboardingProvidersSetupLink")}
                    </ExternalLink>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <div className={onboardingStyles.statusRow}>
        <p
          className={onboardingStyles.statusLine}
          role="status"
          aria-live="polite"
        >
          {loading ? (
            <>
              <Spinner size="small" />
              {announcement}
            </>
          ) : (
            <span className={onboardingStyles.visuallyHidden}>
              {announcement}
            </span>
          )}
        </p>
        <Button busy={loading} onClick={() => void refetch()}>
          {t("onboardingProvidersCheckAgain")}
        </Button>
      </div>
      <div className={onboardingStyles.extras}>
        <p className={onboardingStyles.stepHint}>
          {t("onboardingProvidersExtrasHint")}
        </p>
        <div className={onboardingStyles.linkRow}>
          {OPTIONAL_EXTRAS.map((extra) => (
            <ExternalLink key={extra.labelKey} href={extra.href}>
              {t(extra.labelKey)}
            </ExternalLink>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ProvidersStepActions({
  onNext,
  onSkip,
  isLastStep,
}: OnboardingStepProps) {
  const { t } = useI18n();
  return (
    <>
      <Button onClick={onSkip}>{t("onboardingSkip")}</Button>
      <Button variant="primary" onClick={onNext}>
        {isLastStep ? t("onboardingFinish") : t("onboardingNext")}
      </Button>
    </>
  );
}
