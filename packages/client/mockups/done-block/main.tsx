import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { YaDoneBlock } from "@yep-anywhere/shared/transcript/yaDoneBlocks";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { RenderItemComponent } from "../../src/components/RenderItemComponent";
import { I18nProvider } from "../../src/i18n";
import "../../src/styles/purposeGlobals";
import styles from "./DoneBlock.module.css";

const STEP: YaDoneBlock = {
  scope: "step",
  summary:
    "Trailer rule settled and gap file cut to one item; both commits are still pending on the slow disk.",
};
const ALL: YaDoneBlock = {
  scope: "all",
  summary: "Trailer rule and gap cleanup committed; hooks pass.",
};
const RECAP =
  "Settled the commit trailer rule and trimmed the gap file to one open item. Next: land both commits once the disk recovers.";

/** The production recap or prose row, unmodified. */
function Row({ item }: { item: object }) {
  return (
    <RenderItemComponent
      item={{ sourceMessages: [], ...item } as unknown as RenderItem}
      isStreaming={false}
      thinkingExpanded={false}
      toggleThinkingExpanded={() => {}}
    />
  );
}

const Prose = ({ id, text }: { id: string; text: string }) => (
  <Row item={{ type: "text", id, text, augmentHtml: `<p>${text}</p>` }} />
);
const Recap = ({ id }: { id: string }) => (
  <Row item={{ type: "system", id, subtype: "away_summary", content: RECAP }} />
);

/** Solid disc: everything asked for is done. Open ring: one step is. */
function DoneMark({ scope }: { scope: YaDoneBlock["scope"] }) {
  return (
    <svg
      className={styles.mark}
      viewBox="0 0 16 16"
      aria-hidden="true"
      data-scope={scope}
    >
      <circle className={styles.disc} cx="8" cy="8" r="6.75" />
      <path className={styles.check} d="M5 8.3 7.2 10.5 11.2 5.9" />
    </svg>
  );
}

function Done({ done, boxed }: { done: YaDoneBlock; boxed?: boolean }) {
  return (
    <div className={styles.done} data-boxed={boxed || undefined}>
      <DoneMark scope={done.scope} />
      <div className={styles.body}>
        <span className={styles.label} data-scope={done.scope}>
          {done.scope === "all" ? "All done" : "Step done"}
        </span>{" "}
        <span className={styles.summary}>{done.summary}</span>
      </div>
    </div>
  );
}

function Variant({ title, boxed }: { title: string; boxed?: boolean }) {
  const id = boxed ? "b" : "a";
  return (
    <section className={styles.variant}>
      <h2>{title}</h2>
      <Prose id={`${id}1`} text="The gap file now lists only the open item." />
      <Done done={STEP} boxed={boxed} />
      <Recap id={`${id}2`} />
      <Prose id={`${id}3`} text="Both commits landed." />
      <Done done={ALL} boxed={boxed} />
    </section>
  );
}

function App() {
  return (
    <main className={styles.page}>
      <Variant title="A · unboxed (recommended)" />
      <Variant title="B · recap box" boxed />
    </main>
  );
}

const theme = new URLSearchParams(location.search).get("theme");
if (theme) document.documentElement.dataset.theme = theme;
createRoot(document.getElementById("root")!).render(
  <I18nProvider>
    <MemoryRouter>
      <App />
    </MemoryRouter>
  </I18nProvider>,
);
