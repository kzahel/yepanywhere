import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Whether this host lets the test process create symbolic links. Windows
 * refuses without Developer Mode or elevation.
 */
export const canCreateSymlinks = (() => {
  const dir = mkdtempSync(join(tmpdir(), "ya-symlink-probe-"));
  try {
    symlinkSync("target", join(dir, "link"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
