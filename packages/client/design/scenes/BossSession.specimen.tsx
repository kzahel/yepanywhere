/*
 * Proposal mockup: making a session the project's boss, and adding sessions to
 * it. Fixture text only. Delete it when the feature is built or dropped
 * (gaps/sketches/project-boss-session.md).
 */
import { useEffect } from "react";
import { MemoryRouter } from "react-router-dom";
import { SessionParentBar } from "../../src/components/SessionParentBar";
import { Badge } from "../../src/components/ui/Badge";
import { Button } from "../../src/components/ui/Button";
import { Menu, MenuItem, useMenuTrigger } from "../../src/components/ui/Menu";
import type { SpecimenMeta } from "../specimen";
import styles from "./BossSession.module.css";

export default {
  title: "Scenes/Boss session",
  parameters: {
    layer: "scene",
    width: "fill",
    description:
      "Proposal, not implemented. One entry in the session menu, which sidebar rows, session lists and the session header share, changes with the session's role.",
  },
} satisfies SpecimenMeta;

function RoleMenu({
  caption,
  title,
  badge,
  action,
  description,
}: {
  caption: string;
  title: string;
  badge?: string;
  action: string;
  description: string;
}) {
  const menu = useMenuTrigger();
  const { setOpen } = menu;
  // Open on mount so the page and captures show the surface.
  useEffect(() => setOpen(true), [setOpen]);
  return (
    <div className={styles.stage}>
      <p className={styles.caption}>{caption}</p>
      <div className={styles.row}>
        <span className={styles.title}>{title}</span>
        {badge ? <Badge size="small">{badge}</Badge> : null}
        <Button {...menu.triggerProps} size="dense" aria-label="Options">
          ⋯
        </Button>
      </div>
      <Menu
        open={menu.open}
        onClose={menu.close}
        anchorRef={menu.anchorRef}
        aria-label={`Options for ${title}`}
        placement="bottom-end"
        autoFocus={false}
      >
        <MenuItem>Star</MenuItem>
        <MenuItem>Move to category</MenuItem>
        <MenuItem description={description}>{action}</MenuItem>
        <MenuItem>Rename...</MenuItem>
      </Menu>
    </div>
  );
}

export function Menus() {
  return (
    <div className={styles.grid}>
      <RoleMenu
        caption="Project has no boss"
        title="Plan the inbox work"
        action="Make project boss"
        description="Sends it the boss instructions"
      />
      <RoleMenu
        caption="Project has a boss"
        title="Fix sidebar middle-click"
        action="Add to boss"
        description="Plan the inbox work"
      />
      <RoleMenu
        caption="Already added"
        title="Codex stop notice"
        action="Remove from boss"
        description="The session keeps running"
      />
      <RoleMenu
        caption="The boss itself"
        title="Plan the inbox work"
        badge="Boss"
        action="Stop being boss"
        description="Its 3 sessions stay listed"
      />
    </div>
  );
}
Menus.storyName = "Session menu by role";

export function InSession() {
  return (
    <MemoryRouter>
      <div className={styles.bars}>
        <p className={styles.caption}>Top of an added session</p>
        <SessionParentBar href="/" label="Boss:" title="Plan the inbox work">
          <Button size="dense" variant="ghost">
            Remove
          </Button>
        </SessionParentBar>
        <p className={styles.caption}>Above the boss's composer, expanded</p>
        <div className={styles.rail}>
          <div className={styles.railRow}>
            <strong>Sessions</strong>
            <Badge tone="warning" size="small">
              1 active · 2 finished
            </Badge>
          </div>
          <div className={styles.railRow}>
            <span className={styles.title}>Codex stop notice</span>
            <Badge size="small">Added</Badge>
            <span className={styles.age}>4m</span>
          </div>
          <div className={styles.railRow}>
            <span className={styles.title}>Parse status lines</span>
            <span className={styles.age}>2h</span>
          </div>
          <div className={styles.railRow}>
            <span className={styles.title}>Server-side dismissals</span>
            <span className={styles.age}>5h</span>
          </div>
          <div className={styles.railRow}>
            <Button size="small" variant="ghost">
              Add session…
            </Button>
          </div>
        </div>
      </div>
    </MemoryRouter>
  );
}
InSession.storyName = "Inside the sessions";
