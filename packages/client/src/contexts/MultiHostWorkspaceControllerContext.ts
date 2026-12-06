import { createContext, useContext } from "react";
import type { MultiHostWorkspaceController } from "../lib/multiHostWorkspace";

/**
 * Kept apart from the provider so connection code can consult the pool
 * without importing the controller implementation.
 */
export const MultiHostWorkspaceControllerContext =
  createContext<MultiHostWorkspaceController | null>(null);

/** The pool controller, or null outside remote web mode. */
export function useOptionalMultiHostWorkspaceController(): MultiHostWorkspaceController | null {
  return useContext(MultiHostWorkspaceControllerContext);
}
