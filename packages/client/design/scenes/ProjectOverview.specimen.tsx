/*
 * Proposal mockup: one project's sessions, grouped by what they want from the
 * user. Fixture text only; nothing here reads a server. Delete it when the
 * overview is built or dropped (topics/ui-design.md, Mockup lifecycle).
 */
import { type ReactNode, useState } from "react";
import { Badge, type BadgeTone } from "../../src/components/ui/Badge";
import { Button } from "../../src/components/ui/Button";
import type { SpecimenMeta } from "../specimen";
import styles from "./ProjectOverview.module.css";

export default {
  title: "Scenes/Project overview",
  parameters: {
    layer: "scene",
    width: "fill",
    description:
      "Proposal, not implemented. A project's sessions grouped by what they want from you: each row leads with the request or result, with the session title beneath it.",
  },
} satisfies SpecimenMeta;

interface Row {
  id: string;
  kind: string;
  tone: BadgeTone;
  headline: string;
  session: string;
  meta: string;
  actions?: ReactNode;
}

const NEEDS_YOU: Row[] = [
  {
    id: "borderline",
    kind: "Question",
    tone: "warning",
    headline: "Delete the borderline test sessions too?",
    session: "Remove temporary test projects",
    meta: "Claude · 1d",
    actions: (
      <>
        <Button size="small">Delete them</Button>
        <Button size="small">Keep them</Button>
        <Button size="small" variant="ghost">
          Reply…
        </Button>
      </>
    ),
  },
  {
    id: "approval",
    kind: "Blocked",
    tone: "danger",
    headline: "Allow reading ~/.codex/config.toml?",
    session: "Codex drops --boot-none",
    meta: "Codex · 4m · turn is waiting",
    actions: (
      <>
        <Button size="small">Allow</Button>
        <Button size="small">Deny</Button>
      </>
    ),
  },
  {
    id: "restart",
    kind: "Your action",
    tone: "warning",
    headline: "Restart the provider-host workers to load the new Claude SDK",
    session: "Provider updates, and 1 other session",
    meta: "Claude, Codex · 5d",
    actions: (
      <Button size="small" variant="ghost">
        Mark done
      </Button>
    ),
  },
];

const TO_REVIEW: Row[] = [
  {
    id: "budget",
    kind: "Decision made",
    tone: "info",
    headline:
      "Oversized files are now checked against git, so Kyle's rule changed",
    session: "Browser tab title beacon",
    meta: "Claude · 15h",
  },
  {
    id: "stop",
    kind: "Screenshots",
    tone: "info",
    headline: "Stopped Codex turns now say who interrupted them",
    session: "Steering interrupts Codex tool calls",
    meta: "Codex · 5d · 2 images",
  },
];

const WORKING: Row[] = [
  {
    id: "rebase",
    kind: "Working",
    tone: "success",
    headline: "Checking a scroll race in the transcript test",
    session: "Finish rebase",
    meta: "Claude · now",
  },
];

function OverviewRow({ row }: { row: Row }) {
  return (
    <li className={styles.row}>
      <div className={styles.kind}>
        <Badge tone={row.tone}>{row.kind}</Badge>
      </div>
      <div className={styles.text}>
        <a className={styles.headline} href="#/scenes-project-overview">
          {row.headline}
        </a>
        <div className={styles.meta}>
          <span className={styles.session}>{row.session}</span>
          <span className={styles.facts}>{row.meta}</span>
        </div>
      </div>
      {row.actions ? <div className={styles.actions}>{row.actions}</div> : null}
    </li>
  );
}

function Section({ title, rows }: { title: string; rows: Row[] }) {
  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>
        {title}
        <Badge shape="count">{rows.length}</Badge>
      </h2>
      <ul className={styles.rows}>
        {rows.map((row) => (
          <OverviewRow key={row.id} row={row} />
        ))}
      </ul>
    </section>
  );
}

export function Overview() {
  const [showSettled, setShowSettled] = useState(false);
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1 className={styles.title}>yepanywhere</h1>
        <Button size="small" variant="primary">
          New session
        </Button>
      </header>
      <Section title="Needs you" rows={NEEDS_YOU} />
      <Section title="Worth a look" rows={TO_REVIEW} />
      <Section title="Working" rows={WORKING} />
      <section className={styles.section}>
        <h2 className={styles.heading}>
          Settled
          <Badge shape="count">12</Badge>
          <Button
            size="small"
            variant="ghost"
            aria-expanded={showSettled}
            onClick={() => setShowSettled((open) => !open)}
          >
            {showSettled ? "Hide" : "Show"}
          </Button>
        </h2>
        <p className={styles.note}>
          4 push requests cleared: their commits are on origin/main.
        </p>
        {showSettled ? (
          <ul className={styles.rows}>
            <OverviewRow
              row={{
                id: "sidebar",
                kind: "Pushed",
                tone: "neutral",
                headline: "Middle-click on the sidebar icon opens a new window",
                session: "Collapsed sidebar middle-click",
                meta: "Claude · 3d",
              }}
            />
          </ul>
        ) : null}
      </section>
    </div>
  );
}
Overview.storyName = "Overview";
