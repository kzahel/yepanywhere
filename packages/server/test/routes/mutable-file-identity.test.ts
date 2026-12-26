import {
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openAdmittedFileSnapshot } from "../../src/routes/mutable-file-cache.js";
import {
  cachedLinkedSite,
  inspectAdmittedFile,
} from "../../src/utils/linkedSiteCache.js";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-admitted-file-")));
});
afterEach(() => rm(root, { recursive: true, force: true }));

it.skipIf(process.platform === "win32")(
  "reads a linked document only while its name is the admitted file",
  async () => {
    const page = join(root, "page.md");
    const secret = join(root, "secret.md");
    await writeFile(page, "[A](a.md)\n");
    await writeFile(join(root, "a.md"), "a\n");
    await writeFile(secret, "[B](b.md)\n");
    await writeFile(join(root, "b.md"), "b\n");
    const admitted = { resolvedPath: page, stats: await stat(page) };
    await rm(page);
    await symlink(secret, page);
    expect(await openAdmittedFileSnapshot(admitted)).toBeNull();

    // Neither the other file's links nor the failure to read it is kept.
    const walk = vi.fn(
      async (path: string, document: boolean, keepUncached: () => void) => {
        const file =
          walk.mock.calls.length === 1
            ? admitted
            : { resolvedPath: await realpath(path), stats: await stat(path) };
        return inspectAdmittedFile({ ok: true, file }, document, keepUncached);
      },
    );
    expect((await cachedLinkedSite("test", page, walk)).files).toEqual([]);
    expect(
      (await cachedLinkedSite("test", page, walk)).files.map(
        ({ path }) => path,
      ),
    ).toEqual([page, join(root, "b.md")]);
  },
);
