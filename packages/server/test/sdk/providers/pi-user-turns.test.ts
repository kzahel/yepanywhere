import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  PI_EFFORT_RETRY_COMMAND,
  yepAnywherePiExtensionPath,
} from "../../../src/sdk/providers/pi-effort-retry.js";
import type { PiRpcClient } from "../../../src/sdk/providers/pi-rpc-client.js";
import {
  namePiUserTurn,
  PI_USER_TURN_COMMAND,
  piExtensionLoaded,
  piNamesUserTurns,
  withdrawPiUserTurn,
} from "../../../src/sdk/providers/pi-user-turns.js";

type Handler = (event: object, ctx: object) => unknown;

/**
 * YA's real extension in a stand-in for pi: `input` is pi's hook, and `message`
 * is the later moment pi turns a queued input into a message. A test puts other
 * extensions' slower hooks between the two by choosing the order of messages.
 */
async function pi() {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, (args: string) => Promise<void>>();
  const extension = (await import(
    pathToFileURL(yepAnywherePiExtensionPath()).href
  )) as { default: (api: object) => void };
  extension.default({
    registerCommand: (
      name: string,
      { handler }: { handler: (args: string) => Promise<void> },
    ) => commands.set(name, handler),
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    appendEntry: vi.fn(),
  });
  const client = {
    async request({ message }: { type: string; message?: unknown }) {
      const [command = "", ...args] = String(message).slice(1).split(" ");
      await commands.get(command)!(args.join(" "));
      return { type: "response", command: "prompt", success: true } as const;
    },
  };
  let pendingMessages = false;
  const input = (
    source: "rpc" | "extension",
    text: string,
    streamingBehavior?: "steer" | "followUp",
    images?: object[],
  ) =>
    handlers.get("input")!(
      { type: "input", source, text, streamingBehavior, images },
      { hasPendingMessages: () => pendingMessages },
    );
  return {
    client,
    input,
    holdMessages: (held: boolean) => {
      pendingMessages = held;
    },
    /** YA names an input and pi reads it, as the two RPC lines arrive. */
    ya(id: string, text: string, steer = false, images?: object[]) {
      void namePiUserTurn(client, [id], text, steer);
      input("rpc", text, steer ? "steer" : undefined, images);
    },
    /** The ID saved with the next user message pi creates. */
    message(text: string): string | undefined {
      const message = { role: "user", content: [{ type: "text", text }] };
      handlers.get("message_start")!({ message }, {});
      return (message as { yaMessageId?: string }).yaMessageId;
    },
  };
}

