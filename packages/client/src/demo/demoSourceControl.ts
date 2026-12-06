/**
 * The demo's project files and Source Control: captured diffs, file
 * contents and folder listings, plus review comments and review submission
 * kept in memory (plan 202 step 6).
 */
import { generateUUID } from "../lib/uuid";
import { DemoHttpError } from "./demoHttpError";

type Json = Record<string, unknown>;

export interface DemoGitFixture {
  status: Json;
  diffs: Record<string, Json>;
  revisions: Record<string, Json>;
  untracked: Record<string, Json>;
  files: Record<string, Json>;
  folders: Record<string, Json>;
  projections: Json;
  comments: Json;
  submissions: Json;
}

/** Delivers a submitted review as a prompt and names the session it reached. */
export type DemoReviewDelivery = (
  projectId: string,
  target: string,
  prompt: string,
  newSession: Json | undefined,
) => string;

function reviewPrompt(comments: Json[]): string {
  const lines = comments.map((comment) => {
    const anchor = (comment.anchor ?? {}) as Json;
    const line = anchor.newLine ?? anchor.oldLine;
    return `- \`${String(anchor.path)}${line ? `:${line}` : ""}\` — ${String(comment.text)}`;
  });
  return ["Please address these review comments:", "", ...lines].join("\n");
}

export class DemoSourceControl {
  private readonly git: Record<string, DemoGitFixture>;
  /** Project id → absolute project path. */
  private readonly projectPaths: Map<string, string>;
  private readonly deliver: DemoReviewDelivery;
  private readonly comments = new Map<string, Json[]>();
  private readonly batches = new Map<string, Json[]>();

  constructor(
    git: Record<string, DemoGitFixture>,
    projectPaths: Map<string, string>,
    deliver: DemoReviewDelivery,
  ) {
    this.git = git;
    this.projectPaths = projectPaths;
    this.deliver = deliver;
    for (const [projectId, fixture] of Object.entries(git)) {
      this.comments.set(
        projectId,
        JSON.parse(JSON.stringify(fixture.comments.comments ?? [])) as Json[],
      );
      this.batches.set(projectId, []);
    }
  }

