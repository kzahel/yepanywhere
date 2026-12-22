import markdownStyles from "../../src/components/MarkdownPreview.module.css";
import { attachTexSource } from "@yep-anywhere/shared/tex-source";
import katex from "katex";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../../src/i18n";
import { useSelectionActions } from "../../src/hooks/useMessageListSelectionQuote";
import {
  SessionComposerProvider,
  useMobileComposerReply,
} from "../../src/contexts/MobileSelectionReplyContext";
import { insertComposerTransferText } from "../../src/lib/sessionComposerSubmission";
import { useQuoteableTextSource } from "../../src/hooks/useQuoteableTextSource";
import { UserPromptBlock } from "../../src/components/blocks/UserPromptBlock";
import { ToastProvider } from "../../src/contexts/ToastContext";
import { toUrlProjectId, SERVER_CAPABILITIES } from "@yep-anywhere/shared";
import { applyVersionSnapshot } from "../../src/lib/versionQuery";
import { LOCAL_CLIENT_SUMMARY_SOURCE_KEY } from "../../src/lib/clientSummarySourceKey";
import "../../src/styles/purposeGlobals";

const publicProject = toUrlProjectId("/work/project");
const privateProject = toUrlProjectId("/work/other");
const viewerHref = `http://localhost:3400/projects/${publicProject}/file?path=docs%2Freport.md&line=12`;
applyVersionSnapshot(
  {
    current: "0.10.2",
    latest: null,
    updateAvailable: false,
    capabilities: [
      SERVER_CAPABILITIES.projectService.name,
      SERVER_CAPABILITIES.publicFileShares.name,
    ],
  },
  {
    sourceKey: LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
    key: "version",
    coverage: {},
    requestStartedAt: Date.now(),
  },
);

const formulaMarkup = {
  __html: `<p>Let ${attachTexSource(katex.renderToString("w_1", { output: "html" }), "\\(", "w_1")} satisfy</p>${attachTexSource(`<p class='katex-block'>${katex.renderToString("\\frac{a_1}{b_1} = c", { displayMode: true, output: "html" })}</p>`, "\\[", "\\frac{a_1}{b_1} = c")}`,
};

function HistoryBlock({ index }: { index: number }) {
  const ref = useQuoteableTextSource<HTMLParagraphElement>(
    `Earlier response ${index}.`,
  );
  return <p ref={ref}>Earlier response {index}.</p>;
}
function Fixture() {
  const root = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const source = useQuoteableTextSource<HTMLDivElement>(
    `Copy this into the new session:

> Continue the **Android preview** in \`/Users/project\`.
>
> Keep test data disposable.

Plain assistant text.`,
  );
  const rawSource = useQuoteableTextSource<HTMLPreElement>(
    "**literal_source**",
    undefined,
    "literal",
  );
  const publicSource = useQuoteableTextSource<HTMLParagraphElement>(
    `Read [the report](${viewerHref}) and \`~/other/private.md\`.`,
  );
  const formulaSource = useQuoteableTextSource<HTMLDivElement>(
    "Let \\(w_1\\) satisfy\n\n\\[\n\\frac{a_1}{b_1} = c\n\\]",
  );
  const [value, setValue] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 40);
    return () => clearInterval(timer);
  }, []);
  const reply = useMobileComposerReply();
  const insertQuote = useCallback((text: string) => {
    const draft = insertComposerTransferText(
      { getDraft: () => composer.current?.value ?? "", setDraft: setValue },
      text.trimEnd(),
      "\n",
    );
    composer.current?.focus();
    return draft;
  }, []);
  const actions = useSelectionActions({
    containerRef: root,
    inert: false,
    isInteractiveTarget: (target) =>
      target instanceof Element && !!target.closest("textarea, button"),
    onQuoteSelection: insertQuote,
    quoteClearSignal: 0,
  });
  return (
    <main
      style={{
        maxWidth: 800,
        margin: "0 auto",
        padding: "24px 16px 220px",
        color: "var(--text-primary)",
      }}
    >
      <h2>Session</h2>
      <div ref={root} style={{ position: "relative" }}>
        <div
          ref={source}
          className={markdownStyles.markdownRendered}
          data-markdown-rendered
          data-testid="copy-source"
        >
          <p>Copy this into the new session:</p>
          <blockquote>
            <p>
              Continue the <strong>Android preview</strong> in{" "}
              <code>/Users/project</code>.
            </p>
            <p>Keep test data disposable.</p>
          </blockquote>
          <p data-testid="plain-selection">Plain assistant text.</p>
        </div>
        <div data-testid="user-selection">
          <UserPromptBlock
            content={[{ type: "text", text: "Use `long_command` literally." }]}
          />
        </div>
        <div
          ref={formulaSource}
          data-testid="formula-selection"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: fixture constant
          dangerouslySetInnerHTML={formulaMarkup}
        />
        <pre ref={rawSource} data-testid="raw-selection">
          {"**literal_source**"}
        </pre>
        <p ref={publicSource} data-testid="public-copy-source">
          Read <a href={viewerHref}>the report</a> and{" "}
          <a href={`/projects/${privateProject}/file?path=private.md`}>
            <code>~/other/private.md</code>
          </a>
          .
        </p>
        {Array.from({ length: 250 }, (_, i) => (
          <HistoryBlock key={i} index={i} />
        ))}
        {actions.floatingSelectionActions}
      </div>
      <footer
        {...reply.handlers}
        style={{
          position: "fixed",
          bottom: 0,
          left: 0,
          right: 0,
          background: "var(--bg-secondary)",
          padding: "12px 16px",
          borderTop: "1px solid var(--border-color)",
        }}
      >
        <div data-selection-actions-mobile-slot />
        <textarea
          aria-label="Message"
          data-composer-input
          placeholder={reply.placeholder ?? "Message"}
          ref={composer}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          style={{
            boxSizing: "border-box",
            width: "100%",
            height: 72,
            padding: 10,
            font: "16px sans-serif",
            color: "var(--text-primary)",
            background: "var(--bg-surface)",
            border: "1px solid var(--border-color)",
            borderRadius: 8,
          }}
        />
        <output aria-label="Concurrent updates">Updates: {tick}</output>
      </footer>
      {actions.mobileSelectionActions}
      {actions.selectionContextMenu}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <I18nProvider>
    <ToastProvider>
      <SessionComposerProvider insert={() => {}}>
        <Fixture />
      </SessionComposerProvider>
    </ToastProvider>
  </I18nProvider>,
);
