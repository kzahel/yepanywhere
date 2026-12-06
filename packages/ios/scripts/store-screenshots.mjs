import { spawn } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  copyFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// App Store Connect accepts one size per display class; these are the
// classes it requires for a universal app (6.9-inch iPhone, 13-inch iPad).
const devices = [
  {
    directory: "iphone-6.9",
    names: ["iPhone 17 Pro Max", "iPhone 16 Pro Max"],
    size: [1320, 2868],
  },
  {
    directory: "ipad-13",
    names: ["iPad Pro 13-inch (M5)", "iPad Pro 13-inch (M4)"],
    size: [2064, 2752],
  },
];

/** The fictional marketing workspace with a throwaway direct login. */
async function startStoreFixture(repo) {
  const child = spawn(
    "pnpm",
    [
      "--filter",
      "@yep-anywhere/client",
      "exec",
      "tsx",
      "--conditions",
      "source",
      "scripts/native-store-fixture.ts",
    ],
    { cwd: repo, stdio: ["pipe", "pipe", "inherit"] },
  );
  const exited = new Promise((done) => child.once("close", done));
  const login = await new Promise((done, fail) => {
    let output = "";
    const timer = setTimeout(
      () => fail(new Error("Store fixture did not start within 120 s")),
      120_000,
    );
    child.stdout.on("data", (bytes) => {
      output += bytes;
      const line = /^YA_STORE_FIXTURE_READY (.*)$/m.exec(output);
      if (line) {
        clearTimeout(timer);
        done(JSON.parse(line[1]));
      }
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      fail(new Error(`Store fixture exited ${code}`));
    });
  });
  return {
    login,
    async stop() {
      child.stdin.end();
      await Promise.race([
        exited,
        new Promise((done) => setTimeout(done, 15_000)),
      ]);
      if (child.exitCode === null) child.kill("SIGTERM");
      await exited;
    },
  };
}

export async function captureStoreScreenshots({
  run,
  ios,
  repo,
  derived,
  buildJobs,
  simulatorArch,
  generateProject,
}) {
  const out = join(repo, "docs/distribution/mobile/ios-screenshots");
  const fixturePath = join(ios, "build/fixture.json");
  const fixture = await startStoreFixture(repo);
  const created = [];
  try {
    await writeFile(fixturePath, JSON.stringify({ store: fixture.login }));
    await generateProject();
    await run("xcodebuild", [
      "-project",
      "YepAnywhere.xcodeproj",
      "-scheme",
      "YepAnywhere",
      "-configuration",
      "Debug",
      "-sdk",
      "iphonesimulator",
      "-destination",
      "generic/platform=iOS Simulator",
      `ARCHS=${simulatorArch}`,
      "-derivedDataPath",
      derived,
      "-onlyUsePackageVersionsFromResolvedFile",
      "-jobs",
      buildJobs,
      "CODE_SIGNING_ALLOWED=YES",
      "CODE_SIGN_IDENTITY=-",
      "build-for-testing",
    ]);
    const runtime = JSON.parse(
      await run("xcrun", ["simctl", "list", "runtimes", "--json"], ios, true),
    )
      .runtimes.filter((x) => x.isAvailable && x.identifier.includes("iOS"))
      .sort((a, b) =>
        b.version.localeCompare(a.version, undefined, { numeric: true }),
      )[0];
    if (!runtime) throw new Error("No installed iOS simulator runtime");
    const supported = new Map(
      runtime.supportedDeviceTypes.map((x) => [x.name, x.identifier]),
    );
    for (const device of devices) {
      const name = device.names.find((x) => supported.has(x));
      if (!name)
        throw new Error(`iOS ${runtime.version} lacks ${device.names[0]}`);
      const simulator = await run(
        "xcrun",
        [
          "simctl",
          "create",
          `YA store ${device.directory}`,
          supported.get(name),
          runtime.identifier,
        ],
        ios,
        true,
      );
      created.push(simulator);
      console.log(`Store screenshots: ${name}, iOS ${runtime.version}`);
      await run("xcrun", ["simctl", "boot", simulator]);
      await run("xcrun", ["simctl", "bootstatus", simulator, "-b"]);
      await run("xcrun", ["simctl", "ui", simulator, "appearance", "light"]);
      await run("xcrun", [
        "simctl",
        "status_bar",
        simulator,
        "override",
        "--time",
        "9:41",
        "--dataNetwork",
        "wifi",
        "--wifiMode",
        "active",
        "--wifiBars",
        "3",
        "--cellularMode",
        "active",
        "--cellularBars",
        "4",
        "--batteryState",
        "charged",
        "--batteryLevel",
        "100",
      ]);
      const scratch = await mkdtemp(join(tmpdir(), "ya-store-shots-"));
      try {
        const result = join(scratch, "store.xcresult");
        await run("xcodebuild", [
          "-project",
          "YepAnywhere.xcodeproj",
          "-scheme",
          "YepAnywhere",
          "-configuration",
          "Debug",
          "-destination",
          `platform=iOS Simulator,id=${simulator}`,
          "-derivedDataPath",
          derived,
          "-resultBundlePath",
          result,
          "-onlyUsePackageVersionsFromResolvedFile",
          "CODE_SIGNING_ALLOWED=YES",
          "CODE_SIGN_IDENTITY=-",
          `ARCHS=${simulatorArch}`,
          "test-without-building",
          "-only-testing:YepAnywhereUITests/StoreScreenshotTests",
        ]);
        const exported = join(scratch, "attachments");
        await run("xcrun", [
          "xcresulttool",
          "export",
          "attachments",
          "--path",
          result,
          "--output-path",
          exported,
        ]);
        const manifest = JSON.parse(
          await readFile(join(exported, "manifest.json"), "utf8"),
        );
        const shots = manifest
          .flatMap((test) => test.attachments)
          .map((x) => ({
            file: join(exported, x.exportedFileName),
            name: /^store-(\d\d-[a-z-]+)_/.exec(
              x.suggestedHumanReadableName,
            )?.[1],
          }))
          .filter((x) => x.name);
        if (shots.length < 3) throw new Error("Expected store screenshots");
        const target = join(out, device.directory);
        await rm(target, { recursive: true, force: true });
        await mkdir(target, { recursive: true });
        for (const shot of shots) {
          const info = await run(
            "sips",
            ["-g", "pixelWidth", "-g", "pixelHeight", shot.file],
            ios,
            true,
          );
          const width = Number(/pixelWidth: (\d+)/.exec(info)?.[1]);
          const height = Number(/pixelHeight: (\d+)/.exec(info)?.[1]);
          if (width !== device.size[0] || height !== device.size[1])
            throw new Error(
              `${shot.name} is ${width}x${height}, not ${device.size.join("x")}`,
            );
          await copyFile(shot.file, join(target, `${shot.name}.png`));
        }
        console.log(`Wrote ${shots.length} screenshots to ${target}`);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  } finally {
    for (const simulator of created) {
      await run("xcrun", ["simctl", "shutdown", simulator]).catch(() => {});
      await run("xcrun", ["simctl", "delete", simulator]).catch(() => {});
    }
    // Ordinary test runs replace this; never leave the store login behind.
    await writeFile(fixturePath, "{}");
    await fixture.stop();
  }
  return (await readdir(out)).length;
}
