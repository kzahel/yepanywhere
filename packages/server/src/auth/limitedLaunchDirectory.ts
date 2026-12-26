import { realpath } from "node:fs/promises";
import type { LimitedUserGrants, UrlProjectId } from "@yep-anywhere/shared";
import { decodeProjectId, encodeProjectId } from "../projects/paths.js";
import { isSameProjectId } from "../projects/projectEquivalence.js";
import { sandboxWorkingProjectPath } from "../sessions/session-sandbox-inheritance.js";
import { levelFor } from "./limitedUserPolicy.js";

/**
 * The project a limited user's launch from an existing session is admitted
 * under, or null when they may not start sessions where it would run.
 * `projectId` is the project the session is listed in, already authorized.
 *
 * Contract: topics/limited-users.md § Delivery v1 — Authorization.
 *
 * A sandboxed session keeps the directory it was created with when it is moved
 * to another project, and its successors write there. A grant on the project
 * it moved to says nothing about that directory, so it needs its own. So does
 * a git worktree whose sessions are listed under the project it belongs to:
 * `workProjectId` names that folder.
 */
export async function limitedLaunchProject(
  grants: LimitedUserGrants,
  projectId: UrlProjectId,
  metadata: Parameters<typeof sandboxWorkingProjectPath>[0],
  workProjectId: UrlProjectId = projectId,
): Promise<UrlProjectId | null> {
  const listedPath = decodeProjectId(projectId);
  const launchPath = sandboxWorkingProjectPath(
    metadata,
    decodeProjectId(workProjectId),
  );
  const launchProjectId = encodeProjectId(launchPath);
  if (launchPath === listedPath || isSameProjectId(launchProjectId, projectId))
    return projectId;
  // The sandbox records the resolved path, so a project reached through a
  // link differs in spelling only. A new session there runs in the same place.
  if ((await realpath(listedPath).catch(() => null)) === launchPath)
    return projectId;
  return levelFor(grants, launchProjectId) === "new-session"
    ? launchProjectId
    : null;
}
