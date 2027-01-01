import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PROJECT_BOSS_ASK_MINUTES,
  DEFAULT_PROJECT_BOSS_DONE_MINUTES,
  DEFAULT_PROJECT_BOSS_MESSAGE_PREFIX,
  DEFAULT_PROJECT_BOSS_NEWS_MINUTES,
  type ProjectBossSettings,
} from "@yep-anywhere/shared";
import { AGENT_API_COMMAND_ENV } from "@yep-anywhere/shared/agent-api-bootstrap";
import { quoteShellWord } from "../utils/posixShell.js";

/** What one launched session can do through the v0 API, or why it cannot. */
export type AgentApiReach =
  | "commands"
  | "read-only"
  | "off"
  | "permission-mode"
  | "sandboxed"
  | "launched-before";

/** Beside this file in the npm package, in `scripts/` in a checkout. */
const YA_V0_SCRIPT = ["./ya-v0.mjs", "../../../../scripts/ya-v0.mjs"].map(
  (path) => fileURLToPath(new URL(path, import.meta.url)),
);

function yaV0Script(): string {
  return YA_V0_SCRIPT.find((path) => existsSync(path)) ?? YA_V0_SCRIPT[0]!;
}

/** What the launch instructions' fixed `ya-v0` command expands to. */
export function yaV0Environment(): Record<string, string> {
  return {
    [AGENT_API_COMMAND_ENV.runtime]: process.execPath,
    [AGENT_API_COMMAND_ENV.script]: yaV0Script(),
  };
}

/**
 * The whole command, since a shell profile can drop what YA adds to PATH. It
 * runs on YA's own runtime and takes the connection from the environment.
 */
export function yaV0Command(
  platform: NodeJS.Platform = process.platform,
  runtime = process.execPath,
  script = yaV0Script(),
): string {
  // Forward slashes and double quotes are read alike by cmd, PowerShell and
  // the Git Bash that Claude Code uses.
  return platform === "win32"
    ? [runtime, script]
        .map((part) => `"${part.replaceAll("\\", "/")}"`)
        .join(" ")
    : [runtime, script].map(quoteShellWord).join(" ");
}

const SETTINGS = "Settings → Local Access";
const RELAUNCH = "then stop this session and resume it";
const FIXES = {
  off: `turn on Agent API discovery and Agent session commands in ${SETTINGS}, ${RELAUNCH}`,
  "permission-mode": `set this session to Bypass permissions, because Codex blocks the connection in its other modes, ${RELAUNCH}`,
  sandboxed: "use a session without a sandbox as the boss",
  "launched-before": `stop this session and resume it, because it was launched before that access was turned on`,
} as const;

/** When YA starts a turn of the boss's to tell it something. */
function unaskedNews(
  ask: number | null,
  done: number | null,
  news: number | null,
): string {
  const after = (minutes: number) =>
    minutes === 0 ? "at once" : `after ${minutes} minutes`;
  const kinds = [
    ...(ask === null
      ? []
      : [`of an approval or question nobody answered, ${after(ask)}`]),
    ...(done === null
      ? []
      : [`of a formal \`[YA-DONE scope=all]\` completion, ${after(done)}`]),
    ...(news === null ? [] : [`of the rest, ${after(news)}`]),
  ];
  return kinds.length
    ? `Without one it sends you a message of its own: ${kinds.join("; ")}.`
    : "It never sends you a message of its own about that.";
}

