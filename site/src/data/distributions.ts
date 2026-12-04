export type DistributionStatus = "available" | "beta" | "development";

export interface PublicDistribution {
  id: string;
  name: string;
  platform: string;
  status: DistributionStatus;
  summary: string;
  docsPath: `/docs/${string}`;
  downloadUrl?: string;
  actionLabel?: string;
  sourceRefs: string[];
}

export const distributions = [
  {
    id: "desktop-macos",
    name: "Desktop for macOS",
    platform: "Apple Silicon and Intel",
    status: "beta",
    summary:
      "A signed and notarized desktop app with Yep Anywhere bundled inside.",
    docsPath: "/docs/desktop-apps",
    downloadUrl: "/download",
    actionLabel: "Choose installer",
    sourceRefs: [
      "packages/desktop/README.md",
      ".github/workflows/desktop-ci.yml",
    ],
  },
  {
    id: "desktop-windows",
    name: "Desktop for Windows",
    platform: "Windows x64",
    status: "beta",
    summary:
      "A signed installer with the server, client, and private runtime bundled.",
    docsPath: "/docs/desktop-apps",
    downloadUrl: "/download",
    actionLabel: "Choose installer",
    sourceRefs: [
      "packages/desktop/README.md",
      ".github/workflows/desktop-ci.yml",
    ],
  },
  {
    id: "npm",
    name: "npm server install",
    platform: "macOS, Windows, and Linux",
    status: "available",
    summary:
      "The established command-line installation with full configuration access.",
    docsPath: "/docs/install-npm",
    downloadUrl: "https://www.npmjs.com/package/yepanywhere",
    actionLabel: "Install from npm",
    sourceRefs: ["README.md", "package.json"],
  },
  {
    id: "mobile-web",
    name: "Mobile browser",
    platform: "Phones and tablets",
    status: "available",
    summary:
      "Use the responsive web client from a browser; no native phone app is required.",
    docsPath: "/docs/remote-access",
    actionLabel: "Connect from a phone",
    sourceRefs: ["README.md", "packages/client/src/remote-main.tsx"],
  },
  {
    id: "chrome-extension",
    name: "Chrome extension",
    platform: "Chrome · connects to your server through the relay",
    status: "beta",
    summary:
      "An experimental packaged client with a side panel for sessions related to GitHub issues, pull requests, and Jira tickets.",
    docsPath: "/docs/chrome-extension",
    downloadUrl:
      "https://chromewebstore.google.com/detail/yep-anywhere/dgeameddpnggdeenoekpiaacfghdodch",
    actionLabel: "Add to Chrome",
    sourceRefs: [
      "docs/distribution/chrome-extension/README.md",
      "topics/trusted-client-packaging.md",
    ],
  },
  {
    id: "native-mobile",
    name: "Android and iOS apps",
    platform: "Android and iOS",
    status: "beta",
    summary:
      "Android is in Google Play testing. iOS is in internal TestFlight.",
    docsPath: "/docs/remote-access",
    sourceRefs: ["packages/android/package.json", "topics/android-fcm-push.md"],
  },
] as const satisfies readonly PublicDistribution[];

export type DistributionId = (typeof distributions)[number]["id"];
