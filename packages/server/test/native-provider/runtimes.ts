import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { antigravityHoldsWakeTurn } from "../../src/sdk/providers/antigravity-version.js";
import { resolveClaudeSdkNativeExecutable } from "../../src/sdk/providers/claude-executable.js";

export const nativeProviders = [
  "claude",
  "codex",
  "antigravity",
  "pi",
  "opencode",
  "grok",
  "claude-gateway",
  "claude-ollama",
  "codex-oss",
] as const;
export type NativeProvider = (typeof nativeProviders)[number];
export const baselineProviders: NativeProvider[] = ["claude", "codex"];
const repoPackage = JSON.parse(
  readFileSync(new URL("../../../../package.json", import.meta.url), "utf8"),
);
const claudeVersion: string =
  repoPackage.yepAnywhere.claudeCode.compatibleThroughVersion;
const codexVersion: string = repoPackage.yepAnywhere.codexCli.expectedVersion;
const pinnedVersions: Record<NativeProvider, string> = {
  claude: claudeVersion,
  "claude-gateway": claudeVersion,
  "claude-ollama": claudeVersion,
  codex: codexVersion,
  "codex-oss": codexVersion,
  antigravity: "1.5.30",
  pi: "1.10.0",
  opencode: "1.19.6",
  grok: "1.0.106",
};

export function expectedNativeVersion(provider: NativeProvider): string {
  const candidateVersion = process.env.YEP_NATIVE_TEST_ANTIGRAVITY_VERSION;
  if (provider !== "antigravity" || candidateVersion === undefined)
    return pinnedVersions[provider];
  if (!process.env.YEP_NATIVE_TEST_ANTIGRAVITY_PATH || !candidateVersion.trim())
    throw Error(
      "An Antigravity candidate requires both YEP_NATIVE_TEST_ANTIGRAVITY_PATH and YEP_NATIVE_TEST_ANTIGRAVITY_VERSION",
    );
  return candidateVersion;
}
/** Whether the selected `agy` keeps a prompt's turn open through its wakes. */
export const antigravityHeldWakes = () =>
  antigravityHoldsWakeTurn(expectedNativeVersion("antigravity"));
export const isClaude = (provider: NativeProvider) =>
  provider.startsWith("claude");
export const isCodex = (provider: NativeProvider) =>
  provider.startsWith("codex");
const require = createRequire(import.meta.url);
const testTools = createRequire(
  require.resolve("@yep-anywhere/native-test-executables/package.json"),
);

/** No PATH/global-CLI fallback: optional test artifacts must be installed explicitly. */
export function nativeExecutable(provider: NativeProvider): string {
  let path: string;
  if (isClaude(provider)) {
    const bundled = resolveClaudeSdkNativeExecutable();
    if (!bundled) throw Error("Missing bundled real Claude runtime");
    path = bundled;
  } else if (isCodex(provider)) {
    const fromCodex = createRequire(
      testTools.resolve("@openai/codex/package.json"),
    );
    const arch =
      process.arch === "arm64"
        ? "aarch64"
        : process.arch === "x64"
          ? "x86_64"
          : undefined;
    const suffix = {
      darwin: "apple-darwin",
      linux: "unknown-linux-musl",
      win32: "pc-windows-msvc",
    }[process.platform as "darwin" | "linux" | "win32"];
    if (!arch || !suffix)
      throw Error(
        `Unsupported native Codex test platform ${process.platform}/${process.arch}`,
      );
    path = join(
      dirname(
        fromCodex.resolve(
          `@openai/codex-${process.platform}-${process.arch}/package.json`,
        ),
      ),
      "vendor",
      `${arch}-${suffix}`,
      "bin",
      process.platform === "win32" ? "codex.exe" : "codex",
    );
  } else if (provider === "pi") {
    path = join(
      dirname(
        (testTools.resolve.paths("@earendil-works/pi-coding-agent") ?? [])
          .map((directory) =>
            join(directory, "@earendil-works/pi-coding-agent/package.json"),
          )
          .find((path) => existsSync(path)) ??
          (() => {
            throw Error("Missing pinned Pi test package");
          })(),
      ),
      "dist",
      "bundle",
      "cli.js",
    );
  } else if (provider === "opencode") {
    const fromOpenCode = createRequire(
      testTools.resolve("opencode-ai/package.json"),
    );
    const os = process.platform === "win32" ? "windows" : process.platform;
    path = join(
      dirname(
        fromOpenCode.resolve(`opencode-${os}-${process.arch}/package.json`),
      ),
      "bin",
      process.platform === "win32" ? "opencode.exe" : "opencode",
    );
  } else {
    const name = `YEP_NATIVE_TEST_${provider.toUpperCase()}_PATH`;
    path =
      process.env[name] ??
      join(
        fileURLToPath(
          new URL(
            "../../../../node_modules/.cache/ya-native-provider-tests",
            import.meta.url,
          ),
        ),
        `${process.platform}-${process.arch}`,
        provider,
        pinnedVersions[provider],
        provider === "antigravity" ? "agy" : "grok",
      );
    if (!existsSync(path))
      throw Error(
        `Missing real ${provider} test runtime. Run pnpm test:providers:install or set ${name} to an owned test installation`,
      );
  }
  return path;
}
