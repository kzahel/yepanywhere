import { beforeAll, it } from "vitest";
import { emitLifecycleWarning } from "./emitters";

beforeAll(() => {
  // Testing Library has left React's act environment by now.
  return () => emitLifecycleWarning();
});

it("passes", () => {});
