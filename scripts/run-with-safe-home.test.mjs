import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const wrapper = fileURLToPath(
  new URL("./run-with-safe-home.js", import.meta.url),
);
const serverDirectory = fileURLToPath(
  new URL("../packages/server/", import.meta.url),
);

test("native Node arguments remain literal through the safe-home wrapper", () => {
  const argumentsToPreserve = [
    "with spaces",
    "literal & punctuation",
    'a"quoted"value',
  ];
  const result = spawnSync(
    process.execPath,
    [
      wrapper,
      "--temporary-home",
      process.execPath,
      "-e",
      "console.log(JSON.stringify(process.argv.slice(1)))",
      ...argumentsToPreserve,
    ],
    { cwd: serverDirectory, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), argumentsToPreserve);
  assert.equal(result.stderr, "");
});

for (const tool of ["vitest", "tsx"]) {
  test(`${tool} launches without a shell deprecation warning`, () => {
    const result = spawnSync(process.execPath, [wrapper, tool, "--version"], {
      cwd: serverDirectory,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(tool, "i"));
    assert.equal(result.stderr, "");
  });
}

// Runs `run` with Git's routing variables pointing at a throwaway "outside"
// repository, as a hook in a linked worktree would, and requires every file of
// that repository's Git directory to stay the same. Setup drops all inherited
// GIT_* names itself, so it is safe even when this file runs from a hook.
function assertOutsideRepositoryUntouched(t, run) {
  const root = mkdtempSync(join(tmpdir(), "ya-git-routing-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const outside = join(root, "outside");
  const fixture = join(root, "fixture");
  mkdirSync(outside);
  mkdirSync(fixture);
  // An empty global config keeps the developer's commit signing, hooks and
  // templates out of the fixtures.
  const globalConfig = join(root, "gitconfig");
  writeFileSync(globalConfig, "");
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
    ),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const script = join(root, "git-fixture.mjs");
  writeFileSync(
    script,
    `import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [directory, name] = process.argv.slice(2);
const git = (...args) =>
  execFileSync("git", ["-C", directory, ...args], { stdio: "pipe" });
git("init");
git("config", "user.name", name);
git("config", "user.email", name + "@example.invalid");
writeFileSync(join(directory, name + ".txt"), name);
git("add", "-A");
git("commit", "-m", name);
execFileSync("git", ["init", "--bare", directory + "-remote"], { stdio: "pipe" });
git("remote", "add", "origin", directory + "-remote");
git("push", "origin", "HEAD:refs/heads/pushed-" + name);
`,
  );
  execFileSync(process.execPath, [script, outside, "outside"], { env });

  const gitDirectory = join(outside, ".git");
  const snapshot = () =>
    Object.fromEntries(
      readdirSync(gitDirectory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((path) => [
          path.slice(gitDirectory.length + 1),
          createHash("sha256").update(readFileSync(path)).digest("hex"),
        ]),
    );
  const before = snapshot();
  assert.ok(before.config && before.index && before.HEAD);

  const result = run({
    script,
    fixture,
    env: {
      ...env,
      GIT_DIR: gitDirectory,
      GIT_WORK_TREE: outside,
      GIT_INDEX_FILE: join(gitDirectory, "index"),
      // As set by `git -c remote.origin.pushurl=<outside> push`.
      GIT_CONFIG_PARAMETERS: `'remote.origin.pushurl'='${outside.replaceAll("\\", "/")}'`,
    },
  });
  assert.deepEqual(snapshot(), before);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return { env, fixture };
}

for (const options of [[], ["--temporary-home"]]) {
  test(`git fixtures ignore an inherited repository: wrapper ${options.join(" ") || "without options"}`, (t) => {
    const { env, fixture } = assertOutsideRepositoryUntouched(t, (run) =>
      spawnSync(
        process.execPath,
        [
          wrapper,
          ...options,
          process.execPath,
          run.script,
          run.fixture,
          "fixture",
        ],
        { cwd: serverDirectory, encoding: "utf8", env: run.env },
      ),
    );
    assert.equal(
      execFileSync("git", ["-C", fixture, "log", "--format=%s"], {
        encoding: "utf8",
        env,
      }).trim(),
      "fixture",
    );
  });
}

// `pnpm --filter @yep-anywhere/server exec vitest run <file>` skips the
// wrapper; only the suite's own setup file protects it.
test("git fixtures ignore an inherited repository: direct server vitest", (t) => {
  const vitest = join(
    dirname(
      createRequire(join(serverDirectory, "package.json")).resolve(
        "vitest/package.json",
      ),
    ),
    "vitest.mjs",
  );
  assertOutsideRepositoryUntouched(t, ({ env }) =>
    spawnSync(
      process.execPath,
      [vitest, "run", "test/projects/projectStoragePolicy.test.ts"],
      { cwd: serverDirectory, encoding: "utf8", env },
    ),
  );
});
