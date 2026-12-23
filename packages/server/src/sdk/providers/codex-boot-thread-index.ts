import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { getLogger } from "../../logging/logger.js";
import { getProviderSqliteWorker } from "../../storage/provider-sqlite-worker-host.js";

/**
 * Give a boot home the operator's finished thread index when its own is
 * missing or unfinished. Codex otherwise indexes the whole linked rollout
 * tree before answering `initialize`, which outlasts the launch deadline on a
 * large tree. Failure leaves Codex to build the index itself. Contract:
 * topics/session-boot-instructions.md#codex-thread-index.
 */
export async function seedCodexThreadIndex(
  operatorHome: string,
  home: string,
): Promise<void> {
  const log = getLogger();
  const snapshotPath = join(home, `.thread-index.${randomUUID()}`);
  try {
    const outcome = await getProviderSqliteWorker().run<string>({
      op: "codex.seedThreadIndex",
      operatorHome,
      home,
      snapshotPath,
    });
    if (outcome !== "ready")
      log.info({ home, outcome }, "Codex boot home thread index seed");
  } catch (error) {
    log.warn(
      { err: error, home },
      "Could not seed the Codex boot home's thread index; Codex will build it, which can exceed the launch deadline",
    );
  } finally {
    // Also covers a worker terminated mid-copy.
    await rm(snapshotPath, { force: true });
    await rm(`${snapshotPath}-journal`, { force: true });
  }
}
