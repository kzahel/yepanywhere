import type { ComponentType } from "react";
import type { MessageKey } from "../../i18n";

/**
 * Props passed to each onboarding step component.
 */
export interface OnboardingStepProps {
  /** Advance to the next step (or complete if last step) */
  onNext: () => void;
  /** Skip the current step (advances to next or completes) */
  onSkip: () => void;
  /** Whether this is the final step in the wizard */
  isLastStep: boolean;
}

/**
 * Configuration for an onboarding step.
 * Used to define the step registry in OnboardingWizard.
 */
export interface OnboardingStepConfig {
  /** Unique identifier for the step */
  id: string;
  /** Translation key of the title displayed at the top of the step */
  titleKey: MessageKey;
  /** The step's content, in the dialog body */
  component: ComponentType;
  /** The step's own actions (Skip, Next), in the dialog footer */
  actions: ComponentType<OnboardingStepProps>;
}
