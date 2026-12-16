import { describe, expect, it } from "vitest";
import type { InboxItem } from "../../api/inbox";
import {
  collectInboxLabels,
  filterInboxItems,
  INBOX_UNLABELED_FILTER,
  inboxViewFilterActive,
  parseInboxLabelFilter,
  serializeInboxLabelFilter,
} from "../inboxFilters";

function row(sessionId: string, overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    sessionId,
    projectId: "one",
    projectName: "One",
    updatedAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  };
}

const rows = [
  row("ui-plain", { creationProvenance: { surface: "web" } }),
  row("api-implementor", {
    creationProvenance: { surface: "api" },
    labels: ["implementor"],
  }),
  row("api-reviewer", {
    creationProvenance: { surface: "api" },
    labels: ["reviewer", "slow"],
  }),
  row("external-implementor", { labels: ["implementor"] }),
  row("other-project", {
    projectId: "two",
    creationProvenance: { surface: "web" },
    labels: ["implementor"],
  }),
];

const ids = (items: readonly InboxItem[]) =>
  items.map((item) => item.sessionId);

describe("inbox view filters", () => {
  it("matches any selected label, with Unlabeled selecting rows without labels", () => {
    expect(
      ids(filterInboxItems(rows, { createdVia: "all", labels: [] })),
    ).toEqual(ids(rows));
    expect(
      ids(
        filterInboxItems(rows, {
          createdVia: "all",
          labels: [INBOX_UNLABELED_FILTER, "implementor"],
        }),
      ),
    ).toEqual([
      "ui-plain",
      "api-implementor",
      "external-implementor",
      "other-project",
    ]);
    expect(
      ids(filterInboxItems(rows, { createdVia: "all", labels: ["slow"] })),
    ).toEqual(["api-reviewer"]);
    expect(
      ids(filterInboxItems(rows, { createdVia: "all", labels: ["gone"] })),
    ).toEqual([]);
  });

  it("combines labels with Started via and the project scope", () => {
    expect(
      ids(
        filterInboxItems(rows, {
          projectId: "one",
          createdVia: "api",
          labels: ["implementor"],
        }),
      ),
    ).toEqual(["api-implementor"]);
    expect(
      ids(
        filterInboxItems(rows, {
          createdVia: "unspecified",
          labels: ["implementor"],
        }),
      ),
    ).toEqual(["external-implementor"]);
    expect(
      ids(
        filterInboxItems(rows, {
          projectId: "one",
          createdVia: "ui",
          labels: [INBOX_UNLABELED_FILTER],
        }),
      ),
    ).toEqual(["ui-plain"]);
    expect(inboxViewFilterActive({ createdVia: "all", labels: [] })).toBe(
      false,
    );
    expect(
      inboxViewFilterActive({ createdVia: "all", labels: ["reviewer"] }),
    ).toBe(true);
    expect(inboxViewFilterActive({ createdVia: "api", labels: [] })).toBe(true);
  });

  it("offers sorted distinct labels and keeps selected ones visible", () => {
    expect(collectInboxLabels(rows)).toEqual([
      "implementor",
      "reviewer",
      "slow",
    ]);
    expect(
      collectInboxLabels([row("plain")], [INBOX_UNLABELED_FILTER, "gone"]),
    ).toEqual(["gone"]);
  });

  it("stores a canonical selection and drops invalid stored values", () => {
    expect(
      serializeInboxLabelFilter([
        "Reviewer",
        INBOX_UNLABELED_FILTER,
        "reviewer",
      ]),
    ).toBe(JSON.stringify([INBOX_UNLABELED_FILTER, "reviewer"]));
    expect(parseInboxLabelFilter('["b", "a", "not valid!", 3]')).toEqual([
      "a",
      "b",
    ]);
    expect(parseInboxLabelFilter("not json")).toEqual([]);
    expect(parseInboxLabelFilter('{"a": 1}')).toEqual([]);
  });
});
