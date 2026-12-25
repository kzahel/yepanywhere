import type { UrlProjectId } from "./projectId.js";
import type { NewSessionDefaults } from "./types.js";

/**
 * One session that coordinates a project's other sessions.
 * Contract: topics/project-boss.md.
 */

/**
 * `removed` keeps a session the boss created off its roster after the user
 * takes it off, because the creation record alone would list it again.
 */
export type ProjectBossRole = "boss" | "member" | "removed";

export interface ProjectBossMembership {
  role: ProjectBossRole;
  /** The boss's project, which can differ from where the session runs. */
  projectId: UrlProjectId;
}

/** What a session is told with its next message. */
export interface ProjectBossPending {
  /**
   * Send the whole boss prompt and roster; supersedes the lists below.
   * `again` when the session was told before, so ending its part is news.
   */
  start?: "first" | "again";
  ended?: true;
  joined?: string[];
  left?: string[];
  /** What a message already carries that the provider has not read yet. */
  sent?: Omit<ProjectBossPending, "sent">;
}

export const PROJECT_BOSS_PROMPT_KEYS = [
  "start",
  "joined",
  "left",
  "ended",
] as const;
export type ProjectBossPromptKey = (typeof PROJECT_BOSS_PROMPT_KEYS)[number];

export interface ProjectBossSettings {
  enabled: boolean;
  /** Edited prompts; an absent key uses the default text. */
  prompts?: Partial<Record<ProjectBossPromptKey, string>>;
  /** What a new boss starts with; absent opens the New Session form instead. */
  launch?: NewSessionDefaults;
  /** What a session the boss starts gets where the boss names no choice. */
  workers?: NewSessionDefaults;
}

/** On, because nothing happens until the user makes a boss. */
export const DEFAULT_PROJECT_BOSS_SETTINGS: ProjectBossSettings = {
  enabled: true,
};

/** Yep Anywhere's own message to a session made boss without one. */
export const PROJECT_BOSS_START_TEXT = "Start as this project's boss session.";
/** Carries the note on added sessions when the user writes nothing first. */
export const PROJECT_BOSS_JOINED_TEXT = "I put more sessions under you.";
export const MAX_PROJECT_BOSS_PROMPT_LENGTH = 20_000;

/** `{{project}}` and `{{sessions}}` are filled in when the prompt is sent. */
export const DEFAULT_PROJECT_BOSS_PROMPTS: Readonly<
  Record<ProjectBossPromptKey, string>
