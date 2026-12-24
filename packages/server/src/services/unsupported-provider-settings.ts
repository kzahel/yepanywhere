import { isUnsupportedProvider } from "../sdk/providers/unsupported-provider.js";
import type { ServerSettings } from "./ServerSettingsService.js";

function supportedOnly<T extends object>(byProvider: T): T {
  return Object.fromEntries(
    Object.entries(byProvider).filter(([name]) => !isUnsupportedProvider(name)),
  ) as T;
}

/**
 * Drop saved choices for providers this version removed. The settings parsers
 * refuse an unknown name, so one left in a map would reset that whole setting
 * on load, or make every later save of it fail.
 */
export function withoutUnsupportedProviders(
  settings: ServerSettings,
): ServerSettings {
  const result = { ...settings };
  const {
    newSessionDefaults,
    clientDefaults,
    promptCacheKeepalive,
    cacheMissBilling,
    instructionRestoration,
    longContextEffortWarning,
  } = settings;
  if (newSessionDefaults) {
    const { provider, providers, ...rest } = newSessionDefaults;
    result.newSessionDefaults = {
      ...rest,
      ...(provider && !isUnsupportedProvider(provider) ? { provider } : {}),
      ...(providers ? { providers: supportedOnly(providers) } : {}),
    };
  }
  if (clientDefaults?.steerNowDefaultByProvider)
    result.clientDefaults = {
      ...clientDefaults,
      steerNowDefaultByProvider: supportedOnly(
        clientDefaults.steerNowDefaultByProvider,
      ),
    };
  if (promptCacheKeepalive?.providers)
    result.promptCacheKeepalive = {
      ...promptCacheKeepalive,
      providers: supportedOnly(promptCacheKeepalive.providers),
    };
  if (cacheMissBilling?.providerFreshWindowMinutes)
    result.cacheMissBilling = {
      ...cacheMissBilling,
      providerFreshWindowMinutes: supportedOnly(
        cacheMissBilling.providerFreshWindowMinutes,
      ),
    };
  if (instructionRestoration?.providers)
    result.instructionRestoration = {
      ...instructionRestoration,
      providers: supportedOnly(instructionRestoration.providers),
    };
  if (longContextEffortWarning?.providers)
    result.longContextEffortWarning = {
      ...longContextEffortWarning,
      providers: supportedOnly(longContextEffortWarning.providers),
    };
  return result;
}
