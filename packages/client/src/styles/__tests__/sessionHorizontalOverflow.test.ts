// @vitest-environment node

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const sessionStylesheetUrl = new URL(
  "../../pages/SessionPage.module.css",
  import.meta.url,
);
const galleryStylesheetUrl = new URL(
  "../../components/TurnImageGallery.module.css",
  import.meta.url,
);
const rendererStylesheetUrl = new URL(
  "../../components/renderers/CodeOutput.module.css",
  import.meta.url,
);
const sessionPageStylesheetUrl = new URL(
  "../../pages/SessionPage.module.css",
  import.meta.url,
);
const toolLabelStylesheetUrl = new URL(
  "../../components/ToolLabel.module.css",
  import.meta.url,
);
const conversationActivityStylesheetUrl = new URL(
  "../../components/ConversationActivity.module.css",
  import.meta.url,
);

describe("session horizontal overflow contract", () => {
  it("keeps a contained transcript fallback alongside local scrollers", async () => {
    const [
      sessionCss,
      galleryCss,
      rendererCss,
      sessionPageCss,
      toolLabelCss,
      conversationActivityCss,
    ] = await Promise.all([
      readFile(sessionStylesheetUrl, "utf8"),
      readFile(galleryStylesheetUrl, "utf8"),
      readFile(rendererStylesheetUrl, "utf8"),
      readFile(sessionPageStylesheetUrl, "utf8"),
      readFile(toolLabelStylesheetUrl, "utf8"),
      readFile(conversationActivityStylesheetUrl, "utf8"),
    ]);

    expect(sessionCss).toMatch(
      /\.session-messages\s*\{[^}]*overflow:\s*auto\s*;/s,
    );
    expect(sessionCss).toMatch(
      /\.session-split\.session-split-with-aside\s*>\s*\.session-messages\s*\{[^}]*overflow-x:\s*auto\s*;/s,
    );
    expect(sessionPageCss).toMatch(
      /\.sessionSplit\.session-split\s*\{[^}]*min-width:\s*0\s*;[^}]*grid-template:[^;]*\/\s*minmax\(0,\s*1fr\)\s*;/s,
    );
    expect(sessionPageCss).toMatch(/\.messages\s*\{[^}]*min-width:\s*0\s*;/s);
    expect(galleryCss).toMatch(
      /\.rows\s*\{[^}]*overflow:\s*auto\s+hidden\s*;/s,
    );
    expect(rendererCss).toMatch(/\.codeBlock\s*\{[^}]*overflow-x:\s*auto\s*;/s);
    expect(toolLabelCss).toMatch(
      /\.toolName\s*\{[^}]*min-width:\s*0\s*;[^}]*max-width:\s*100%\s*;/s,
    );
    expect(toolLabelCss).toMatch(
      /\.toolNameText\s*\{[^}]*overflow:\s*hidden\s*;[^}]*text-overflow:\s*ellipsis\s*;/s,
    );
    expect(conversationActivityCss).toMatch(
      /\.conversationRecentActivityName\s*\{[^}]*min-width:\s*0\s*;[^}]*overflow:\s*hidden\s*;[^}]*text-overflow:\s*ellipsis\s*;/s,
    );
  });
});
