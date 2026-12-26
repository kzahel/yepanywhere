import type { GitWorktreeSummary } from "@yep-anywhere/shared";
import { Button } from "../components/ui/Button";
import { Menu, MenuItem, useMenuTrigger } from "../components/ui/Menu";
import { useTextTooltipAttributes } from "../hooks/useTooltipAppearance";
import type { TranslationFn } from "../i18n";
import styles from "./SourceWorktreeSelector.module.css";

/**
 * Switches Source Control between the working trees of one repository. The
 * status bar beside it names the branch, so the trigger names only the tree.
 */
export function SourceWorktreeSelector({
  worktrees,
  activeProjectId,
  onSelect,
  t,
}: {
  worktrees: readonly GitWorktreeSummary[];
  activeProjectId: string;
  onSelect: (worktree: GitWorktreeSummary) => void;
  t: TranslationFn;
}) {
  const menu = useMenuTrigger();
  const nameOf = (worktree: GitWorktreeSummary) =>
    worktree.isMain ? t("sourceWorktreeMain") : worktree.name;
  const active = worktrees.find(
    (worktree) => worktree.projectId === activeProjectId,
  );
  const label = active ? nameOf(active) : t("sourceWorktreeSelect");
  const tooltipAttributes = useTextTooltipAttributes(
    active?.path ?? t("sourceWorktreeSelect"),
  );
  return (
    <>
      <Button
        {...menu.triggerProps}
        {...tooltipAttributes}
        size="small"
        className={styles.trigger}
        data-selected={menu.open}
        data-testid="source-worktree-selector"
        aria-label={t("sourceWorktreeCurrent", { name: label })}
      >
        <svg
          className={styles.glyph}
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 6a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />
        </svg>
        <span className={styles.name}>{label}</span>
        <svg
          className={styles.glyph}
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </Button>
      <Menu
        open={menu.open}
        onClose={menu.close}
        anchorRef={menu.anchorRef}
        placement="bottom-start"
        phoneSheet
        aria-label={t("sourceWorktreeSelect")}
      >
        {worktrees.map((worktree) => (
          <MenuItem
            key={worktree.projectId}
            kind="radio"
            checked={worktree === active}
            description={worktree.branch ?? t("gitStatusDetachedHead")}
            tooltip={worktree.path}
            onSelect={() => {
              if (worktree !== active) onSelect(worktree);
            }}
          >
            {nameOf(worktree)}
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}
