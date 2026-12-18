import { afterEach, describe, expect, it } from "vitest";
import { agentApiBootstrapInstructions } from "@yep-anywhere/shared";
import { AGENT_API_BOOTSTRAP_NOTICE } from "@yep-anywhere/shared/agent-api-bootstrap";
import {
  machineControlInstructions,
  MACHINE_CONTROL_INSTRUCTIONS_NOTICE,
} from "@yep-anywhere/shared/machine-control-instructions";
import { normalizeSession } from "../../src/sessions/normalization.js";
import { nativeFixture } from "./fixture.js";
import { providers } from "./selection.js";
import type { StartSessionOptions } from "../../src/sdk/providers/types.js";

let fixture: Awaited<ReturnType<typeof nativeFixture>> | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

/** pi speaks chat completions: instructions in system/developer messages. */
function piMessages(body: Record<string, unknown>, roles: string[]) {
  return (body.messages as Array<{ role?: string }>).filter((message) =>
    roles.includes(message.role ?? ""),
  );
}

describe.each(
  providers.filter(
    (p) => p.startsWith("claude") || p === "codex" || p === "pi",
  ),
)("native API instructions: %s", (provider) => {
  it("refreshes Machine Control on cold resume with API discovery disabled", {
    timeout: 20_000,
  }, async () => {
    const context = (command: string): Partial<StartSessionOptions> => {
      const fragment = machineControlInstructions("0.7.2", `'${command}'`);
      return provider === "codex" || provider === "pi"
        ? { machineControlInstructions: fragment }
        : { globalInstructions: fragment };
    };
    const launch = { agentSelf: false, ...context("/owned/initial-command") };
    const f = await nativeFixture(provider, "gentle", { launch });
    fixture = f;
    const initial = await f.model.next();
    expect(JSON.stringify(initial.body)).toContain("/owned/initial-command");
    initial.finish("INITIAL_MC_DONE");
    await f.idle();
    const nativeId = f.nativeId();
    await f.stop();
    await f.restart({
      agentSelf: false,
      ...context("/owned/current-command"),
      resumeSessionId: nativeId,
      initialMessage: {
        text: "MC_RESUME_REQUEST",
        uuid: "33333333-3333-4333-8333-333333333333",
      },
    });
    const resumed = await f.model.next();
    const text = JSON.stringify(
      provider === "codex"
        ? resumed.body.input
        : provider === "pi"
          ? piMessages(resumed.body, ["system", "developer"])
          : resumed.body.system,
    );
    expect(text).toContain("/owned/current-command");
    expect(text).not.toContain("[Yep Anywhere API]");
    const user =
      provider === "codex"
        ? (resumed.body.input as Array<{ role?: string }>).filter(
            (item) => item.role === "user",
          )
        : provider === "pi"
          ? piMessages(resumed.body, ["user"])
          : resumed.body.messages;
    expect(JSON.stringify(user)).not.toContain("[Installed Machine Control]");
    resumed.finish("RESUMED_MC_DONE");
    await f.idle();
    expect(f.errors).toEqual([]);
    expect(f.model.failures).toEqual([]);
    expect(f.diagnostics).toEqual([]);
  });

  it("keeps user input/title clean through compaction and grants-changing cold resume", {
    timeout: 20_000,
  }, async () => {
    const mc = machineControlInstructions(
      "1.2.3",
      "'/owned/initial machine-control'",
    );
    const resumedMc = machineControlInstructions(
      "1.2.4",
      "'/owned/resumed machine-control'",
    );
    // Operator global instructions and the MC fragment travel apart for
    // codex and pi, in one Claude system prompt otherwise.
    const operatorGlobal = provider.startsWith("claude") || provider === "pi";
    const launch: Partial<StartSessionOptions> = {
      agentSelf: false,
      agentApi: { serverId: "native-api-bootstrap", management: true },
      ...(provider.startsWith("claude")
        ? { globalInstructions: `OPERATOR_INITIAL\n\n${mc}` }
        : provider === "pi"
          ? {
              globalInstructions: "OPERATOR_INITIAL",
              machineControlInstructions: mc,
            }
          : { machineControlInstructions: mc }),
    };
    const f = await nativeFixture(provider, "gentle", {
      launch,
      codexDeveloperInstructions: "OPERATOR_CODEX_INSTRUCTIONS",
      // Pi otherwise keeps this short conversation and has nothing to compact.
      ...(provider === "pi" ? { piKeepRecentTokens: 0 } : {}),
    });
    fixture = f;
    const instructions = agentApiBootstrapInstructions(
      process.platform === "win32",
    );
    const bodyText = (body: Record<string, unknown>) =>
      JSON.stringify(
        provider.startsWith("claude")
          ? body.system
          : provider === "pi"
            ? piMessages(body, ["system", "developer"])
            : body.input,
      );
    const userText = (body: Record<string, unknown>) =>
      JSON.stringify(
        (provider.startsWith("claude")
          ? body.messages
          : provider === "pi"
            ? piMessages(body, ["user"])
            : (body.input as unknown[])) as unknown[],
      );
    const initial = await f.model.next();
    expect(bodyText(initial.body)).toContain("[Yep Anywhere API]");
    expect(bodyText(initial.body)).toContain("/owned/initial machine-control");
    expect(bodyText(initial.body)).toContain(
      operatorGlobal ? "OPERATOR_INITIAL" : "OPERATOR_CODEX_INSTRUCTIONS",
    );
    if (provider !== "codex") {
      expect(userText(initial.body)).not.toContain("[Yep Anywhere API]");
      expect(userText(initial.body)).not.toContain(
        "[Installed Machine Control]",
      );
      expect(userText(initial.body)).not.toContain("OPERATOR_INITIAL");
    } else {
      const userItems = (initial.body.input as Array<{ role?: string }>).filter(
        (item) => item.role === "user",
      );
      expect(JSON.stringify(userItems)).not.toContain("[Yep Anywhere API]");
      expect(JSON.stringify(userItems)).not.toContain(
        "[Installed Machine Control]",
      );
    }
    f.proc.deferMessage({
      text: "/compact",
      tempId: "compact",
      queuedCompact: { command: "compact", argument: "" },
    });
    f.proc.deferMessage({
      text: "AFTER_API_COMPACT",
      tempId: "after-compact",
    });
    initial.finish("INITIAL_DONE " + "Owned context. ".repeat(200));
    const compact = await f.model.next();
    compact.finish(
      provider.startsWith("claude")
        ? "<analysis>Preserve instructions.</analysis><summary>OWNED_SUMMARY</summary>"
        : "OWNED_SUMMARY",
    );
    const afterCompact = await f.model.next();
    expect(bodyText(afterCompact.body)).toContain("[Yep Anywhere API]");
    expect(bodyText(afterCompact.body)).toContain(
      "/owned/initial machine-control",
    );
    afterCompact.finish("COMPACT_DONE");
    await f.idle();
    const nativeId = f.nativeId();
    await f.stop();
    const history = await f.history();
    expect(history?.summary.title).toBe("INITIAL_NATIVE_INPUT");
    const messages = normalizeSession(history!).messages;
    const prose = messages
      .filter((m) => m.type === "user" || m.type === "assistant")
      .map((m) => m.message?.content);
    expect(JSON.stringify(prose)).not.toContain("[Yep Anywhere API]");
    expect(JSON.stringify(prose)).not.toContain("[Installed Machine Control]");
    if (provider === "codex") {
      expect(
        messages.find((m) => m.content === MACHINE_CONTROL_INSTRUCTIONS_NOTICE),
      ).toMatchObject({
        type: "system",
        subtype: "informational",
        details: [mc],
      });
      expect(
        messages.find((m) => m.content === AGENT_API_BOOTSTRAP_NOTICE),
      ).toMatchObject({
        type: "system",
        subtype: "informational",
        details: [instructions],
      });
    }
    await f.restart({
      ...launch,
      resumeSessionId: nativeId,
      agentApi: { serverId: "native-api-bootstrap", management: false },
      ...(provider.startsWith("claude")
        ? { globalInstructions: `OPERATOR_CHANGED\n\n${resumedMc}` }
        : provider === "pi"
          ? {
              globalInstructions: "OPERATOR_CHANGED",
              machineControlInstructions: resumedMc,
            }
          : { machineControlInstructions: resumedMc }),
      initialMessage: {
        text: "RESUMED_API_USER_REQUEST",
        uuid: "22222222-2222-4222-8222-222222222222",
      },
    });
    const resumed = await f.model.next();
    expect(bodyText(resumed.body)).toContain("[Yep Anywhere API]");
    expect(bodyText(resumed.body)).toContain("/owned/resumed machine-control");
    expect(bodyText(resumed.body)).not.toContain(
      "This launch has explicit session-command authority",
    );
    if (operatorGlobal) {
      expect(bodyText(resumed.body)).toContain("OPERATOR_CHANGED");
      expect(bodyText(resumed.body)).not.toContain("OPERATOR_INITIAL");
    }
    resumed.finish("RESUMED_DONE");
    await f.idle();
    await f.stop();
    expect((await f.history())?.summary.title).toBe("INITIAL_NATIVE_INPUT");
    expect(
      JSON.stringify(f.events.filter((m) => m.type === "user")),
    ).not.toContain("[Yep Anywhere API]");
    expect(
      JSON.stringify(f.events.filter((m) => m.type === "user")),
    ).not.toContain("[Installed Machine Control]");
    expect(f.errors).toEqual([]);
    expect(f.model.failures).toEqual([]);
    expect(f.diagnostics).toEqual([]);
  });
});
