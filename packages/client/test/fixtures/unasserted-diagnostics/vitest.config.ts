import path from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import clientConfig from "../../../vitest.config";

/** Runs the gate's deliberately failing cases, which no suite includes. */
export default mergeConfig(
  clientConfig,
  defineConfig({
    root: path.resolve(import.meta.dirname, "../../.."),
    test: {
      include: ["test/fixtures/unasserted-diagnostics/*.cases.tsx"],
    },
  }),
);
