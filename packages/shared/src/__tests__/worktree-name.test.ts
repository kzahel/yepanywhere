import { expect, it } from "vitest";
import { worktreeFolderName } from "../worktree-name.js";

it.each([
  ["/work/project-fix/packages/app", "/work/project/packages/app"],
  ["C:\\work\\project-fix\\App", "c:/work/project/app"],
  ["\\\\host\\share\\project-fix\\app", "\\\\host\\share\\project\\app"],
])("names the worktree of %s", (worktreePath, projectPath) => {
  expect(worktreeFolderName(worktreePath, projectPath)).toBe("project-fix");
});

it("keeps a backslash in a POSIX folder name", () => {
  expect(worktreeFolderName("/\\team/foo\\bar", "/work/bar")).toBe("foo\\bar");
  expect(worktreeFolderName("/work/a\\b/app", "/work/b/app")).toBe("a\\b");
});
