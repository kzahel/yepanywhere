/**
 * RemoteAccessService manages the Remote Access account: its SRP identity and
 * verifier (never the password), whether logins are accepted, and whether the
 * server also holds a relay connection.
 *
 * State is persisted to `remote-access.json` across restarts. In Direct-only
 * mode that file has no `relay` object: a server from before Direct-only mode
 * ignores the fields it does not know and connects wherever `relay` points.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isValidRelayUsername, normalizeRelayUrl } from "@yep-anywhere/shared";
import { z } from "zod";
import { generateVerifier } from "../crypto/srp-server.js";
import {
  OWNER_READ_WRITE_FILE_MODE,
  enforceOwnerReadWriteFilePermissions,
} from "../utils/filePermissions.js";
import { createCoalescingSaver } from "../lib/coalescingSaver.js";
import { writeFileAtomically } from "../utils/writeFileAtomically.js";

const CURRENT_VERSION = 1;

export interface RelayConfig {
  /** Relay server URL (e.g., wss://relay.yepanywhere.com/ws) */
  url: string;
  /** Username for relay registration (also used as SRP identity) */
  username: string;
}

interface RemoteAccessCredentials {
  /** SRP salt (hex string) */
  salt: string;
  /** SRP verifier (hex string) */
  verifier: string;
  /** When credentials were created */
  createdAt: string;
  /** Username they were created for; files from older servers omit it. */
  username?: string;
}

export interface RemoteAccessState {
  /** Schema version for future migrations */
  version: number;
  /** Whether remote access is enabled */
  enabled: boolean;
  /** SRP identity of the superuser, with or without a relay. */
  username?: string;
  /** False is Direct-only. Files from older servers omit it. */
  relayEnabled?: boolean;
  /** Last relay URL, kept for switching back out of Direct-only mode. */
  savedRelayUrl?: string;
  /** SRP credentials (undefined = not configured) */
  credentials?: RemoteAccessCredentials;
  /** The relay to register with; present only in relay mode. */
  relay?: RelayConfig;
}

/** The configuration as `GET /api/remote-access/config` reports it. */
export interface RemoteAccessPublicConfig {
  /** Remote Access logins are accepted. */
  enabled: boolean;
  /** An account with a password exists, enabled or not. */
  configured: boolean;
  username: string | null;
  /** False in Direct-only mode, and before any relay was configured. */
  relayEnabled: boolean;
  savedRelayUrl: string | null;
}

export interface ConfigureRemoteAccessOptions {
  /** Defaults to the current username. */
  username?: string;
  /** Defaults to the current mode. */
  relayEnabled?: boolean;
  /** Defaults to the current or last saved relay. Relay mode only. */
  relayUrl?: string;
}

export interface RemoteAccessServiceOptions {
  /** Directory to store state (defaults to dataDir) */
  dataDir: string;
}

const nonEmpty = z.string().min(1);
const persistedStateSchema = z.object({
  version: z.number(),
  enabled: z.boolean(),
  username: nonEmpty.optional(),
  relayEnabled: z.boolean().optional(),
  savedRelayUrl: nonEmpty.optional(),
  credentials: z
    .object({
      salt: nonEmpty,
      verifier: nonEmpty,
      createdAt: z
        .string()
        .refine((value) => Number.isFinite(Date.parse(value)), {
          message: "Invalid date",
        }),
      username: nonEmpty.optional(),
    })
    .optional(),
  relay: z.object({ url: nonEmpty, username: nonEmpty }).optional(),
});

/** Why a name cannot be the Remote Access username, or null when it can. */
export function remoteAccessUsernameError(username: string): string | null {
  if (username.length < 3) return "Username must be at least 3 characters";
  if (username.length > 32) return "Username must be at most 32 characters";
  if (!isValidRelayUsername(username))
    return "Username can only contain lowercase letters, numbers, and hyphens (no leading/trailing hyphen)";
  return null;
}

function assertUsername(username: string): void {
  const error = remoteAccessUsernameError(username);
  if (error) throw new Error(error);
}

/**
 * Reconcile a file an older server may have rewritten. It keeps the fields it
 * does not know but updates only `relay` and `credentials`, so `relay`, when
 * present, names the last identity configured.
 */