describe("YA's names for pi user turns", () => {
  it("follows pi's order when only YA sends inputs, whatever their text becomes", async () => {
    const p = await pi();
    p.ya("p1", "/review the parser");
    p.ya("s1", "/skill:check", true);
    p.ya("s2", "same", true);
    p.ya("s3", "same", true);
    expect(p.message("Review: the parser")).toBe("p1");
    expect(p.message("<skill>")).toBe("s1");
    expect(p.message("same")).toBe("s2");
    expect(p.message("same")).toBe("s3");
  });

  it("never gives a steer's ID to an extension message that overtakes it", async () => {
    const p = await pi();
    p.ya("p1", "start");
    p.message("start");
    // s1 waits in another extension's hook while that extension steers too.
    p.ya("s1", "from the user", true);
    p.input("extension", "from an extension", "steer");
    p.ya("s2", "next", true);
    expect(p.message("from an extension")).toBeUndefined();
    expect(p.message("from the user")).toBe("s1");
    expect(p.message("next")).toBe("s2");
  });

  it("never gives a prompt's ID to an extension message that starts the turn", async () => {
    const p = await pi();
    p.ya("p1", "from the user");
    p.input("extension", "from an extension");
    expect(p.message("from an extension")).toBeUndefined();
    expect(p.message("from the user")).toBe("p1");
  });

  it("matches a prompt whose image pi added a note about", async () => {
    const p = await pi();
    p.ya("s1", "look", true, [{ type: "image" }]);
    p.input("extension", "from an extension", "steer");
    expect(p.message("look\n\n[Image: original 9x9]")).toBe("s1");
  });

  it("leaves messages unmarked when it cannot tell them apart, then recovers", async () => {
    const p = await pi();
    p.ya("p1", "start");
    p.message("start");
    p.ya("s1", "continue", true);
    p.input("extension", "continue", "steer");
    expect(p.message("continue")).toBeUndefined();
    expect(p.message("continue")).toBeUndefined();
    // Neither leftover may reach a later turn, even one with changed text.
    p.ya("s2", "/skill:check", true);
    expect(p.message("<skill>")).toBeUndefined();
    p.ya("p2", "continue on");
    expect(p.message("continue on")).toBe("p2");
    p.ya("p3", "/review again");
    expect(p.message("Review: again")).toBe("p3");
  });

  it("keeps a late extension message from taking the next prompt's ID", async () => {
    const p = await pi();
    p.input("extension", "slow", "steer");
    p.ya("p1", "next prompt");
    expect(p.message("slow")).toBeUndefined();
    expect(p.message("next prompt")).toBe("p1");
  });

  it("does not trust inputs pi still held across a prompt by order", async () => {
    const p = await pi();
    p.ya("s1", "held", true);
    p.holdMessages(true);
    p.ya("p1", "next prompt");
    expect(p.message("next prompt")).toBe("p1");
    expect(p.message("held")).toBe("s1");
  });

  it("does not let a name whose input never came fit another input", async () => {
    const p = await pi();
    void namePiUserTurn(p.client, ["lost"], "lost text", true);
    p.input("extension", "from an extension", "steer");
    expect(p.message("from an extension")).toBeUndefined();
    p.input("rpc", "unnamed");
    expect(p.message("unnamed")).toBeUndefined();
    p.ya("p1", "/review it");
    expect(p.message("Review: it")).toBe("p1");
  });

  it("drops a withdrawn input, and leaves one that may arrive unmarked", async () => {
    const p = await pi();
    p.ya("p1", "start");
    p.message("start");
    p.ya("s1", "refused", true);
    withdrawPiUserTurn(p.client, "s1");
    p.ya("s2", "/skill:check", true);
    expect(p.message("<skill>")).toBe("s2");
    p.ya("s3", "timed out", true);
    withdrawPiUserTurn(p.client, "s3", true);
    p.ya("s4", "kept", true);
    expect(p.message("timed out")).toBeUndefined();
    expect(p.message("kept")).toBe("s4");
  });
});

describe("asking pi for YA's commands", () => {
  const listing = (...names: string[]) => ({
    type: "response" as const,
    command: "get_commands",
    success: true,
    data: { commands: names.map((name) => ({ name, source: "extension" })) },
  });

  it("asks for each command by its own name, once", async () => {
    const request = vi
      .fn<PiRpcClient["request"]>()
      .mockResolvedValue(listing(PI_EFFORT_RETRY_COMMAND));
    const client = { request };
    await expect(piExtensionLoaded(client)).resolves.toBe(true);
    await expect(piNamesUserTurns(client)).resolves.toBe(false);
    expect(request).toHaveBeenCalledOnce();
    const both = {
      request: async () =>
        listing(PI_EFFORT_RETRY_COMMAND, PI_USER_TURN_COMMAND),
    };
    await expect(piNamesUserTurns(both)).resolves.toBe(true);
  });

  it("does not take a prompt template of the same name for the command", async () => {
    const reply = listing(PI_USER_TURN_COMMAND);
    reply.data.commands[0]!.source = "prompt";
    await expect(
      piNamesUserTurns({ request: async () => reply }),
    ).resolves.toBe(false);
  });

  it("asks again after pi fails to answer", async () => {
    const request = vi
      .fn<PiRpcClient["request"]>()
      .mockResolvedValueOnce({ ...listing(), success: false, error: "busy" })
      .mockRejectedValueOnce(new Error("timed out"))
      .mockResolvedValue(listing(PI_USER_TURN_COMMAND));
    const client = { request };
    await expect(piNamesUserTurns(client)).resolves.toBe(false);
    await expect(piNamesUserTurns(client)).resolves.toBe(false);
    await expect(piNamesUserTurns(client)).resolves.toBe(true);
  });

  it("reports whether pi took a name", async () => {
    const reply = { type: "response", command: "prompt" } as const;
    const name = (request: PiRpcClient["request"]) =>
      namePiUserTurn({ request }, ["p1"], "text");
    await expect(name(async () => ({ ...reply, success: true }))).resolves.toBe(
      true,
    );
    await expect(
      name(async () => ({ ...reply, success: false, error: "no" })),
    ).resolves.toBe(false);
    await expect(
      name(async () => {
        throw new Error("timed out");
      }),
    ).resolves.toBe(false);
  });
});
