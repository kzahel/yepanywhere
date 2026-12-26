import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ArtifactServer } from "../artifacts/ArtifactServer.js";
import {
  hasPublicIngress,
  validateArtifactConfig,
  type ArtifactConfig,
} from "../artifacts/config.js";
import { configuredVhostNames } from "../artifacts/vhosts.js";
import {
  CommittedSettingsSaveError,
  type ServerSettingsService,
} from "../services/ServerSettingsService.js";

export interface ArtifactConfigWriterOptions {
  server: ArtifactServer;
  settings?: ServerSettingsService;
  locked: boolean;
}

/**
 * Rows that publish a path the current configuration does not, or to more
 * readers: without a link or password it needed, for another creator or
 * project, or at a public address it did not have.
 */
function newlyPublished(config: ArtifactConfig, current: ArtifactConfig) {
  const newAddress =
    (hasPublicIngress(config) && !hasPublicIngress(current)) ||
    (config.vhostPublicRoot !== undefined &&
      config.vhostPublicRoot !== current.vhostPublicRoot);
  return (config.vhostSites ?? []).filter((next) => {
    const site = current.vhostSites?.find((row) => row.name === next.name);
    return (
      newAddress ||
      !site ||
      site.path !== next.path ||
      // Who may publish the row, and what confines it, were checked for these.
      site.ownerUsername !== next.ownerUsername ||
      site.projectId !== next.projectId ||
      site.projectRoot !== next.projectRoot ||
      (next.public &&
        (!site.public || (site.passwordHash && !next.passwordHash)))
    );
  });
}

/**
 * Validate, apply and persist a whole artifact configuration, one change at a
 * time across every route that writes it, so two claims of one vhost name
 * cannot both succeed. `apply` returns an error response, or null once the
 * change is live and saved. A newly published path must be one its readers may
 * be served.
 */
export function createArtifactConfigWriter(
  options: ArtifactConfigWriterOptions,
) {
  let updating = false;
  async function apply(
    c: Context,
    input: unknown,
    afterSave?: (config: ArtifactConfig) => Promise<void>,
  ): Promise<Response | null> {
    if (options.locked || !options.settings)
      return c.json(
        { error: "Artifact configuration is controlled at launch" },
        409,
      );
    const admitted = new Set<string>();
    let config: ArtifactConfig;
    const requested = options.server.config;
    // Admission can wait minutes for discovery, so it does not hold the update.
    // Afterwards a change is made again from the configuration then current; a
    // whole configuration would undo what was saved meanwhile.
    for (;;) {
      if (
        updating ||
        (typeof input !== "function" && options.server.config !== requested)
      )
        return c.json(
          { error: "Artifact configuration is being updated" },
          409,
        );
      const next = readConfig(c, input);
      if (next instanceof Response) return next;
      config = next;
      const pending = newlyPublished(config, options.server.config).filter(
        (site) => !admitted.has(site.path),
      );
      if (!pending.length) break;
      for (const { name, path } of pending) {
        const allowed = await options.server.allowsPath(path);
        if (!allowed.ok)
          return c.json({ error: `${name}: ${allowed.error}` }, allowed.status);
        admitted.add(path);
      }
    }
    updating = true;
    const previous = options.server.config;
    try {
      try {
        // Validation has already applied the API's rules for omitted fields.
        await options.server.configure(config, "replace");
      } catch (error) {
        // A project app address holding the name is a lost race, not bad input.
        if (
          error instanceof Error &&
          /reserved by a project/.test(error.message)
        )
          return c.json({ error: error.message }, 409);
        throw error;
      }
      let durabilityError: CommittedSettingsSaveError | undefined;
      try {
        await options.settings.updateSettings({ artifactViewer: config });
      } catch (error) {
        if (!(error instanceof CommittedSettingsSaveError)) {
          await options.server.configure(previous, "replace");
          throw error;
        }
        durabilityError = error;
      }
      await afterSave?.(options.server.config);
      if (durabilityError) throw durabilityError;
      return null;
    } finally {
      updating = false;
    }
  }

  /** The validated configuration `input` asks for, or the refusal to answer. */
  function readConfig(c: Context, input: unknown): ArtifactConfig | Response {
    let config: ArtifactConfig;
    try {
      config = validateArtifactConfig(
        typeof input === "function" ? input(options.server.config) : input,
        options.server.config.expiryDays,
        options.server.config,
      );
      const requestHost = new URL(
        `http://${c.req.header("Host") ?? new URL(c.req.url).host}`,
      ).hostname;
      const clientBase = options.settings?.getSetting("yaClientBaseUrl");
      const yaHosts = [
        requestHost,
        clientBase ? new URL(clientBase).hostname : undefined,
      ];
      if (
        [config.localOrigin, config.publicOrigin].some(
          (origin) => origin && yaHosts.includes(new URL(origin).hostname),
        )
      ) {
        throw new Error("Artifacts require a different hostname from YA");
      }
      // A vhost may not shadow YA's own client or artifact host.
      const taken = [
        ...yaHosts,
        ...[config.localOrigin, config.publicOrigin].map(
          (origin) => origin && new URL(origin).hostname,
        ),
      ];
      const shadowed = config.vhostPublicRoot
        ? configuredVhostNames(config).find((name) =>
            taken.includes(`${name}.${config.vhostPublicRoot}`),
          )
        : undefined;
      if (shadowed)
        throw new Error(`The name "${shadowed}" is one of YA's own hosts`);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      return c.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Invalid artifact configuration",
        },
        400,
      );
    }
    return config;
  }
  return { apply };
}

export type ArtifactConfigWriter = ReturnType<
  typeof createArtifactConfigWriter
>;
