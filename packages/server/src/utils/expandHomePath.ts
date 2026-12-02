import { homedir } from "node:os";
import { resolve } from "node:path";

export function isHomeRelativePath(path: string): boolean {
  return path === "~" || path.startsWith("~/") || path.startsWith("~\\");
}

export function expandHomePath(path: string): string {
  if (path === "~") return homedir();
  return isHomeRelativePath(path)
    ? resolve(homedir(), `./${path.slice(2)}`)
    : path;
}
