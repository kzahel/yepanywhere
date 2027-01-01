import { get } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ACCESS_COMMAND_VARIABLE,
  type WaitReply,
  type WaitRequest,
  waitSocketPath,
} from "./wait-protocol.js";

const USAGE = `Usage: yepanywhere access wait <id> [--timeout <seconds>] [--session-only]

Waits until a timed access is open, asking for its code in the YA session page.
Exits 0 once it is open, 1 when it is still closed, 2 on incorrect usage.

  --timeout <seconds>  Give up after this long (default 100)
  --session-only       Ask nobody, and exit 1, outside a YA session

In ~/.ssh/config, this makes ssh itself wait for the window:

  Match originalhost myhost exec "yepanywhere access wait myaccess --session-only"
`;

const DEFAULT_TIMEOUT_SECONDS = 100;
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;

export interface WaitArguments {
  access: string;
  timeoutSeconds: number;
  sessionOnly: boolean;
}

export function parseWaitArguments(args: string[]): WaitArguments | null {
  const [command, access, ...rest] = args;
  if (command !== "wait" || !access || access.startsWith("-")) return null;
  const parsed: WaitArguments = {
    access,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    sessionOnly: false,
  };
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === "--session-only") parsed.sessionOnly = true;
    else if (rest[index] === "--timeout") {
      const value = Number(rest[++index]);
      if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_SECONDS)
        return null;
      parsed.timeoutSeconds = value;
    } else return null;
  }
  return parsed;
}

function dataDirectory(): string {
  const { YEP_DATA_DIR, YEP_PROFILE } = process.env;
  if (YEP_DATA_DIR) return YEP_DATA_DIR;
  return join(
    homedir(),
    YEP_PROFILE ? `.yep-anywhere-${YEP_PROFILE}` : ".yep-anywhere",
  );
}

/** The owning session, as its launch environment or agent service names it. */
async function owningSession(): Promise<string | undefined> {
  if (process.env.AGENTCTL_SESSION_ID) return process.env.AGENTCTL_SESSION_ID;
  const { AGENT_YA_API_URL: base, AGENT_YA_API_TOKEN: token } = process.env;
  if (!base?.startsWith("http://127.0.0.1:") || !token) return undefined;
  return new Promise((resolve) => {
    const request = get(
      new URL("/v1/self", base),
      { headers: { Authorization: `Bearer ${token}` }, timeout: 1000 },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 64 * 1024) request.destroy();
        });
        response.on("error", () => resolve(undefined));
        response.on("end", () => {
          try {
            const { sessionId } = JSON.parse(body) as { sessionId?: unknown };
            resolve(typeof sessionId === "string" ? sessionId : undefined);
          } catch {
            resolve(undefined);
          }
        });
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(undefined));
  });
}

type Ending = WaitReply["state"] | "timeout" | "unreachable";

export function waitForAccess(
  socketPath: string,
  request: WaitRequest,
  timeoutMs: number,
  onWaiting: () => void,
): Promise<Ending> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    let received = "";
    const finish = (ending: Ending) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ending);
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.once("error", () => finish("unreachable"));
    socket.once("close", () => finish("unreachable"));
    socket.on("data", (chunk: string) => {
      received += chunk;
      let end = received.indexOf("\n");
      while (end >= 0) {
        const reply = JSON.parse(received.slice(0, end)) as WaitReply;
        received = received.slice(end + 1);
        if (reply.state !== "waiting") return finish(reply.state);
        onWaiting();
        end = received.indexOf("\n");
      }
    });
  });
}

/** `yepanywhere access …`. Everything goes to stderr: ssh may own stdout. */
export async function runAccessCommand(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const parsed = parseWaitArguments(args);
  if (!parsed) {
    process.stderr.write(USAGE);
    return 2;
  }
  const { access, timeoutSeconds, sessionOnly } = parsed;
  if (process.env[ACCESS_COMMAND_VARIABLE]) return 1;
  if (sessionOnly && process.env.AGENT_LAUNCHER !== "yepanywhere") return 1;
  const say = (text: string) => process.stderr.write(`[yepanywhere] ${text}\n`);
  const ending = await waitForAccess(
    waitSocketPath(dataDirectory()),
    { version: 1, access, sessionId: await owningSession() },
    timeoutSeconds * 1000,
    () =>
      say(
        `Access "${access}" is closed. The user has been asked for its code in the YA session page; waiting up to ${timeoutSeconds} s. Do not ask for the code in chat.`,
      ),
  );
  switch (ending) {
    case "open":
      return 0;
    case "declined":
      say(`The user declined to open "${access}".`);
      return 1;
    case "timeout":
      say(
        `Access "${access}" is still closed. The question stays on the user's screen; run the command again to keep waiting.`,
      );
      return 1;
    case "unreachable":
      say("The YA server is not reachable; continuing without waiting.");
      return 1;
    default:
      say(`"${access}" is not an enabled timed access on this server.`);
      return 1;
  }
}
