import { ALL_PROVIDERS, type ProviderName } from "@yep-anywhere/shared";

export const UNSUPPORTED_PROVIDER_MESSAGE =
  "This provider is no longer supported. Start a new session with another provider to continue.";

/**
 * Saved records and older clients can name a provider this version removed.
 * Such a session must never continue under the default provider instead.
 */
export function isUnsupportedProvider(provider: unknown): boolean {
  return (
    typeof provider === "string" &&
    !ALL_PROVIDERS.includes(provider as ProviderName)
  );
}

export class UnsupportedProviderError extends Error {
  constructor() {
    super(UNSUPPORTED_PROVIDER_MESSAGE);
    this.name = "UnsupportedProviderError";
  }
}

export function assertProviderSupported(...providers: unknown[]): void {
  if (providers.some(isUnsupportedProvider))
    throw new UnsupportedProviderError();
}
