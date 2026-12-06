import onboardingStyles from "./OnboardingStep.module.css";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import {
  ProvidersStep,
  ProvidersStepActions,
  RemoteAccessStep,
  RemoteAccessStepActions,
  ThemeStep,
  ThemeStepActions,
} from "./steps";
import type { OnboardingStepConfig } from "./types";

/**
 * Extensible step registry - add new steps here.
 * The order in this array determines the wizard flow.
 */
const ONBOARDING_STEPS: OnboardingStepConfig[] = [
  {
    id: "providers",
    titleKey: "onboardingProvidersTitle",
    component: ProvidersStep,
    actions: ProvidersStepActions,
  },
  {
    id: "theme",
    titleKey: "onboardingThemeTitle",
    component: ThemeStep,
    actions: ThemeStepActions,
  },
  {
    id: "remote-access",
    titleKey: "onboardingRemoteTitle",
    component: RemoteAccessStep,
    actions: RemoteAccessStepActions,
  },
];

interface OnboardingWizardProps {
  /** Called when onboarding is complete (finished or skipped) */
  onComplete: () => void;
}

/**
 * Multi-step onboarding wizard shown on first launch.
 * Guides users through initial setup: detected coding agents, theme selection
 * and remote access info. Every step is informational or reversible; Skip
 * advances and Skip all finishes without enabling anything on the server.
 */
export function OnboardingWizard({ onComplete }: OnboardingWizardProps) {
  const { t } = useI18n();
  const [currentStepIndex, setCurrentStepIndex] = useState(0);
  const contentRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownStepRef = useRef(currentStepIndex);

  // The control that changed the step may be gone (Back on step 1), so focus
  // lands on the new step's title, read from its top, instead of on <body>.
  useEffect(() => {
    if (shownStepRef.current === currentStepIndex) return;
    shownStepRef.current = currentStepIndex;
    if (contentRef.current) contentRef.current.scrollTop = 0;
    headingRef.current?.focus({ preventScroll: true });
  }, [currentStepIndex]);

  const currentStep = ONBOARDING_STEPS[currentStepIndex];

  // Guard against undefined (shouldn't happen in practice)
  if (!currentStep) {
    onComplete();
    return null;
  }

  const isLastStep = currentStepIndex === ONBOARDING_STEPS.length - 1;
  const StepComponent = currentStep.component;
  const StepActions = currentStep.actions;

  const handleNext = () => {
    if (isLastStep) {
      onComplete();
    } else {
      setCurrentStepIndex((prev) => prev + 1);
    }
  };

  const handleSkip = () => {
    if (isLastStep) {
      onComplete();
    } else {
      setCurrentStepIndex((prev) => prev + 1);
    }
  };

  const handleSkipAll = () => {
    onComplete();
  };

  const handleBack = () => {
    if (currentStepIndex > 0) {
      setCurrentStepIndex((prev) => prev - 1);
    }
  };

  const isFirstStep = currentStepIndex === 0;

  return (
    <Dialog
      title={t("onboardingWelcomeTitle")}
      description={t("onboardingStepProgress", {
        current: currentStepIndex + 1,
        total: ONBOARDING_STEPS.length,
      })}
      size="medium"
      onClose={handleSkipAll}
      contentRef={contentRef}
      footerStart={
        <>
          {/* The last step's own Skip finishes, so Skip all would repeat it. */}
          {!isLastStep && (
            <Button variant="ghost" onClick={handleSkipAll}>
              {t("onboardingSkipAll")}
            </Button>
          )}
          {!isFirstStep && (
            <Button onClick={handleBack}>{t("onboardingBack")}</Button>
          )}
        </>
      }
      footer={
        <StepActions
          onNext={handleNext}
          onSkip={handleSkip}
          isLastStep={isLastStep}
        />
      }
    >
      <h2 ref={headingRef} tabIndex={-1} className={onboardingStyles.stepTitle}>
        {t(currentStep.titleKey)}
      </h2>
      <StepComponent />
    </Dialog>
  );
}
