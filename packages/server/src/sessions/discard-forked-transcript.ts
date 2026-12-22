import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { CLAUDE_PROJECTS_DIR } from "../projects/paths.js";

/**
 * Remove a just-forked transcript. Codex reports its rollout path; Claude's
 * fork lands as `<id>.jsonl` in one Claude project directory, and session
 * ids are unique UUIDs, so every project directory is checked.
 */
export async function discardForkedTranscript(
  sessionId: string,
  filePath: string | undefined,
): Promise<void> {
  if (filePath) {
    await rm(filePath, { force: true });
    return;
  }
  const projects = await readdir(CLAUDE_PROJECTS_DIR).catch(() => []);
  await Promise.all(
    projects.map((project) =>
      rm(join(CLAUDE_PROJECTS_DIR, project, `${sessionId}.jsonl`), {
        force: true,
      }),
    ),
  );
}