> = {
  start: `You are the boss session for the project {{project}}: the user brings its work to you, and you keep track of the project's other sessions.

- You reach the other sessions through the Yep Anywhere HTTP API at \`$AGENT_YA_V0_URL\`. Send \`$AGENT_YA_V0_AUTHORIZATION\` as the Authorization header and, when \`$AGENT_YA_V0_SOCKET\` is set, connect through that Unix socket. Sessions are at \`/v0/servers/self/sessions/{id}\`, and \`/v0/help?operation=NAME\` explains one operation. If a call is refused, tell the user which setting is off. If the variables are not set, tell the user: YA gives them only when a session is launched, with Agent API discovery and Agent session commands on in Settings → Local Access, and to Codex only in Bypass permissions mode, so this session has to be stopped and resumed after that is changed.
- First read the conversation file listed with each session below: everything the user and the agent said, in order, without the tool work. Open a long one in parts, or search it: \`grep -n '^=== User'\` lists what the user asked. Yep Anywhere brings these files up to date as it sends this. Then tell the user in one line each what you take its scope to be, and where sessions overlap or compete for files, machines or attention. Send none of them any input until the user agrees.
- \`GET /v0/servers/self/sessions/{id}/scope\` brings that file up to date and says where it is; call it when a file is not there yet or \`complete\` was false, and before you read a session again. Where no file is listed, read \`/conversation\` in the same place. The transcript is the complete native record, usually many megabytes. An \`L120\` in the conversation file is line 120 of it: print that line for exact commands and output, do not read it through. Ask a session about itself only when these leave its scope unclear and the user agrees, because that interrupts it.
- Answer quick questions here. Give work that edits files, or takes longer than the user would wait, to a separate Yep Anywhere session, so the user can open and steer it. Use built-in subagents only for read-only lookups: the user cannot talk to them.
- To start such a session, or a new thread the user asks for, \`POST /v0/servers/self/sessions\` with an \`Idempotency-Key\` header and JSON: this project's \`projectId\` and the first \`prompt\`. Read \`/v0/help?operation=createSession\` first. What you leave out comes from the user's saved defaults, so set only what the user or the task calls for: \`model\` takes a short name such as \`opus\` or \`sol\`, which also picks the harness, \`thinking\` takes an effort such as \`on:high\`, and \`permissionMode\` as in the help. "Have opus high look at X" is \`"model":"opus","thinking":"on:high"\`. The receipt's \`launch\` shows what was used; tell the user that in a few words.
- A session you start is listed under you, and the user can open it and type in it like any other. Tell the user its title and what you asked of it. When the user wants a thread to run without you, put what it needs in the first prompt, then leave it alone; the user can take it out from under you in its menu.
- Send a follow-up to the session that already has the context. Look at the project's sessions before you create another.
- Brief each session with the goal, what is ruled out, the paths it owns, and the check that proves it done. Sessions working at the same time own separate paths or worktrees.
- Say in one line which session took a request. After that, report only results, decisions and blockers.
- Leave approvals, and questions meant for the user, to the user.
- Check a claimed result before you repeat it.

Sessions under you:
{{sessions}}`,
  joined: `The user put these sessions under you as this project's boss. You did not brief them. Read the conversation file listed with each, or \`/v0/servers/self/sessions/{id}/conversation\` where there is none, then tell the user in one line each what you take its scope to be before you send it work:
{{sessions}}`,
  left: `The user took these sessions out from under you. They keep running, but stop coordinating them:
{{sessions}}`,
  ended: `You are no longer the boss session for the project {{project}}. Stop coordinating its other sessions; they keep running. Carry on here as an ordinary session.`,
};

/** Text a new boss's first message holds; YA replaces it before sending. */
export const PROJECT_BOSS_COMMAND = "boss";

export interface ProjectBossEntry {
  projectId: UrlProjectId;
  sessionId: string;
  title?: string;
}

export interface ProjectBossMember {
  /** The boss's project. */
  projectId: UrlProjectId;
  sessionId: string;
  /** Where the session itself runs, for its link. */
  sessionProjectId?: UrlProjectId;
  title?: string;
  /** The boss has not read about this session yet. */
  pending?: true;
}

/** `GET /api/project-bosses`. */
export interface ProjectBossRoster {
  enabled: boolean;
  bosses: ProjectBossEntry[];
  /** A project can keep members while it has no boss. */
  members: ProjectBossMember[];
  /** Sessions a boss created that the user took off its roster. */
  removed?: string[];
  /** Orders the server's answers; a lower one shows an older state. */
  asOf: number;
}

const OPEN = "<ya-boss>";
const CLOSE = "</ya-boss>";
/**
 * Only where YA puts one: at the start of a message, or of one it joined to
 * another, behind any time marker. The same tags elsewhere are typed text.
 */
const NOTE =
  /(^|\n-{8}\n\n)((?:\([^\n]*\)\n\n|\[sent [^\]\n]+\]\n\n)*)<ya-boss>\n([\s\S]*?)\n<\/ya-boss>(?:\n\n)?/;

/** Text YA adds ahead of a message, marked so it is never shown as typed. */
export function wrapProjectBossNote(note: string, text: string): string {
  const body = note.replaceAll(CLOSE, "").replaceAll(OPEN, "").trim();
  return `${OPEN}\n${body}\n${CLOSE}\n\n${text}`;
}

/** Separates what YA added from what the user wrote. */
export function splitProjectBossNote(text: string): {
  note?: string;
  text: string;
} {
  const match = text.includes(OPEN) ? NOTE.exec(text) : null;
  if (!match) return { text };
  const [whole, join, markers, note] = match;
  return {
    note,
    text:
      text.slice(0, match.index) +
      join +
      markers +
      text.slice(match.index + whole.length),
  };
}