function reconcileLoadedState(loaded: RemoteAccessState): RemoteAccessState {
  const { relay } = loaded;
  // Relay mode without a relay: an older server removed the relay, which was
  // its way to remove the account.
  const username =
    relay?.username ??
    (loaded.relayEnabled === true ? undefined : loaded.username);
  const state: RemoteAccessState = {
    version: CURRENT_VERSION,
    enabled: loaded.enabled,
    username,
    relayEnabled: relay !== undefined && loaded.relayEnabled !== false,
    savedRelayUrl: relay?.url ?? loaded.savedRelayUrl,
    credentials: loaded.credentials && {
      ...loaded.credentials,
      username: loaded.credentials.username ?? username,
    },
  };
  if (state.relayEnabled) state.relay = relay;
  return state;
}

/** Relay mode's fields, on `url`, else the current or last saved relay. */
function relayModeFields(
  state: RemoteAccessState,
  username: string,
  url: string | undefined,
) {
  const chosen = url ?? state.relay?.url ?? state.savedRelayUrl;
  if (chosen === undefined) throw new Error("Relay URL is required");
  const relayUrl = normalizeRelayUrl(chosen);
  return {
    username,
    relayEnabled: true,
    savedRelayUrl: relayUrl,
    relay: { url: relayUrl, username },
  };
}

export class RemoteAccessService {
  private state: RemoteAccessState;
  private dataDir: string;
  private filePath: string;
  private saver = createCoalescingSaver(() => this.doSave());
  /** Settles with the last queued mutation; never rejects. */
  private mutations: Promise<unknown> = Promise.resolve();

  /** Wait for changes and saves already queued. */
  async waitForPendingWrites(): Promise<void> {
    await this.mutations;
    await this.saver.idle();
  }

  constructor(options: RemoteAccessServiceOptions) {
    this.dataDir = options.dataDir;
    this.filePath = path.join(this.dataDir, "remote-access.json");
    this.state = { version: CURRENT_VERSION, enabled: false };
  }

  /**
   * Initialize the service by loading state from disk.
   * Creates the data directory if it doesn't exist.
   */
  async initialize(): Promise<void> {
    try {
      await fs.mkdir(this.dataDir, { recursive: true });
      await enforceOwnerReadWriteFilePermissions(
        this.filePath,
        "[RemoteAccessService]",
      );

      const content = await fs.readFile(this.filePath, "utf-8");
      const parsed = persistedStateSchema.parse(JSON.parse(content));

      if (parsed.version === CURRENT_VERSION) {
        this.state = reconcileLoadedState(parsed);
      } else {
        // Future: handle migrations
        this.state = {
          version: CURRENT_VERSION,
          enabled: parsed.enabled,
          credentials: parsed.credentials,
        };
        await this.saver.flush();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Fail closed rather than start with remote access unconfigured,
        // which would silently discard the relay credential
        // (topics/security.md; auth.json has the same rule).
        throw new Error(
          `[RemoteAccessService] ${this.filePath} is unreadable (${error instanceof Error ? error.message : String(error)}). ` +
            "Refusing to start without its remote access credential. Restore " +
            "the file, or delete it to deliberately reset remote access.",
        );
      }
      this.state = { version: CURRENT_VERSION, enabled: false };
    }
  }

  /** Whether Remote Access logins are accepted, over a relay or directly. */
  isEnabled(): boolean {
    return this.state.enabled && this.isConfigured();
  }

  /**
   * Whether the current username has a password (even if disabled). A
   * verifier made for another username does not count.
   */
  isConfigured(): boolean {
    const { credentials, username } = this.state;
    return !!credentials && !!username && credentials.username === username;
  }

  /** The SRP identity of the superuser. */
  getUsername(): string | null {
    return this.state.username ?? null;
  }

  /**
   * Get the SRP credentials for authentication.
   * Returns null if not configured.
   */
  getCredentials(): { salt: string; verifier: string } | null {
    if (!this.state.credentials || !this.isConfigured()) return null;
    return {
      salt: this.state.credentials.salt,
      verifier: this.state.credentials.verifier,
    };
  }

  /** When the password was set. An owner login from before it is void. */
  getCredentialsCreatedAtMs(): number | null {
    const { credentials } = this.state;
    return credentials ? Date.parse(credentials.createdAt) : null;
  }

  /**
   * Get the current configuration state (for API responses).
   */
  getConfig(): RemoteAccessPublicConfig {
    return {
      enabled: this.isEnabled(),
      configured: this.isConfigured(),
      username: this.getUsername(),
      relayEnabled: this.isRelayEnabled(),
      savedRelayUrl: this.getSavedRelayUrl(),
    };
  }

