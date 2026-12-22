/**
 * Durable identity for the user turns YA sends to pi.
 *
 * pi's `prompt` and `steer` RPCs carry no client id, and pi never reports the
 * node id it saves a prompt under. So YA names each input just before sending
 * it, through a command of YA's pi extension (`pi-yep-anywhere-extension.mjs`),
 * and the extension saves the name with the message pi makes of that input.
 * topics/pi-provider.md § User-turn identity owns the contract.
 */

import { createHash } from "node:crypto";
import { getLogger } from "../../logging/logger.js";
import { PI_EFFORT_RETRY_COMMAND } from "./pi-effort-retry.js";
import type { PiRpcClient } from "./pi-rpc-client.js";

/** The extension command YA sends; also named in the extension itself. */
export const PI_USER_TURN_COMMAND = "yep-anywhere-user-turn";

const extensionCommands = new WeakMap<object, Promise<ReadonlySet<string>>>();

/**
 * The extension commands pi has. Without them pi would send the text of YA's
 * commands to the model. Asked once per pi process, or again after a failure.
 */
function piExtensionCommands(
  client: Pick<PiRpcClient, "request">,
): Promise<ReadonlySet<string>> {
  let commands = extensionCommands.get(client);
  if (!commands) {
    commands = client
      .request({ type: "get_commands" })
      .then((response) => {
        if (!response.success)
          throw new Error(response.error ?? "get_commands failed");
        const { commands: listed = [] } = (response.data ?? {}) as {
          commands?: { name?: unknown; source?: unknown }[];
        };
        return new Set(
          listed.flatMap(({ name, source }) =>
            source === "extension" && typeof name === "string" ? [name] : [],
          ),
        );
      })
      .catch((error: unknown) => {
        extensionCommands.delete(client);
        getLogger().warn({ err: error }, "pi: could not list its commands");
        return new Set<string>();
      });
    extensionCommands.set(client, commands);
  }
  return commands;
}

/** Whether pi loaded YA's extension: its permission gate and effort retry. */
export async function piExtensionLoaded(
  client: Pick<PiRpcClient, "request">,
): Promise<boolean> {
  return (await piExtensionCommands(client)).has(PI_EFFORT_RETRY_COMMAND);
}

/** Whether pi can save YA's UUIDs with the turns YA names. */
export async function piNamesUserTurns(
  client: Pick<PiRpcClient, "request">,
): Promise<boolean> {
  return (await piExtensionCommands(client)).has(PI_USER_TURN_COMMAND);
}

async function send(
  client: Pick<PiRpcClient, "request">,
  argument: object,
): Promise<boolean> {
  try {
    const response = await client.request({
      type: "prompt",
      message: `/${PI_USER_TURN_COMMAND} ${JSON.stringify(argument)}`,
    });
    if (response.success) return true;
    throw new Error(response.error ?? "pi refused the command");
  } catch (error) {
    getLogger().warn({ err: error }, "pi: could not name a user turn");
    return false;
  }
}

/**
 * Name the input YA writes next, which must follow without an await: pi runs
 * the command as it reads the line, so the pair cannot be split by an abort.
 * `ids` are the YA UUIDs that input stands for, its own last, and `text` is
 * exactly what it sends, so a name whose input is lost fits no other. Call only
 * once {@link piNamesUserTurns} answered true. Resolves to whether pi took the
 * name; the input is saved under pi's own ID when it did not.
 */
export async function namePiUserTurn(
  client: Pick<PiRpcClient, "request">,
  ids: readonly string[],
  text: string,
  steer = false,
): Promise<boolean> {
  if (ids.length === 0) return false;
  const sha256 = createHash("sha256").update(text).digest("hex");
  return send(client, { ids, steer, sha256 });
}

/**
 * Take back the name of an input that pi refused or another extension consumed.
 * With `mayArrive`, pi never answered: if the input still becomes a message,
 * that message has pi's ID.
 */
export function withdrawPiUserTurn(
  client: Pick<PiRpcClient, "request">,
  id: string | undefined,
  mayArrive = false,
): void {
  if (id)
    void send(client, { withdraw: id, ...(mayArrive ? { mayArrive } : {}) });
}
