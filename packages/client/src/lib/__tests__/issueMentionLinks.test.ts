import { describe, expect, it } from "vitest";
import {
  annotateIssueMentionsHtml,
  createIssueMentionLinks,
} from "../issueMentionLinks";

const jira = {
  key: "AIP-2823",
  provider: "jira" as const,
  url: "https://jira.example.test/browse/AIP-2823",
};

describe("issue mention links", () => {
  it("preserves existing anchors, code, attributes and surrounding markup", () => {
    const html =
      '<p title="AIP-2823">Check <strong>AIP-2823</strong>, not AIP-28230 or path/AIP-2823. <a href="https://other.test">AIP-2823</a> <code>AIP-2823</code></p><pre>AIP-2823</pre>';
    const output = annotateIssueMentionsHtml(
      html,
      createIssueMentionLinks([jira]),
    );
    const template = document.createElement("template");
    template.innerHTML = output;
    expect(template.content.querySelectorAll("a")).toHaveLength(2);
    expect(
      template.content.querySelector("strong > a")?.getAttribute("href"),
    ).toBe(jira.url);
    expect(template.content.querySelector("code")?.innerHTML).toBe("AIP-2823");
    expect(template.content.querySelector("pre")?.innerHTML).toBe("AIP-2823");
    expect(template.content.textContent).toContain(
      "not AIP-28230 or path/AIP-2823",
    );
    expect(
      annotateIssueMentionsHtml(output, createIssueMentionLinks([jira])),
    ).toBe(output);
  });

  it("never guesses a destination for ambiguous or unresolved mentions", () => {
    const links = createIssueMentionLinks([
      jira,
      { ...jira, url: "https://another.test/browse/AIP-2823" },
      { key: "UNKNOWN-1", provider: "jira", url: null },
      {
        key: "one/repo#42",
        provider: "github",
        url: "https://github.com/one/repo/issues/42",
      },
      {
        key: "two/repo#42",
        provider: "github",
        url: "https://github.com/two/repo/pull/42",
      },
    ]);
    const html = "AIP-2823 UNKNOWN-1 #42 repo#42 one/repo#42 two/repo#42";
    const output = annotateIssueMentionsHtml(html, links);
    const template = document.createElement("template");
    template.innerHTML = output;
    expect(
      [...template.content.querySelectorAll("a")].map((a) => a.textContent),
    ).toEqual(["one/repo#42", "two/repo#42"]);
  });

  it("links a Gerrit change by its number alone", () => {
    const change = (project: string, number: number) => ({
      key: `${project}#${number}`,
      provider: "gerrit" as const,
      url: `https://gerrit.test/c/${project}/+/${number}`,
    });
    const linked = (html: string) => {
      const template = document.createElement("template");
      template.innerHTML = annotateIssueMentionsHtml(
        html,
        createIssueMentionLinks([change("apps/onnx", 43371), change("x", 12)]),
      );
      return [...template.content.querySelectorAll("a")].map(
        (a) => a.textContent,
      );
    };
    expect(
      linked("<b>CI test for 43371</b>, #43371. onnx#43371 43371/3 x#12"),
    ).toEqual(["43371", "#43371", "onnx#43371", "43371", "x#12"]);
    expect(
      linked(
        "12 #12 143371 43371.5 #43371.5 $43371 host:43371 a-43371 43371ms",
      ),
    ).toEqual([]);
  });

  it("learns a repository or project from one link", () => {
    const links = createIssueMentionLinks([
      {
        key: "own/repo#42",
        provider: "github",
        url: "https://github.com/own/repo/pull/42",
      },
      {
        key: "apps/onnx#43371",
        provider: "gerrit",
        url: "https://gerrit.test/c/apps/onnx/+/43371",
      },
      ...["a", "b"].map((owner) => ({
        key: `${owner}/dup#1`,
        provider: "github" as const,
        url: `https://github.com/${owner}/dup/issues/1`,
      })),
    ]);
    const template = document.createElement("template");
    template.innerHTML = annotateIssueMentionsHtml(
      "repo#42 repo#99 own/repo#99 onnx#43500 a/dup#7, not dup#7 #99 43500 my-repo#9",
      links,
    );
    expect(
      [...template.content.querySelectorAll("a")].map((a) => [
        a.textContent,
        a.getAttribute("href"),
      ]),
    ).toEqual([
      ["repo#42", "https://github.com/own/repo/pull/42"],
      ["repo#99", "https://github.com/own/repo/issues/99"],
      ["own/repo#99", "https://github.com/own/repo/issues/99"],
      ["onnx#43500", "https://gerrit.test/c/apps/onnx/+/43500"],
      ["a/dup#7", "https://github.com/a/dup/issues/7"],
    ]);
  });

  it("treats Jira Cloud aliases as one known destination even with unresolved rows", () => {
    const root = { ...jira, url: "https://test.atlassian.net/browse/AIP-2823" };
    const alias = {
      ...root,
      url: "https://test.atlassian.net/jira/browse/AIP-2823",
    };
    const unresolved = { ...root, url: null };
    for (const rows of [
      [alias, unresolved],
      [unresolved, root, alias],
      [root, alias, unresolved],
    ]) {
      expect(createIssueMentionLinks(rows)?.destination(root.key)).toBe(
        root.url,
      );
    }
    expect(
      createIssueMentionLinks([
        root,
        { ...root, url: jira.url },
        alias,
        unresolved,
      ]),
    ).toBeNull();
  });
});
