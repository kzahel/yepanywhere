import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexSessionScanner } from "../../src/projects/codex-scanner.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { EventBus } from "../../src/watcher/EventBus.js";

function rolloutMetaLine(id: string, cwd: string, timestamp: string): string {
  return `${JSON.stringify({
    type: "session_meta",
    timestamp,
    payload: { id, cwd, timestamp },
  })}\n`;
}

describe("Codex write-storm incremental scan & livelock prevention", () => {
  let root: string;
  let claudeDir: string;
  let codexDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ya-codex-storm-"));
    claudeDir = join(root, "claude-projects");
    codexDir = join(root, "codex-sessions");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("scans only the dirty date directory without re-visiting historical date dirs", async () => {
    const projectA = join(root, "proj-a");
    const projectB = join(root, "proj-b");
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });

    // Seed 12 historical date directories.
    for (let day = 1; day <= 12; day += 1) {
      const dir = join(codexDir, "2025", "01", String(day).padStart(2, "0"));
      await mkdir(dir, { recursive: true });
      const file = join(
        dir,
        `rollout-2025-01-${String(day).padStart(2, "0")}-hist-${day}.jsonl`,
      );
      await writeFile(
        file,
        rolloutMetaLine(`hist-${day}`, projectA, "2025-01-01T00:00:00.000Z"),
      );
    }

    const todayDir = join(codexDir, "2026", "12", "26");
    await mkdir(todayDir, { recursive: true });
    const firstToday = join(todayDir, "rollout-2026-12-26-t1.jsonl");
    await writeFile(
      firstToday,
      rolloutMetaLine("t1", projectB, "2026-12-26T01:00:00.000Z"),
    );

    const scanner = new CodexSessionScanner({ sessionsDir: codexDir });

    // Initial full walk visits all directories.
    const initial = await scanner.listProjects();
    expect(initial.find((p) => p.path === projectA)?.sessionCount).toBe(12);
    expect(initial.find((p) => p.path === projectB)?.sessionCount).toBe(1);
    const fullMetrics = scanner.getLastScanMetrics();
    expect(fullMetrics?.directoriesVisited).toBeGreaterThanOrEqual(15);

    // Burst of new rollouts in today's directory only + directory-level invalidation.
    for (let i = 2; i <= 6; i += 1) {
      await writeFile(
        join(todayDir, `rollout-2026-12-26-t${i}.jsonl`),
        rolloutMetaLine(`t${i}`, projectB, `2026-12-26T01:0${i}:00.000Z`),
      );
    }
    scanner.invalidateCache(todayDir);

    const afterDirDirty = await scanner.listProjects();
    expect(afterDirDirty.find((p) => p.path === projectA)?.sessionCount).toBe(
      12,
    );
    expect(afterDirDirty.find((p) => p.path === projectB)?.sessionCount).toBe(
      6,
    );
    const dirMetrics = scanner.getLastScanMetrics();
    // Only the single dirty date directory was walked; all 12 historical dirs untouched.
    expect(dirMetrics?.directoriesVisited).toBe(1);
    expect(dirMetrics?.rolloutFilesFound).toBe(6);

    // Single-file invalidation visits 0 directories.
    const seventh = join(todayDir, "rollout-2026-12-26-t7.jsonl");
    await writeFile(
      seventh,
      rolloutMetaLine("t7", projectB, "2026-12-26T01:07:00.000Z"),
    );
    scanner.invalidateCache(seventh);
    const afterFileDirty = await scanner.listProjects();
    expect(afterFileDirty.find((p) => p.path === projectB)?.sessionCount).toBe(
      7,
    );
    expect(scanner.getLastScanMetrics()?.directoriesVisited).toBe(0);
    expect(scanner.getLastScanMetrics()?.rolloutFilesFound).toBe(1);

    // Non-rollout regular file does not poison dirty-dir reads with ENOTDIR.
    const strayFile = join(todayDir, "notes.txt");
    await writeFile(strayFile, "not a rollout");
    scanner.invalidateCache(strayFile);
    expect(
      (await scanner.listProjects()).find((p) => p.path === projectB)
        ?.sessionCount,
    ).toBe(7);

    // Overlapping parent + child dirty dirs collapse to one walk and handle deletion.
    const monthDir = join(codexDir, "2026", "12");
    await rm(todayDir, { recursive: true, force: true });
    scanner.invalidateCache(monthDir);
    scanner.invalidateCache(todayDir);
    const afterDelete = await scanner.listProjects();
    expect(afterDelete.find((p) => p.path === projectB)).toBeUndefined();
    expect(afterDelete.find((p) => p.path === projectA)?.sessionCount).toBe(12);
    expect(scanner.getLastScanMetrics()?.directoriesVisited).toBe(1);
  });

  it("adopts initial snapshot under mid-scan write bursts and backs off repeated retained discards", async () => {
    const projectDir = join(root, "proj-burst");
    await mkdir(projectDir, { recursive: true });
    const todayDir = join(codexDir, "2026", "12", "26");
    await mkdir(todayDir, { recursive: true });
    const seedFile = join(todayDir, "rollout-2026-12-26-seed.jsonl");
    await writeFile(
      seedFile,
      rolloutMetaLine("seed", projectDir, "2026-12-26T01:00:00.000Z"),
    );

    const eventBus = new EventBus();
    const codexScanner = new CodexSessionScanner({ sessionsDir: codexDir });
    const origList = codexScanner.listProjects.bind(codexScanner);
    let scanCalls = 0;
    codexScanner.listProjects = async (opts) => {
      scanCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return origList(opts);
    };

    const scanner = new ProjectScanner({
      projectsDir: claudeDir,
      codexSessionsDir: codexDir,
      codexScanner,
      eventBus,
    });

    try {
      // Establish baseline first, then emit a burst of mid-scan file changes
      // during a subsequent scan so incremental dirty-file refresh is exercised.
      const baseline = await scanner.listProjects();
      expect(baseline.find((p) => p.path === projectDir)?.sessionCount).toBe(1);

      const secondFile = join(todayDir, "rollout-2026-12-26-s2.jsonl");
      await writeFile(
        secondFile,
        rolloutMetaLine("s2", projectDir, "2026-12-26T01:05:00.000Z"),
      );
      eventBus.emit({
        type: "file-change",
        provider: "codex",
        fileType: "session",
        path: secondFile,
        relativePath: "2026/12/26/rollout-2026-12-26-s2.jsonl",
        changeType: "create",
        timestamp: new Date().toISOString(),
      });

      const p1 = scanner.listProjects();
      await new Promise((r) => setTimeout(r, 5));
      for (let i = 1; i <= 5; i += 1) {
        const f = join(todayDir, `rollout-2026-12-26-burst-${i}.jsonl`);
        await writeFile(
          f,
          rolloutMetaLine(
            `burst-${i}`,
            projectDir,
            `2026-12-26T01:1${i}:00.000Z`,
          ),
        );
        eventBus.emit({
          type: "file-change",
          provider: "codex",
          fileType: "session",
          path: f,
          relativePath: `2026/12/26/rollout-2026-12-26-burst-${i}.jsonl`,
          changeType: "create",
          timestamp: new Date().toISOString(),
        });
      }
      const r1 = await p1;
      expect(scanCalls).toBe(2);
      expect(r1.some((p) => p.path === projectDir)).toBe(true);
      expect(scanner.cachedProjects().some((p) => p.path === projectDir)).toBe(
        true,
      );

      // Next read incrementally picks up all 5 burst files without walking any directories.
      const r2 = await scanner.listProjects();
      expect(r2.find((p) => p.path === projectDir)?.sessionCount).toBe(7);
      expect(codexScanner.getLastScanMetrics()?.directoriesVisited).toBe(0);
    } finally {
      await scanner.dispose();
    }
  });
});
