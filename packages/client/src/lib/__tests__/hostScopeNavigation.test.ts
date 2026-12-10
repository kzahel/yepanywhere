// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  hostScopedPath,
  keepSearchParams,
  mergeCarriedNewSessionDraft,
} from "../hostScopeNavigation";

describe("hostScopedPath", () => {
  it("moves the page under the other host's base path", () => {
    expect(
      hostScopedPath("/-/relay/alpha/settings/providers", "/-/relay/beta"),
    ).toBe("/-/relay/beta/settings/providers");
    expect(hostScopedPath("/-/relay/alpha", "/-/relay/beta")).toBe(
      "/-/relay/beta",
    );
    expect(hostScopedPath("/-/inbox", "/-/relay/beta")).toBe("/-/relay/beta");
  });
});

describe("keepSearchParams", () => {
  it("keeps only host-neutral parameters", () => {
    expect(
      keepSearchParams("?q=a+b&project=p1&status=archived", ["q", "status"]),
    ).toBe("?q=a+b&status=archived");
    expect(keepSearchParams("?project=p1", ["q"])).toBe("");
  });
});

describe("mergeCarriedNewSessionDraft", () => {
  it("never loses either host's unsent text, nor repeats it on a round trip", () => {
    expect(mergeCarriedNewSessionDraft("", "kept")).toBeNull();
    expect(mergeCarriedNewSessionDraft("   ", "")).toBeNull();
    expect(mergeCarriedNewSessionDraft("idea", "")).toBe("idea");
    expect(mergeCarriedNewSessionDraft("idea", "notes")).toBe("notes\n\nidea");
    // Back to the first host, whose draft the carried text already holds.
    expect(mergeCarriedNewSessionDraft("notes\n\nidea", "idea")).toBe(
      "notes\n\nidea",
    );
    // A destination draft that already holds the text stays as it is.
    expect(mergeCarriedNewSessionDraft("idea", "notes\n\nidea")).toBeNull();
  });

  it("keeps distinct prompts that merely contain one another", () => {
    expect(mergeCarriedNewSessionDraft("deploy", "Do not deploy")).toBe(
      "Do not deploy\n\ndeploy",
    );
    expect(mergeCarriedNewSessionDraft("Do not deploy", "deploy")).toBe(
      "deploy\n\nDo not deploy",
    );
    // Only whitespace differs: the same prompt.
    expect(mergeCarriedNewSessionDraft(" deploy\n", "deploy")).toBeNull();
  });
});
