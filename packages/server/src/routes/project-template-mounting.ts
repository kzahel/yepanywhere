import type { HttpBindings } from "@hono/node-server";
import type { LimitedUserGrants } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import type { SessionMetadataService } from "../metadata/index.js";
import { TemplateCreationService } from "../projects/TemplateCreationService.js";
import { TemplateSourceService } from "../projects/TemplateSourceService.js";
import { createProjectTemplateSourceRoutes } from "./project-template-source.js";
import { createProjectTemplateRoutes } from "./project-templates.js";

/** The AppOptions service the project template routes read. */
interface ProjectTemplateMountOptions {
  sessionMetadataService?: SessionMetadataService;
}

interface ProjectTemplateMountDeps {
  effectiveDataDir: string;
  getActiveLimitedGrants: (username: string) => LimitedUserGrants | null;
}

/**
 * Builds the project template services, restores the creators of sessions a
 * template started, and mounts the template routes. The caller closes the
 * returned creation service.
 */
export function mountProjectTemplateRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: ProjectTemplateMountOptions,
  { effectiveDataDir, getActiveLimitedGrants }: ProjectTemplateMountDeps,
): TemplateCreationService {
  const templateSources = new TemplateSourceService(effectiveDataDir);
  const templateCreations = new TemplateCreationService(
    effectiveDataDir,
    templateSources,
  );
  // Restore the creator a queued preparation start failed to record, so the
  // session reaches its user's sidebar group and ownership-based reads.
  if (options.sessionMetadataService) {
    const metadata = options.sessionMetadataService;
    void templateCreations
      .startedSessionOwners()
      .then(async (owners) => {
        for (const { sessionId, ownerUsername } of owners) {
          if (metadata.getMetadata(sessionId)?.createdByUser) continue;
          await metadata.recordSessionCreator(sessionId, ownerUsername);
        }
      })
      .catch((error: unknown) => {
        console.error(
          "[TemplateCreation] Failed to restore preparation session creators:",
          error,
        );
      });
  }
  app.route(
    "/api",
    createProjectTemplateSourceRoutes(effectiveDataDir, templateSources),
  );
  app.route(
    "/api",
    createProjectTemplateRoutes(
      templateSources,
      templateCreations,
      async (context, path, body, method = "POST") => {
        const headers = new Headers(context.req.raw.headers);
        headers.set("Content-Type", "application/json");
        headers.delete("Content-Length");
        // In-process responses are consumed directly, without fetch's decompression.
        headers.delete("Accept-Encoding");
        return app.request(
          new Request(new URL(path, context.req.url), {
            method,
            headers,
            // The dispatcher accepts only POST | PUT, defaulting to POST;
            // Oxlint's no-invalid-fetch-options incorrectly assumes GET here.
            body: JSON.stringify(body),
          }),
          undefined,
          context.env,
        );
      },
      getActiveLimitedGrants,
    ),
  );
  return templateCreations;
}
