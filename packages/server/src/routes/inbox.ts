import { Hono } from "hono";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import {
  createInboxSnapshotReader,
  type InboxDeps,
} from "../services/inbox-snapshot.js";
import { readsCreatedSessionParents } from "../sessions/created-session-parent-read.js";
import { accessibleProjectIdsForRequest } from "./global-sessions.js";
import {
  recordSessionListPhases,
  sessionListTiming,
} from "./session-list-timing.js";

export function createInboxRoutes(
  deps: InboxDeps | ReturnType<typeof createInboxSnapshotReader>,
): Hono {
  const routes = new Hono();
  routes.use("*", sessionListTiming("inbox"));
  const { read: readInbox } =
    "read" in deps ? deps : createInboxSnapshotReader(deps);
  routes.get("/", async (c) => {
    const hidden = c.req.query("includeHidden");
    const response = await readInbox({
      filterProjectId: c.req.query("projectId"),
      accessibleProjectIds: accessibleProjectIdsForRequest(c),
      includeHidden: hidden === "1" || hidden === "true",
      includeCreators: readsCreatedSessionParents(principalFor(c)),
      useRetained: c.req.query("summaryMode") === "retained",
      recordPhases: (phases) => recordSessionListPhases(c, phases),
    });
    return c.json(response);
  });
  return routes;
}
