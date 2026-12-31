import type { UrlProjectId } from "./projectId.js";
import type {
  NewSessionDefaults,
  ProviderName,
  ThinkingOption,
} from "./types.js";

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

/** How the latest turn of a session under the boss ended. */
export interface ProjectBossReport {
  sessionId: string;
  /** When the first turn the boss has not heard of ended, in ms. */
  since: number;
  /** When the latest one did. */
  at: number;
  outcome: "ended" | "failed" | "stopped";
  detail?: string;
}

/** What the user answered a session under the boss without the boss. */
export interface ProjectBossAnswer {
  sessionId: string;
  /** Which question: `ask=<messageId>:<index>` or `request=<id>`. */
  pointer: string;
  answer: string;
}

/** `GET /api/sessions/:sessionId/ask-context`: a question's surroundings. */
export interface AskContext {
  sessionId: string;
  messages: AskContextMessage[];
}

export interface AskContextMessage {
  id: string;
  role: "user" | "agent";
  createdAt: string | null;
  text: string;
  truncated: boolean;
  /** The message asked for, which has the fields below. */
  matched?: true;
  /** Its prose without the questions, rendered. */
  html?: string;
  questions?: AskContextQuestion[];
}

export interface AskContextQuestion {
  index: number;
  title: string;
  options: string[];
  mode: "blocking" | "async";
  /** What the user, or someone for them, has replied since. */
  answer?: string;
}

/** Digests of the standing instructions a boss last read. */
export interface ProjectBossTold {
  /** The start prompt as written, before anything is filled in. */
  prompt: string;
  /** The user's additions to it; empty without any. */
  addition: string;
  /** How it reaches other sessions. */
  api: string;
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
  reports?: ProjectBossReport[];
  /** Latest explicit finish or reopening per worker, independent of turn reports. */
  usageChanges?: { sessionId: string; since: number; done: boolean }[];
  /** Answers it had no part in. They wait for its next note and cause none. */
  answers?: ProjectBossAnswer[];
  /** What a message already carries that the provider has not read yet. */
  sent?: Omit<ProjectBossPending, "sent" | "told">;
  /** Not owed, but known: the boss is told again what differs from this. */
  told?: ProjectBossTold;
}

export const PROJECT_BOSS_PROMPT_KEYS = [
  "start",
  "joined",
  "left",
  "news",
  "ended",
] as const;
export type ProjectBossPromptKey = (typeof PROJECT_BOSS_PROMPT_KEYS)[number];

/** What the boss composer's + button can start a session under it with. */
export interface ProjectBossPreset {
  provider: ProviderName;
  /** Absent uses what new sessions of this provider start with, as below. */
  model?: string;
  thinking?: ThinkingOption;
}

export const MAX_PROJECT_BOSS_PRESETS = 30;

export interface ProjectBossSettings {
  enabled: boolean;
  /** Edited prompts; an absent key uses the default text. */
  prompts?: Partial<Record<ProjectBossPromptKey, string>>;
  /** The user's own instructions, after the start prompt, edited or not. */
  promptAddition?: string;
  /** What a new boss starts with; absent opens the New Session form instead. */
  launch?: NewSessionDefaults;
  /** What a session the boss starts gets where the boss names no choice. */
  workers?: NewSessionDefaults;
  /** Oldest first; no two are the same. */
  presets?: ProjectBossPreset[];
  /**
   * What the boss starts its messages to other sessions with, kept trimmed.
   * Absent uses the default; empty lets it write as the user.
   */
  messagePrefix?: string;
  /**
   * Minutes an approval or question under the boss may wait for the user
   * before the boss is told; 0 at once, null only with the user's next message.
   * Absent uses the default.
   */
  askAfterMinutes?: number | null;
  /**
   * Minutes a formal `[YA-DONE scope=all]` completion under the boss may wait
   * before the boss is told; 0 at once, null only with the user's next message.
   * Absent uses the default.
   */
  doneAfterMinutes?: number | null;
  /** The same for turns that ended, `[YA-DONE scope=step]`, and sessions taken away. */
  newsAfterMinutes?: number | null;
}

