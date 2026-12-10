// @vitest-environment node
import { describe, expect, it } from "vitest";
import { allowlistPermits } from "../settings";

const github = (key: string) => ({ provider: "github", key });
const jira = (key: string) => ({ provider: "jira", key });
const slack = (key: string) => ({ provider: "slack", key });

describe("allowlistPermits", () => {
  it("permits everything when empty and matches repos, owners and Jira projects", () => {
    expect(allowlistPermits([], github("any/repo#1"))).toBe(true);
    const list = ["TomFitAG/*", "kzahel/yepanywhere", "TF", ""];
    expect(allowlistPermits(list, github("tomfitag/tomfit-api#482"))).toBe(
      true,
    );
    expect(allowlistPermits(list, github("kzahel/yepanywhere#9"))).toBe(true);
    expect(allowlistPermits(list, github("kzahel/other#9"))).toBe(false);
    expect(allowlistPermits(list, jira("TF-3996"))).toBe(true);
    expect(allowlistPermits(list, jira("TFX-1"))).toBe(false);
    // An owner wildcard never admits a same-prefix owner.
    expect(allowlistPermits(["tomfit/*"], github("tomfitag/api#1"))).toBe(
      false,
    );
  });

  it("matches Slack threads and channel pages only through Slack entries", () => {
    const thread = slack("C0CKCMMEU69/1795757632.725849");
    expect(allowlistPermits(["TF", "TomFitAG/*"], thread)).toBe(false);
    expect(allowlistPermits(["TF", "Slack:*"], thread)).toBe(true);
    // A bare `slack` is a Jira project key, not every Slack channel.
    expect(allowlistPermits(["slack"], thread)).toBe(false);
    expect(allowlistPermits(["slack"], jira("SLACK-1"))).toBe(true);
    expect(allowlistPermits(["slack:c0ckcmmeu69"], thread)).toBe(true);
    expect(allowlistPermits(["slack:C0CKCMMEU69"], slack("C0CKCMMEU69"))).toBe(
      true,
    );
    expect(allowlistPermits(["slack:C0OTHER"], thread)).toBe(false);
    expect(allowlistPermits(["slack:*"], jira("SLACK-1"))).toBe(false);
  });
});
