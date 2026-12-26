import { useI18n } from "../i18n";
import styles from "./SessionWorktreeBadge.module.css";
import { Badge } from "./ui/Badge";

/**
 * The worktree's own folder name. A project below the repository root has the
 * same trailing folders in every worktree, so those say nothing about which.
 */
function worktreeFolderName(
  worktreePath: string,
  projectPath: string | undefined,
): string {
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(worktreePath);
  const folders = (path: string) =>
    path.split(windows ? /[\\/]/ : "/").filter(Boolean);
  // Windows folder names differ in case without naming another folder.
  const name = (folder: string | undefined) =>
    windows ? folder?.toLowerCase() : folder;
  const worktree = folders(worktreePath);
  const project = folders(projectPath ?? "");
  while (
    worktree.length > 1 &&
    name(worktree.at(-1)) === name(project.at(-1))
  ) {
    worktree.pop();
    project.pop();
  }
  return worktree.at(-1) ?? worktreePath;
}

/**
 * Names the git worktree a session runs in, beside the project it is listed
 * under. Nothing is shown for a session in the project's own folder.
 */
export function SessionWorktreeBadge({
  worktreePath,
  projectPath,
  className,
}: {
  worktreePath: string | undefined;
  projectPath: string | undefined;
  className?: string;
}) {
  const { t } = useI18n();
  if (!worktreePath) return null;
  const label = t("sessionWorktreeBadge", { path: worktreePath });
  return (
    <Badge
      className={className}
      role="img"
      aria-label={label}
      tooltip={label}
      data-testid="session-worktree-badge"
      icon={
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="6" y1="3" x2="6" y2="15" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
      }
    >
      <span className={styles.name}>
        {worktreeFolderName(worktreePath, projectPath)}
      </span>
    </Badge>
  );
}
