import { describe, expect, it } from "vitest";
import {
  filterEnvForChildProcess,
  stripYaControlPlaneCredentials,
} from "../../../src/sdk/providers/env-filter.js";

it.each([filterEnvForChildProcess, stripYaControlPlaneCredentials])(
  "strips a caller's v0, legacy API, and operator grants at either provider environment boundary",
  (filter) => {
    const result = filter({
      AGENT_YA_V0_URL: "http://127.0.0.1:1234",
      AGENT_YA_V0_AUTHORIZATION: "Bearer outer",
      agent_ya_v0_socket: "/outer/socket",
      AGENT_YA_API_URL: "http://127.0.0.1:1234",
      AGENT_YA_API_TOKEN: "outer-legacy-grant",
      AGENT_SERVER_TOKEN: "outer-operator-token",
      KEEP: "yes",
    });
    expect(result).toMatchObject({ KEEP: "yes" });
    expect(
      Object.keys(result).some((key) =>
        key.toUpperCase().startsWith("AGENT_YA_V0_"),
      ),
    ).toBe(false);
    expect(result.AGENT_YA_API_URL).toBeUndefined();
    expect(result.AGENT_YA_API_TOKEN).toBeUndefined();
    expect(result.AGENT_SERVER_TOKEN).toBeUndefined();
  },
);

describe("filterEnvForChildProcess", () => {
  it("removes ambient own-session grants before the owner injects a new grant", () => {
    const env = filterEnvForChildProcess({
      AGENT_YA_API_URL: "http://127.0.0.1:1234",
      AGENT_YA_API_TOKEN: "outer-launch-grant",
      AGENT_LAUNCH_MODEL: "launch-history",
    });
    expect(env.AGENT_YA_API_URL).toBeUndefined();
    expect(env.AGENT_YA_API_TOKEN).toBeUndefined();
    expect(env.AGENT_LAUNCH_MODEL).toBe("launch-history");
  });
  it("never passes an inherited operator API token to a child", () => {
    // A YA server started from an agent shell must not hand its caller's
    // token to every session, sandboxed ones included.
    const env = filterEnvForChildProcess({
      AGENT_SERVER_TOKEN: "caller-token",
      AGENT_SERVER_URL: "http://127.0.0.1:3400",
    });
    expect(env.AGENT_SERVER_TOKEN).toBeUndefined();
  });
  it("sets Claude Code's one-hour prompt cache TTL by default", () => {
    const env = filterEnvForChildProcess({
      HOME: "/home/test",
      PATH: "/usr/bin",
    });

    expect(env.ENABLE_PROMPT_CACHING_1H).toBe("1");
  });

  it("preserves explicit prompt-cache TTL choices", () => {
    const env = filterEnvForChildProcess({
      ENABLE_PROMPT_CACHING_1H: "0",
      FORCE_PROMPT_CACHING_5M: "1",
    });

    expect(env.ENABLE_PROMPT_CACHING_1H).toBe("0");
    expect(env.FORCE_PROMPT_CACHING_5M).toBe("1");
  });

  it("keeps transient Claude throttles retrying by default", () => {
    const env = filterEnvForChildProcess({
      HOME: "/home/test",
      PATH: "/usr/bin",
    });

    expect(env.CLAUDE_CODE_RETRY_WATCHDOG).toBe("1");
  });

  it("preserves an explicit transient retry watchdog choice", () => {
    const env = filterEnvForChildProcess({
      CLAUDE_CODE_RETRY_WATCHDOG: "0",
    });

    expect(env.CLAUDE_CODE_RETRY_WATCHDOG).toBe("0");
  });

  it("keeps other retryable Claude failures alive by default", () => {
    const env = filterEnvForChildProcess({
      HOME: "/home/test",
      PATH: "/usr/bin",
    });

    expect(env.CLAUDE_CODE_MAX_RETRIES).toBe("2147483647");
  });

  it("preserves an explicit Claude retry-attempt limit", () => {
    const env = filterEnvForChildProcess({
      CLAUDE_CODE_MAX_RETRIES: "10",
    });

    expect(env.CLAUDE_CODE_MAX_RETRIES).toBe("10");
  });

  it("sets a 59-minute Bash timeout ceiling by default", () => {
    const env = filterEnvForChildProcess({
      HOME: "/home/test",
      PATH: "/usr/bin",
    });

    expect(env.BASH_MAX_TIMEOUT_MS).toBe("3540000");
  });

  it("preserves an explicit Bash timeout ceiling", () => {
    const env = filterEnvForChildProcess({
      BASH_MAX_TIMEOUT_MS: "600000",
    });

    expect(env.BASH_MAX_TIMEOUT_MS).toBe("600000");
  });

  it("keeps filtering YA-internal launch variables", () => {
    const env = filterEnvForChildProcess({
      HOME: "/home/test",
      YEP_DATA_DIR: "/tmp/ya",
      npm_execpath: "/usr/bin/pnpm",
    });

    expect(env.HOME).toBe("/home/test");
    expect(env.YEP_DATA_DIR).toBeUndefined();
    expect(env.npm_execpath).toBeUndefined();
  });

  it("strips YA control-plane credentials", () => {
    const env = filterEnvForChildProcess({
      AUTH_COOKIE_SECRET: "cookie-secret",
      DESKTOP_AUTH_TOKEN: "desktop-token",
      TOKEN: "provider-token",
      YEP_PROVIDER_RUNTIME_TOKEN: "provider-runtime-token",
    });

    expect(env.AUTH_COOKIE_SECRET).toBeUndefined();
    expect(env.DESKTOP_AUTH_TOKEN).toBeUndefined();
    expect(env.TOKEN).toBe("provider-token");
    expect(env.YEP_PROVIDER_RUNTIME_TOKEN).toBeUndefined();
  });

  it("keeps the two-factor browser diagnostic broker environment", () => {
    const env = filterEnvForChildProcess({
      YEP_BROWSER_DEBUG_AGENT_URL: "http://127.0.0.1/browser-debug/v1",
      YEP_BROWSER_DEBUG_CALLER_TOKEN: "boot-token",
      YEP_DATA_DIR: "/private/data",
    });

    expect(env.YEP_BROWSER_DEBUG_AGENT_URL).toBe(
      "http://127.0.0.1/browser-debug/v1",
    );
    expect(env.YEP_BROWSER_DEBUG_CALLER_TOKEN).toBe("boot-token");
    expect(env.YEP_DATA_DIR).toBeUndefined();
  });

  it("passes the agent's own launch markers through to the child", () => {
    const env = filterEnvForChildProcess({
      AGENT_SERVER_URL: "http://localhost:4010/",
      AGENT_LAUNCHER: "yepanywhere",
      AGENT_LAUNCH_HARNESS: "claude",
      AGENT_LAUNCH_MODEL: "claude-opus-5",
      AGENT_LAUNCH_EFFORT: "xhigh",
    });

    expect(env.AGENT_LAUNCHER).toBe("yepanywhere");
    expect(env.AGENT_SERVER_URL).toBe("http://localhost:4010/");
    expect(env.AGENT_LAUNCH_HARNESS).toBe("claude");
    expect(env.AGENT_LAUNCH_MODEL).toBe("claude-opus-5");
    expect(env.AGENT_LAUNCH_EFFORT).toBe("xhigh");
  });
});