  /** The project-relative path for a relative, `./` or absolute file path. */
  private relative(projectId: string, path: string): string {
    const root = this.projectPaths.get(projectId);
    let relative = path.replace(/^\.\//, "");
    if (root && relative.startsWith(`${root}/`))
      relative = relative.slice(root.length + 1);
    return relative.replace(/^\/+/, "");
  }

  /** `rest` is the path after `/projects/:projectId`. */
  read(projectId: string, rest: string[], query: URLSearchParams): unknown {
    const git = this.git[projectId];
    if (!git) return undefined;
    const path = query.get("path") ?? "";
    if (rest[0] === "git") {
      if (rest.length === 1) return git.status;
      if (rest[1] === "file-revision")
        return git.revisions[this.relative(projectId, path)];
      if (rest[1] === "untracked-files") return git.untracked[path];
      if (rest[1] === "file-projections") return git.projections;
      return undefined;
    }
    if (rest[0] === "review") {
      if (rest[1] === "comments") return this.commentsList(projectId);
      if (rest[1] === "submissions") return git.submissions;
      return undefined;
    }
    if (rest[0] === "files") {
      if (rest[1] === "list") {
        const listing = git.folders[this.relative(projectId, path)];
        if (!listing) throw new DemoHttpError(404, "Folder not found");
        return listing;
      }
      if (rest.length !== 1) return undefined;
      const file = git.files[this.relative(projectId, path)];
      if (!file) throw new DemoHttpError(404, "File not found");
      if (query.get("metadata") === "only")
        return { metadata: file.metadata, rawUrl: file.rawUrl };
      return file;
    }
    if (rest[0] === "file-owner") return this.fileOwner(path);
    return undefined;
  }

  /** `rest` is the path after `/projects/:projectId`. */
  write(
    method: string,
    projectId: string,
    rest: string[],
    body: Json,
  ): unknown {
    const git = this.git[projectId];
    if (!git) return undefined;
    if (rest[0] === "git" && rest[1] === "diff") {
      const path = this.relative(projectId, String(body.path ?? ""));
      return git.diffs[`${path}:${body.staged ? "staged" : "worktree"}`];
    }
    if (rest[0] !== "review") return undefined;
    if (rest[1] === "comments")
      return this.changeComment(method, projectId, rest[2], body);
    if (rest[1] === "preview" && method === "POST")
      return this.preview(projectId);
    if (rest[1] === "submit" && method === "POST")
      return this.submit(projectId, body);
    return undefined;
  }

  /** A raw project file for `/api/projects/:id/files/raw?path=`. */
  blob(path: string): Blob | undefined {
    const url = new URL(path, "https://demo.invalid");
    const match = /\/projects\/([^/]+)\/files\/raw$/.exec(url.pathname);
    if (!match?.[1]) return undefined;
    const projectId = decodeURIComponent(match[1]);
    const file =
      this.git[projectId]?.files[
        this.relative(projectId, url.searchParams.get("path") ?? "")
      ];
    if (typeof file?.content !== "string") return undefined;
    const metadata = (file.metadata ?? {}) as Json;
    return new Blob([file.content], {
      type: String(metadata.mimeType ?? "text/plain"),
    });
  }

  private fileOwner(path: string): Json {
    for (const [projectId, root] of this.projectPaths)
      if (path.startsWith(`${root}/`))
        return {
          owner: {
            projectId,
            projectPath: root,
            relativePath: path.slice(root.length + 1),
          },
        };
    return { owner: null };
  }

  private commentsList(projectId: string): Json {
    const comments = this.comments.get(projectId) ?? [];
    return {
      version: 1,
      comments,
      batches: this.batches.get(projectId) ?? [],
      pendingCount: comments.filter((comment) => comment.status === "pending")
        .length,
    };
  }

  private changeComment(
    method: string,
    projectId: string,
    commentId: string | undefined,
    body: Json,
  ): unknown {
    const comments = this.comments.get(projectId);
    if (!comments) return undefined;
    if (method === "POST" && !commentId) {
      const comment = {
        id: generateUUID(),
        anchor: body.anchor,
        text: String(body.text ?? ""),
        status: "pending",
        createdAt: new Date().toISOString(),
      };
      comments.push(comment);
      return { comment };
    }
    const index = comments.findIndex((comment) => comment.id === commentId);
    if (index === -1) throw new DemoHttpError(404, "Comment not found");
    if (method === "DELETE") {
      comments.splice(index, 1);
      return { ok: true };
    }
    if (method === "PATCH") {
      const comment = { ...comments[index], ...body };
      comments[index] = comment;
      return { comment };
    }
    return undefined;
  }

  private preview(projectId: string): Json {
    const pending = (this.comments.get(projectId) ?? []).filter(
      (comment) => comment.status === "pending",
    );
    return {
      items: pending.map((comment) => {
        const anchor = (comment.anchor ?? {}) as Json;
        return {
          comment,
          // The demo's tree never moves under a comment.
          relocation: {
            status: "relocated",
            path: anchor.path,
            line: anchor.newLine ?? anchor.oldLine ?? undefined,
            snippet: anchor.snippet ?? "",
            moved: false,
          },
          defaultDiscard: false,
        };
      }),
      pendingCount: pending.length,
    };
  }

  private submit(projectId: string, body: Json): Json {
    const comments = this.comments.get(projectId) ?? [];
    const include = new Set(
      Array.isArray(body.include) ? body.include.map(String) : [],
    );
    const consumed = comments.filter(
      (comment) =>
        comment.status === "pending" && include.has(String(comment.id)),
    );
    if (!consumed.length)
      throw new DemoHttpError(400, "Choose at least one comment to submit");
    const sessionId = this.deliver(
      projectId,
      typeof body.target === "string" ? body.target : "new",
      reviewPrompt(consumed),
      body.newSession && typeof body.newSession === "object"
        ? (body.newSession as Json)
        : undefined,
    );
    const batchId = generateUUID();
    const submittedAt = new Date().toISOString();
    for (const comment of consumed) {
      comment.status = "archived";
      comment.archivedAt = submittedAt;
      comment.batchId = batchId;
      comment.targetSessionId = sessionId;
    }
    this.batches.get(projectId)?.push({
      id: batchId,
      submittedAt,
      targetSessionId: sessionId,
      commentIds: consumed.map((comment) => comment.id),
    });
    return {
      sessionId,
      batchId,
      consumed: consumed.map((comment) => comment.id),
      ...(typeof body.submissionId === "string"
        ? { submissionId: body.submissionId }
        : {}),
    };
  }
}
