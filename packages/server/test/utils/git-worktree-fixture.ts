import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", [
    "-C",
    cwd,
    "-c",
    "user.email=a@example.com",
    "-c",
    "user.name=a",
    "-c",
    "protocol.file.allow=always",
    ...args,
  ]);
}

/** A repository with one commit that contains `packages/app/a.txt`. */
export async function createRepository(dir: string): Promise<string> {
  await mkdir(join(dir, "packages", "app"), { recursive: true });
  await writeFile(join(dir, "packages", "app", "a.txt"), "a");
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "one");
  return dir;
}

/** A linked worktree of `repository` on its own new branch. */
export async function addWorktree(
  repository: string,
  dir: string,
  branch: string,
): Promise<string> {
  await git(repository, "worktree", "add", "-q", "-b", branch, dir);
  return dir;
}
