import { expect, it, vi } from "vitest";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { confirmCreationFromHistory } from "../../src/sessions/creation-history-evidence.js";
import type { SessionIdentity } from "../../src/sessions/SessionIdentityStore.js";

const prompt = "fix the\n metadata";
const user = (content: unknown, extra = {}) =>
  ({ type: "user", message: { role: "user", content }, ...extra }) as never;

function confirm(row: never, status: Record<string, unknown> = {}) {
  const confirmOwnedInput = vi.fn();
  const metadata = {
    creations: {
      statusForSession: () => ({
        state: "uncertain",
        delivery: "uncertain",
        ...status,
      }),
      getForSession: () => ({
        attempt: {},
        initialInputId: "input",
        request: { message: prompt },
      }),
      confirmOwnedInput,
    },
  } as unknown as SessionMetadataService;
  const identity = {
    sessionId: "session",
    native: {},
  } as unknown as SessionIdentity;
  const result = confirmCreationFromHistory(metadata, identity, [row]);
  expect(confirmOwnedInput).toHaveBeenCalledTimes(result ? 1 : 0);
  return result;
}

it("settles only on the saved prompt stored as the session's own user turn", () => {
  expect(confirm(user("fix the metadata"))).toBe(true);
  expect(
    confirm(user([{ type: "text", text: `${prompt}\n\nAttached: a.png` }])),
  ).toBe(true);
  expect(confirm(user("fix the metadatabase"))).toBe(false);
  expect(confirm(user("go ahead"))).toBe(false);
  expect(confirm(user(prompt, { isSidechain: true }))).toBe(false);
  expect(confirm(user(prompt, { parent_tool_use_id: "task" }))).toBe(false);
});

it("leaves a live owner's attempt and unsent work alone", () => {
  expect(confirm(user(prompt), { state: "bound" })).toBe(false);
  expect(confirm(user(prompt), { state: "failed" })).toBe(false);
  expect(confirm(user(prompt), { kind: "copy" })).toBe(false);
  expect(confirm(user(prompt), { initialInputExpected: false })).toBe(false);
});
