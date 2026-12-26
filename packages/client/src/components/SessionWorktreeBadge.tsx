import { worktreeFolderName } from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { sessionFilesProjectId } from "../contexts/SessionMetadataContext";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useTextTooltipAttributes } from "../hooks/useTooltipAppearance";
import { useI18n } from "../i18n";
import styles from "./SessionWorktreeBadge.module.css";
import { Badge } from "./ui/Badge";

/**
 * Names the git worktree a session runs in, beside the project it is listed
 * under, and opens that worktree in Source Control. Nothing is shown for a
 * session in the project's own folder. A shared page has no Source Control to
 * open, so the name stands alone there.
 */
export function SessionWorktreeBadge({
  worktreePath,
  projectId,
  projectPath,
  className,
}: {
  worktreePath: string | undefined;
  /** The project the session is listed under. */
  projectId: string;
  projectPath: string | undefined;
  className?: string;
}) {
  const { t } = useI18n();
  const shared = usePublicShareContext() !== null;
  if (!worktreePath) return null;
  const name = worktreeFolderName(worktreePath, projectPath);
  return shared || !projectId ? (
    <WorktreeName
      name={name}
      tooltip={t("sessionWorktreeBadge", { path: worktreePath })}
      className={className}
    />
  ) : (
    <WorktreeLink
      worktreePath={worktreePath}
      projectId={projectId}
      className={className}
    >
      <WorktreeName name={name} />
    </WorktreeLink>
  );
}

function WorktreeLink({
  worktreePath,
  projectId,
  className,
  children,
}: {
  worktreePath: string;
  projectId: string;
  className?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const basePath = useRemoteBasePath();
  const label = t("sessionWorktreeOpenSource", { path: worktreePath });
  const tooltipAttributes = useTextTooltipAttributes(label);
  const query = new URLSearchParams({
    projectId,
    worktree: sessionFilesProjectId(projectId, worktreePath),
  });
  return (
    <Link
      {...tooltipAttributes}
      className={[styles.link, className].filter(Boolean).join(" ")}
      to={`${basePath}/git-status?${query}`}
      aria-label={label}
      data-testid="session-worktree-badge"
    >
      {children}
    </Link>
  );
}

function WorktreeName({
  name,
  tooltip,
  className,
}: {
  name: string;
  tooltip?: string;
  className?: string;
}) {
  return (
    <Badge
      className={[styles.badge, className].filter(Boolean).join(" ")}
      tooltip={tooltip}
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
      <span className={styles.name}>{name}</span>
    </Badge>
  );
}
