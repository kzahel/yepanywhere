import { antigravityAllSessionsDirs } from "../../sdk/providers/antigravity-runtime.js";
import type { NativeSessionCatalogAdapter } from "../catalog-types.js";
import type { ProviderCatalogFamily } from "../provider-catalog-family.js";
import { AcceptedStoreIndex } from "./accepted-store-index.js";
import { AntigravitySessionCatalogAdapter } from "./antigravity-catalog-adapter.js";
import { CopilotSessionCatalogAdapter } from "./copilot-catalog-adapter.js";
import {
  GrokSessionCatalogAdapter,
  type GrokStoreIndex,
} from "./grok-catalog-adapter.js";
import {
  OpenCodeSessionCatalogAdapter,
  type OpenCodeStoreIndex,
} from "./opencode-catalog-adapter.js";
import { PiSessionCatalogAdapter } from "./pi-catalog-adapter.js";

export interface NativeCatalogOptions {
  grokSessionsDir?: string;
  piSessionsDir?: string;
  antigravitySessionsDir?: string;
  copilotSessionsDir?: string;
  openCodeStorageDir?: string;
  openCodeDatabasePath?: string;
}

/** One catalog owner's facts about its stores, one index for each. */
export class NativeCatalogIndexes {
  readonly grok = new AcceptedStoreIndex<GrokStoreIndex>();
  readonly openCode = new AcceptedStoreIndex<OpenCodeStoreIndex>();

  clear(): void {
    this.grok.clear();
    this.openCode.clear();
  }
}

const factories = {
  copilot: (options: NativeCatalogOptions) =>
    new CopilotSessionCatalogAdapter(options.copilotSessionsDir),
  grok: (options: NativeCatalogOptions, indexes?: NativeCatalogIndexes) =>
    new GrokSessionCatalogAdapter(
      { sessionsDir: options.grokSessionsDir },
      indexes?.grok,
    ),
  pi: (options: NativeCatalogOptions) =>
    new PiSessionCatalogAdapter({ sessionsDir: options.piSessionsDir }),
  opencode: (options: NativeCatalogOptions, indexes?: NativeCatalogIndexes) =>
    new OpenCodeSessionCatalogAdapter(
      {
        storageDir: options.openCodeStorageDir,
        databasePath: options.openCodeDatabasePath,
      },
      indexes?.openCode,
    ),
  antigravity: (options: NativeCatalogOptions) =>
    antigravityAllSessionsDirs(options.antigravitySessionsDir).map(
      (sessionsDir) => new AntigravitySessionCatalogAdapter({ sessionsDir }),
    ),
};

/** Register native discovery once; execution, auth and history remain provider-owned. */
export function nativeCatalogAdapters(
  families: readonly ProviderCatalogFamily[],
  options: NativeCatalogOptions = {},
  indexes?: NativeCatalogIndexes,
): NativeSessionCatalogAdapter[] {
  return Object.entries(factories).flatMap<NativeSessionCatalogAdapter>(
    ([family, create]) => {
      if (!families.includes(family as ProviderCatalogFamily)) return [];
      const created = create(options, indexes);
      return Array.isArray(created) ? created : [created];
    },
  );
}
