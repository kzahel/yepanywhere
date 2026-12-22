import type {
  ApiCreator,
  ApiReceipt,
} from "../../src/core-api/command-contracts.js";
import { profileSessionRelationships } from "../../src/sessions/SessionRelationshipWriter.js";
import type { SqliteDatabase } from "../../src/storage/sqlite.js";

/** Commits a creator fact exactly as the v0 receipt owner does. */
export function recordCreation(
  database: SqliteDatabase,
  id: string,
  childId: string,
  creator: ApiCreator,
) {
  const writer = profileSessionRelationships(database);
  const receipt: ApiReceipt = {
    id,
    requestId: `request-${id}`,
    kind: "createSession",
    state: "accepted",
    projectId: "project",
    sessionId: childId,
    creator,
    destinationServerId: writer.serverId,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    delivery: "consumed",
    completion: "unknown",
  };
  database.transaction(() => writer.receiptWithinTransaction(receipt));
}

export function localCreator(database: SqliteDatabase, sessionId: string) {
  return {
    serverId: profileSessionRelationships(database).serverId,
    sessionId,
    launchId: `launch-${sessionId}`,
    principal: { kind: "superuser" },
  } satisfies ApiCreator;
}
