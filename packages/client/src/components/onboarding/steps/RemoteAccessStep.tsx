import onboardingStyles from "../OnboardingStep.module.css";
import { useNavigate } from "react-router-dom";
import { useRemoteBasePath } from "../../../hooks/useRemoteBasePath";
import { useI18n } from "../../../i18n";
import { Button, buttonClassName } from "../../ui/Button";
import type { OnboardingStepProps } from "../types";

const ANDROID_OPEN_TESTING_URL =
  "https://play.google.com/apps/testing/com.yepanywhere.mobile";
const CHROME_EXTENSION_URL =
  "https://chromewebstore.google.com/detail/yep-anywhere/dgeameddpnggdeenoekpiaacfghdodch";

/**
 * Onboarding step explaining remote access. It only informs: relay access
 * stays off until the user configures it in Settings.
 */
export function RemoteAccessStep() {
  const { t } = useI18n();

  return (
    <div className={onboardingStyles.stepContent}>
      <p className={onboardingStyles.stepDescription}>
        {t("onboardingRemoteRelayDescription")}
      </p>

      <div className={onboardingStyles.infoBox}>
        <h4>{t("onboardingRemoteRelayTitle")}</h4>
        <ul>
          <li>{t("onboardingRemoteRelayStepCredentials")}</li>
          <li>{t("onboardingRemoteRelayStepConnect")}</li>
          <li>{t("onboardingRemoteRelayStepEncryption")}</li>
        </ul>
      </div>

      <p className={onboardingStyles.stepHint}>
        {t("onboardingRemoteAlternatives")}
      </p>

      <div className={onboardingStyles.infoBox}>
        <h4>{t("onboardingRemoteCompanionsTitle")}</h4>
        <ul>
          <li>{t("onboardingRemoteCompanionBrowser")}</li>
          <li>{t("onboardingRemoteCompanionAndroid")}</li>
          <li>{t("onboardingRemoteCompanionChrome")}</li>
        </ul>
        <div className={onboardingStyles.linkRow}>
          <a
            className={buttonClassName()}
            href={ANDROID_OPEN_TESTING_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("onboardingRemoteAndroidLink")}
          </a>
          <a
            className={buttonClassName()}
            href={CHROME_EXTENSION_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("onboardingRemoteChromeLink")}
          </a>
        </div>
      </div>

      <p className={onboardingStyles.stepHint}>{t("onboardingRemoteHint")}</p>
    </div>
  );
}

export function RemoteAccessStepActions({
  onNext,
  onSkip,
  isLastStep,
}: OnboardingStepProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const basePath = useRemoteBasePath();

  const handleGoToSettings = () => {
    onNext(); // Complete onboarding first
    void navigate(`${basePath}/settings/remote`);
  };

  return (
    <>
      <Button onClick={onSkip}>
        {isLastStep ? t("onboardingSkipAndFinish") : t("onboardingSkip")}
      </Button>
      <Button variant="primary" onClick={handleGoToSettings}>
        {t("onboardingRemoteSetUp")}
      </Button>
    </>
  );
}
