import { describe, expect, it } from "vitest";
import { issueLookupUrl, slackChannelPage } from "../issues.js";

describe("issueLookupUrl", () => {
  it("names the item a browser tab shows", () => {
    expect(
      issueLookupUrl("https://github.com/TomFitAG/tomfit-api/pull/482/files")
        ?.identity,
    ).toBe("github:github.com:tomfitag/tomfit-api:482");
    // Jira Cloud boards and Server/Data Center paths under a context path.
    expect(
      issueLookupUrl(
        "https://tomfit.atlassian.net/jira/software/projects/TF/boards/1?selectedIssue=TF-7",
      )?.url,
    ).toBe("https://tomfit.atlassian.net/browse/TF-7");
    expect(
      issueLookupUrl(
        "https://jira.example.com/tracker/secure/RapidBoard.jspa?rapidView=3&selectedIssue=ops-12",
      )?.identity,
    ).toBe("jira:jira.example.com/tracker:OPS-12");
  });

  it("names a Slack message's thread", () => {
    const thread = {
      key: "C0CKCMMEU69/1795757632.725849",
      identity: "slack:acme.slack.com:C0CKCMMEU69:1795757632.725849",
      url: "https://acme.slack.com/archives/C0CKCMMEU69/p1795757632725849",
      provider: "slack",
      kind: "thread",
    };
    expect(
      issueLookupUrl(
        "https://Acme.slack.com/archives/C0CKCMMEU69/p1795757632725849",
      ),
    ).toEqual(thread);
    expect(
      issueLookupUrl(
        "https://acme.slack.com/archives/C0CKCMMEU69/p1795773552435189?thread_ts=1795757632.725849&cid=C0CKCMMEU69",
      ),
    ).toEqual({
      ...thread,
      messageUrl:
        "https://acme.slack.com/archives/C0CKCMMEU69/p1795773552435189?thread_ts=1795757632.725849",
    });
    expect(
      issueLookupUrl(
        "https://big.enterprise.slack.com/archives/C1/p1795757632725849",
      )?.identity,
    ).toBe("slack:big.enterprise.slack.com:C1:1795757632.725849");
    for (const url of [
      "https://acme.slack.com/archives/C0CKCMMEU69",
      "https://acme.slack.com/archives/C0CKCMMEU69/p179575763272584",
      "https://acme.slack.com/archives/C1/p1795773552435189?thread_ts=17957",
      "https://app.slack.com/client/T1/C1",
      "https://evil.example/archives/C1/p1795757632725849",
    ])
      expect(issueLookupUrl(url), url).toBeNull();
    // Other paths on a Slack host keep the generic pull-request rule.
    expect(
      issueLookupUrl("https://git.slack.com/team/app/pull/7")?.provider,
    ).toBe("github");
  });

  it("names the channel Slack's web client shows", () => {
    expect(
      slackChannelPage("https://app.slack.com/client/T0CAVTZ936Y/C0CKCMMEU69"),
    ).toEqual({ team: "T0CAVTZ936Y", channel: "C0CKCMMEU69" });
    expect(
      slackChannelPage("https://app.slack.com/client/T1/D0CBKNXBCN6/details")
        ?.channel,
    ).toBe("D0CBKNXBCN6");
    for (const url of [
      "https://app.slack.com/client/T0CAVTZ936Y",
      "https://app.slack.com/client/T1/unreads",
      "http://app.slack.com/client/T1/C1",
      "https://acme.slack.com/archives/C1/p1795757632725849",
    ])
      expect(slackChannelPage(url), url).toBeNull();
  });

  it("rejects pages that name no item", () => {
    expect(issueLookupUrl("https://github.com/TomFitAG/tomfit-api")).toBeNull();
    expect(
      issueLookupUrl("https://x.atlassian.net/jira/boards/1?selectedIssue=7"),
    ).toBeNull();
    expect(issueLookupUrl("not a url")).toBeNull();
  });
});
