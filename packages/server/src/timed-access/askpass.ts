import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * ssh asks this program for the code. Key passphrases, security key PINs and
 * host key questions are refused: a one-time code is never their answer, and
 * wrong PINs lock a security key.
 */
const SCRIPT = `#!/bin/sh
case "$1" in
  *assphrase*|*"Enter PIN for"*|*yes/no*) exit 1 ;;
esac
printf '%s\\n' "$YEP_ACCESS_CODE"
`;

/** Writes the program under the data directory; it contains no secret. */
export async function writeAskpass(
  dataDir: string,
): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  const path = join(dataDir, "timed-access-askpass");
  await writeFile(path, SCRIPT, { mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}