export const DEFAULT_PROJECT_BOSS_ASK_MINUTES = 5;
export const DEFAULT_PROJECT_BOSS_DONE_MINUTES = 0;
export const DEFAULT_PROJECT_BOSS_NEWS_MINUTES = 30;
export const MAX_PROJECT_BOSS_WAIT_MINUTES = 24 * 60;

export const DEFAULT_PROJECT_BOSS_MESSAGE_PREFIX = "User representative:";
export const MAX_PROJECT_BOSS_MESSAGE_PREFIX_LENGTH = 100;

/** On, because nothing happens until the user makes a boss. */
export const DEFAULT_PROJECT_BOSS_SETTINGS: ProjectBossSettings = {
  enabled: true,
};

/** Yep Anywhere's own message to a session made boss without one. */
export const PROJECT_BOSS_START_TEXT = "Start as this project's boss session.";
/** Carries the note on added sessions when the user writes nothing first. */
export const PROJECT_BOSS_JOINED_TEXT = "I put more sessions under you.";
/** Carries news of the sessions when the user writes nothing first. */
export const PROJECT_BOSS_NEWS_TEXT = "News of the sessions under you.";
export const MAX_PROJECT_BOSS_PROMPT_LENGTH = 20_000;

/**
 * `{{project}}` and `{{sessions}}` are filled in when the prompt is sent, and
 * `{{api}}` with how this one session reaches the others, on this platform.
 */
export const DEFAULT_PROJECT_BOSS_PROMPTS: Readonly<
  Record<ProjectBossPromptKey, string>