/** The part of a boss's prompt that says how it reaches other sessions. */
export function bossApiInstructions(
  reach: AgentApiReach,
  projectId: string,
  {
    messagePrefix = DEFAULT_PROJECT_BOSS_MESSAGE_PREFIX,
    askAfterMinutes = DEFAULT_PROJECT_BOSS_ASK_MINUTES,
    doneAfterMinutes = DEFAULT_PROJECT_BOSS_DONE_MINUTES,
    newsAfterMinutes = DEFAULT_PROJECT_BOSS_NEWS_MINUTES,
    provider,
  }: Partial<ProjectBossSettings> & { provider?: string } = {},
  platform: NodeJS.Platform = process.platform,
  command = yaV0Command(platform),
): string {
  if (reach !== "commands" && reach !== "read-only")
    return `- This session has no connection to Yep Anywhere, so it cannot start other sessions, send them anything or see their state. Say so to the user first, with the remedy: ${FIXES[reach]}. Until then, read the files listed with each session, tell the user what you would send, and do not look for another way in: a session started that way is not listed under you.`;
  const lines = [
    `- You reach the project's other sessions with a command, written \`ya-v0\` below. It stands for \`${command}\`, which already has your access; write that out each time.${platform === "win32" ? " In PowerShell put `& ` in front of it." : ""} \`ya-v0 --help\` lists what it does. If a call is refused, tell the user why.`,
    "- `ya-v0 roster` lists the sessions under you, from every project, with their state now. `busyness` says how long a turn has run (`inTurnDurationMs`) and what waits unread behind it (`queuedByDelivery`, `oldestQueuedAt`). In state `waiting-input` a session has stopped for an approval or an answer: `ya-v0 requests ID` shows what it asks.",
    `- \`ya-v0 sessions --project ${projectId}\` lists the project's sessions, under you or not. \`ya-v0 scope ID\` brings a session's conversation file up to date and says where it is: call it when a file is not there yet or \`complete\` was false, and every time before you read a session again, because the file on disk can be hours behind. Where there is no file, use \`ya-v0 read ID\`.`,
  ];
  // Outside Bypass permissions agy hides home directories, where YA's runtime
  // often is, from commands; the socket and curl stay usable.
  if (provider === "antigravity" && platform !== "win32")
    lines.push(
      '- If your sandbox answers that `ya-v0` is not found (exit code 127), either run it with `BypassSandbox`, or stay inside and make the same requests with `curl -sS --unix-socket "$AGENT_YA_V0_SOCKET" -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" "$AGENT_YA_V0_URL/v0/help"`, whose answer lists them.',
    );
  if (reach === "read-only")
    lines.push(
      `- You cannot start sessions or send them anything. When that is needed, tell the user to turn on Agent session commands in ${SETTINGS} if it is off, ${RELAUNCH}.`,
    );
  else
    lines.push(
      `- To start a session, or a new thread the user asks for: \`ya-v0 new --project ${projectId} --detach\` with the first prompt on standard input. If the work belongs in another repo, use its \`--project\` ID from \`ya-v0 projects\`. What you leave out comes from the user's saved defaults, so set only what the user or the task calls for: \`--model\` takes a short name such as \`opus\` or \`sol\`, which also picks the harness, \`--thinking\` takes an effort such as \`on:high\`, and \`--permission-mode\` as in the help. "Have opus high look at X" is \`--model opus --thinking on:high\`. The \`launch\` it prints shows what was used; tell the user that in a few words.`,
      '- When you give a session files to read, at its start or later, never name only a task file or a packet such as `_PROGRAM/x.md`. It would take your list as complete and skip the project\'s own instructions. Either name the governing `PROGRAM.md` files as well, from the repo root down to the target directory, or write "Follow your repo boot (`AGENTS.md` and the governing `PROGRAM.md` chain) first, then also read ...". Do the same when you resume a session, tell it to resume from a file, or steer it after a compaction, if it enters a program area or has not cited its governing `PROGRAM.md`.',
      "- `ya-v0 adopt ID` puts an existing session under you, and `ya-v0 release ID` takes it out; the user sees either at once. Do it when the user asks. When a session clearly belongs to work you lead, offer to, and wait for the answer.",
      '- `ya-v0 title ID "New title"` renames a session, and `ya-v0 title ID --clear` brings back its own title. `ya-v0 roster` and `ya-v0 sessions` say in `hasCustomTitle` whether a title was chosen. To name a session you start, add `--title "..."` to `ya-v0 new`; leave that out for Antigravity, which titles its sessions itself.',
      "- `ya-v0 send ID --detach`, with the text on standard input, sends a follow-up. One that is not running is started for it. By default it steers a working session before its next action (`--delivery steer`), without stopping a running command: Claude moves it to the background and can wait for it again after reading you. Use `--delivery deferred` only for work that should wait until the current turn ends (which can take 40 minutes), or `--steer-after SECONDS` to queue for turn end and steer if the turn still runs then.",
      "- Before you send a follow-up or judge a session's progress, check its state, turn age and queued inputs in `ya-v0 roster`. A session in a long turn has not read what is queued. `accepted` with `delivery=unknown` means only that, so never say or assume a session has a message until its receipt (`ya-v0 receipt ID`) or its conversation shows it.",
      "- To change the course of a working session, plain `ya-v0 send` steers at once (or pass `--steer-after 60` to let a short turn finish first). Pass `--delivery deferred` only for work that should follow the current turn. Do not stack amendments: `ya-v0 inputs ID` lists what is still queued, so `ya-v0 cancel-input ID INPUT` what is superseded and send one message that says it all.",
      "- When you steer because of what you saw in the repo or worktree during a turn, say what you saw, when, and how long the turn had run, and that you know the work is still in progress. What is missing or failing then may simply not be done yet, so do not call it a failure of finished work.",
      ...(messagePrefix
        ? [
            `- Start the text of every follow-up with \`${messagePrefix} \` (after any /new-task header), because the session cannot otherwise tell your words from the user's. If it asks back, answer from what the user told you, or ask the user.`,
          ]
        : []),
      "- `ya-v0 respond ID REQUEST --allow` or `--deny` answers an approval. Do it only where what the user told you already settles it, and say that you did.",
      '- In the news below, `[ask=MESSAGE:INDEX]` or `[request=REQUEST]` after a question says where it stands. `ya-v0 read ID --around MESSAGE` prints what the session said before it asked. When what the user told you, or your view of all the sessions, already settles a question, answer it yourself rather than trouble the user, and say that you did. For an `ask=`, send the session a follow-up that starts with `> ` and the exact question, then an empty line, then your answer, which is where your usual opening words go; Yep Anywhere then marks that question answered. For a `request=`, run `ya-v0 respond ID REQUEST --answer "..."`, with one `--answer` for each question in it. `ya-v0 requests ID` shows them.',
    );
  lines.push(
    `- With the user's next message Yep Anywhere tells you what happened under you: turns that ended, and approvals or questions that wait. ${unaskedNews(askAfterMinutes, doneAfterMinutes, newsAfterMinutes)} When you need to know sooner, run \`ya-v0 follow ID\` as a background command: it ends when that session's turn does, or when it needs the user.`,
  );
  return lines.join("\n");
}
