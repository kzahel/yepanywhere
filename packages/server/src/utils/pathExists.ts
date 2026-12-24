import { access } from "node:fs/promises";

/** Whether the path can be reached: false for any error, as `existsSync`. */
export function pathExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
