import type { NewSessionDefaults } from "@yep-anywhere/shared";
import { isUnsupportedProvider } from "../sdk/providers/unsupported-provider.js";
import type { ServerSettings } from "./server-settings.js";

function supportedOnly<T extends object>(byProvider: T): T {
  return Object.fromEntries(
    Object.entries(byProvider).filter(([name]) => !isUnsupportedProvider(name)),
  ) as T;
}

function supportedDefaults(defaults: NewSessionDefaults): NewSessionDefaults {
  const { provider, providers, ...rest } = defaults;
  return {
    ...rest,
    ...(provider && !isUnsupportedProvider(provider) ? { provider } : {}),
    ...(providers ? { providers: supportedOnly(providers) } : {}),
  };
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
    projectBoss,
    launchModelNames,
    clientDefaults,
    promptCacheKeepalive,
    cacheMissBilling,
    instructionRestoration,
    longContextEffortWarning,
  } = settings;
  if (newSessionDefaults)
    result.newSessionDefaults = supportedDefaults(newSessionDefaults);
  if (projectBoss)
    result.projectBoss = {
      ...projectBoss,
      ...(projectBoss.launch && {
        launch: supportedDefaults(projectBoss.launch),
      }),
      ...(projectBoss.workers && {
        workers: supportedDefaults(projectBoss.workers),
      }),
      ...(projectBoss.presets && {
        presets: projectBoss.presets.filter(
          ({ provider }) => !isUnsupportedProvider(provider),
        ),
      }),
    };
  if (launchModelNames)
    result.launchModelNames = Object.fromEntries(
      Object.entries(launchModelNames).filter(
        ([, { provider }]) => !isUnsupportedProvider(provider),
      ),
    );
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
