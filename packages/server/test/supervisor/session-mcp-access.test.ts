import type { SessionCreationProvenance } from "@yep-anywhere/shared";
import { expect, it } from "vitest";
import { sessionMcpAccess } from "../../src/supervisor/session-mcp-access.js";

const createdBy = (surface: SessionCreationProvenance["surface"]) => ({
  getMetadata: () => ({ creationProvenance: { surface } }),
});

it("withholds MCP servers only from agent-created sessions while the setting is on", () => {
  const withheld = { withoutMcpServers: true };
  expect(sessionMcpAccess(createdBy("api"), "s", undefined)).toEqual(withheld);
  expect(sessionMcpAccess(createdBy("api"), "s", true)).toEqual(withheld);
  expect(sessionMcpAccess(createdBy("api"), "s", false)).toEqual({});
  expect(sessionMcpAccess(createdBy("web"), "s", true)).toEqual({});
  expect(sessionMcpAccess(createdBy("desktop"), "s", true)).toEqual({});
});

it("withholds MCP servers from YA's own helper sessions, which save no client source", () => {
  const records = {
    getMetadata: () => undefined,
    creations: {
      getForSession: () => ({
        context: {
          owner: { kind: "superuser" },
          source: { kind: "internal", reason: "retitle" },
        },
      }),
    },
  };
  expect(sessionMcpAccess(records as never, "helper")).toEqual({
    withoutMcpServers: true,
  });
});
