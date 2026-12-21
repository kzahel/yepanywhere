/**
 * An installed provider refused before any effect, with the user's next step.
 *
 * Lives beside the providers so one can refuse from `startSession` without
 * importing the supervisor's admission module; the supervisor re-exports it.
 */
export class ProviderStartupUnavailable extends Error {
  readonly outcome = "startup-unavailable";
}