  /**
   * Set the password, and with it optionally the username and relay mode, as
   * one change. Enables Remote Access. Stores the SRP verifier, never the
   * password.
   */
  async configure(
    password: string,
    options: ConfigureRemoteAccessOptions = {},
  ): Promise<void> {
    await this.mutate(async (state) => {
      const username = options.username ?? state.username;
      if (!username) {
        throw new Error(
          "A username is required: configure the relay first, or choose a username",
        );
      }
      assertUsername(username);
      if (!password || password.length < 8) {
        throw new Error("Password must be at least 8 characters");
      }
      const mode =
        (options.relayEnabled ?? state.relayEnabled)
          ? relayModeFields(state, username, options.relayUrl)
          : { username, relayEnabled: false, relay: undefined };

      const { salt, verifier } = await generateVerifier(username, password);
      return {
        ...state,
        ...mode,
        enabled: true,
        credentials: {
          salt,
          verifier,
          createdAt: new Date().toISOString(),
          username,
        },
      };
    });
  }

  /**
   * Enable remote access (must be configured first).
   */
  async enable(): Promise<void> {
    await this.mutate((state) => {
      if (!this.isConfigured()) {
        throw new Error("Must configure credentials before enabling");
      }
      return { ...state, enabled: true };
    });
  }

  /**
   * Disable remote access (keeps credentials for re-enabling).
   */
  async disable(): Promise<void> {
    await this.mutate((state) => ({ ...state, enabled: false }));
  }

  /**
   * Clear the password and disable remote access. Keeps the username and
   * relay settings.
   */
  async clearCredentials(): Promise<void> {
    await this.mutate((state) => ({
      ...state,
      enabled: false,
      credentials: undefined,
    }));
  }

  /** Whether this server uses a relay; false in Direct-only mode. */
  isRelayEnabled(): boolean {
    return this.state.relayEnabled === true;
  }

  /** The relay in use, or null when there is none (Direct-only mode). */
  getRelayConfig(): RelayConfig | null {
    return this.state.relay ? { ...this.state.relay } : null;
  }

  /** The relay in use, else the last one used before Direct-only mode. */
  getSavedRelayUrl(): string | null {
    return this.state.relay?.url ?? this.state.savedRelayUrl ?? null;
  }

  /**
   * The relay the server should stay connected to: the configured relay
   * while Remote Access is enabled, else none. Disabling keeps the settings
   * for re-enabling but holds no relay connection.
   */
  getActiveRelayConfig(): RelayConfig | null {
    return this.isEnabled() ? this.getRelayConfig() : null;
  }

  /**
   * Set the relay and username, leaving Direct-only mode. A new username has
   * no password until configure() sets one.
   */
  async setRelayConfig(config: RelayConfig): Promise<void> {
    await this.mutate((state) => {
      assertUsername(config.username);
      return {
        ...state,
        ...relayModeFields(state, config.username, config.url),
      };
    });
  }

  /**
   * Switch between relay and Direct-only mode, keeping the account. Turning
   * the relay on uses `url`, else the last saved one.
   */
  async setRelayEnabled(enabled: boolean, url?: string): Promise<void> {
    await this.mutate((state) => {
      if (!state.username) {
        throw new Error(
          "A username is required before changing how the relay is used",
        );
      }
      return enabled
        ? { ...state, ...relayModeFields(state, state.username, url) }
        : { ...state, relayEnabled: false, relay: undefined };
    });
  }

  /** Remove the account: relay, username and password. */
  async clearRelayConfig(): Promise<void> {
    await this.mutate((state) => ({
      version: state.version,
      enabled: false,
      relayEnabled: false,
    }));
  }

  /**
   * Run one change after every earlier one, and resolve once it is on disk.
   * A change that cannot be saved is undone, in case a restart would load
   * something other than what this server enforces.
   */
  private mutate(
    change: (
      state: RemoteAccessState,
    ) => RemoteAccessState | Promise<RemoteAccessState>,
  ): Promise<void> {
    const run = this.mutations.then(async () => {
      const previous = this.state;
      this.state = await change(previous);
      try {
        await this.saver.flush();
      } catch (error) {
        this.state = previous;
        // The failed write may still have been published.
        await this.saver.flush().catch(() => {});
        throw error;
      }
    });
    this.mutations = run.catch(() => {});
    return run;
  }

  private async doSave(): Promise<void> {
    const content = JSON.stringify(this.state, null, 2);
    // Atomic: an in-place write interrupted by shutdown leaves an empty file.
    await writeFileAtomically(this.filePath, content, {
      mode: OWNER_READ_WRITE_FILE_MODE,
      durable: true,
    });
    await enforceOwnerReadWriteFilePermissions(
      this.filePath,
      "[RemoteAccessService]",
    );
  }
}
