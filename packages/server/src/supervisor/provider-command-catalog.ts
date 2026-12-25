import {
  hasInvocationCandidate,
  type SlashCommand,
} from "@yep-anywhere/shared";
import type { UserMessage } from "../sdk/types.js";
import type { ProcessIdentity } from "./process-lifecycle-state.js";

export interface ProviderCommandCatalogOptions {
  /** Function to get supported slash commands (SDK 0.2.7+) */
  supportedCommandsFn?: () => Promise<SlashCommand[]>;
  onCommandsObserved?: (
    sessionId: string,
    commands: SlashCommand[],
  ) => Promise<void>;
}

/** The slash commands one provider last listed, with at most one read open. */
export class ProviderCommandCatalog {
  private supportedCommandsCache: SlashCommand[] | null = null;
  private supportedCommandsRefreshInFlight: Promise<
    SlashCommand[] | null
  > | null = null;

  constructor(
    private readonly identity: ProcessIdentity,
    private readonly options: ProviderCommandCatalogOptions,
  ) {}

  get supported(): boolean {
    return this.options.supportedCommandsFn !== undefined;
  }

  get cached(): SlashCommand[] | null {
    return this.supportedCommandsCache;
  }

  /** Report an inventory the provider pushed; adopt it once that settles. */
  reportInventory(commands: SlashCommand[]): Promise<void> | undefined {
    return this.options.onCommandsObserved?.(this.identity.sessionId, commands);
  }

  adopt(commands: SlashCommand[]): void {
    this.supportedCommandsCache = commands;
  }

  async prime(): Promise<SlashCommand[] | null> {
    if (!this.options.supportedCommandsFn) {
      return null;
    }
    if (this.supportedCommandsRefreshInFlight !== null) {
      return this.supportedCommandsRefreshInFlight;
    }

    const refresh = this.options
      .supportedCommandsFn()
      .then(async (commands) => {
        await this.options.onCommandsObserved?.(
          this.identity.sessionId,
          commands,
        );
        this.supportedCommandsCache = commands;
        return commands;
      })
      .finally(() => {
        if (this.supportedCommandsRefreshInFlight === refresh) {
          this.supportedCommandsRefreshInFlight = null;
        }
      });
    this.supportedCommandsRefreshInFlight = refresh;
    return refresh;
  }

  async primeForMessage(message: UserMessage): Promise<void> {
    if (!hasInvocationCandidate(message.text)) {
      return;
    }
    await this.prime();
  }
}
