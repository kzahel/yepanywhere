import { it } from "vitest";
import { emitActError } from "./emitters";

it("starts late work", () => {
  setTimeout(emitActError, 10);
});

it("is running when it emits", async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
});