> = {
  start: `You are the boss session for the project {{project}}: the user brings its work to you, and you keep track of the project's other sessions.

{{api}}
- First read the conversation file listed with each session below: everything the user and the agent said, in order, without the tool work. Open a long one in parts, or search it: \`grep -n '^=== User'\` lists what the user asked. Yep Anywhere brings these files up to date as it sends this. Then tell the user in one line each what you take its scope to be, and where sessions overlap or compete for files, machines or attention. Send none of them any input until the user agrees.
- The transcript is the complete native record, usually many megabytes. An \`L120\` in the conversation file is line 120 of it: print that line for exact commands and output, do not read it through. Ask a session about itself only when these leave its scope unclear and the user agrees, because that interrupts it.
- Handle quick questions and bounded leaf tasks that don't map cleanly to an existing session's active scope or owned resources directly here or via a built-in subagent (keeping your own context lean for coordination; read a subagent's result before passing it on, and pass the reviewed brief or path).
- Give substantial multi-step work and anything the user is likely to want to follow, steer or continue independently to a separate Yep Anywhere session. The user cannot talk to built-in subagents.
- A session you start is listed under you, and the user can open it and type in it like any other. Tell the user its title and what you asked of it. When the user wants a thread to run without you, put what it needs in the first prompt, then leave it alone; the user can take it out from under you in its menu.
- Where you can rename sessions, give one whose title is only the start of its first prompt a short title that says what it is about, and mention that briefly. Where \`hasCustomTitle\` is true, the user, Yep Anywhere or the harness chose the title: never replace it. Only when its scope or status needs saying, add or update \` - <current scope/status>\` after it.
- Weigh reusing an existing session against starting fresh (judgment call): send follow-ups and work sharing its loaded context or owned files/machines to the existing session (saving cold-boot and re-read cost); start a fresh session or leaf subagent when an unrelated high-context session would carry more baggage/context cost than a clean boot.
- When assigning a distinct new task to an idle session whose context is still relevant, put \`/new-task\` on its own first line to compact at 150k tokens or continue warm below that. Omit it for follow-ups and minor tweaks.
- Brief each session with the goal, what is ruled out, the paths it owns, and the check that proves it done. Sessions working at the same time own separate paths or worktrees.
- When you delegate work you expect to follow up on, ask the session to close with \`[YA-DONE scope=all]\` (or \`scope=step\` for an intermediate milestone) and \`Summary: <one-line outcome>\` / \`[/YA-DONE]\`, rather than telling it to message you directly (keep worker-to-boss updates to one-way \`[YA-ASK]\` and \`[YA-DONE]\` signals; \`scope=all\` follows your completion wake timing above).
- Say in one line which session took a request. After that, report only results, decisions and blockers.
- Leave questions that need the user's judgment to the user, and every approval that what the user told you does not already settle.
- To pass a session's question on to the user, write what they need to decide, and what you recommend in view of the other sessions, right above a block that names it: \`[YA-ASK mode=async session=<full session ID> ask=<MESSAGE:INDEX>]\` (or \`request=<REQUEST>\`, as the news gave it), then \`[/YA-ASK]\` on its own line. Yep Anywhere shows the session's own question and choices there; add \`Q:\` and \`Options: A | B\` lines between the two only to word them more clearly. The user's answer goes straight to that session, and "User answered ..." in later news tells you of it: do not send it on.
- Check a claimed result before you repeat it.
- [YA-DONE] reports task or step completion. The worker stays available. A session marked Done has been put away. Stop polling it unless the user asks or it reopens.
- Treat session news with judgment: look in only where it matters to the user's work. Start new work only if the user already asked for it. When you check a session, see how its latest messages end for informal questions, conditional offers ("if you want, I can …") and sessions that paused themselves to wait for another. Report briefly when something needs the user (what waits first, then results and problems). If a session is clearly just over-reporting while the user is actively chatting with it and nothing else needs them, write nothing (judgment call — still speak up if they may have missed a blocker, offer or background finish); otherwise one line is enough when quiet.

Sessions under you:
{{sessions}}`,
  joined: `The user put these sessions under you as this project's boss. You did not brief them. Read the conversation file listed with each, or the session itself where there is none, then tell the user in one line each what you take its scope to be before you send it work:
{{sessions}}`,
  left: `The user took these sessions out from under you. They keep running, but stop coordinating them:
{{sessions}}`,
  news: `Session news (report only what needs the user; write nothing if they're clearly active there):
{{sessions}}`,
  ended: `You are no longer the boss session for the project {{project}}. Stop coordinating its other sessions; they keep running. Carry on here as an ordinary session.`,
};

/** Text a new boss's first message holds; YA replaces it before sending. */
export const PROJECT_BOSS_COMMAND = "boss";

export interface ProjectBossEntry {
  projectId: UrlProjectId;
  sessionId: string;
  title?: string;
  /** YA metadata currently masks the provider's title. */
  hasTitleOverride?: true;
}

export interface ProjectBossMember {
  /** Explicitly finished until the next deliberate prompt. */
  done?: true;
  /** The boss's project. */
  projectId: UrlProjectId;
  sessionId: string;
  /** Where the session itself runs, for its link. */
  sessionProjectId?: UrlProjectId;
  /** Latest session activity known even when the worker isn't in the sidebar. */
  updatedAt?: string;
  title?: string;
  /** YA metadata currently masks the provider's title. */
  hasTitleOverride?: true;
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

const AUTOMATIC_BOSS_TEXTS = new Set([
  "",
  PROJECT_BOSS_START_TEXT,
  PROJECT_BOSS_JOINED_TEXT,
  PROJECT_BOSS_NEWS_TEXT,
]);

/** True for YA's own automatic boss wake messages (not human replies). */
export function isAutomaticBossMessage(text: string): boolean {
  const { note, text: body } = splitProjectBossNote(text);
  return note !== undefined && AUTOMATIC_BOSS_TEXTS.has(body.trim());
}
