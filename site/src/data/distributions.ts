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
    status: "available",
    summary:
      "Published on the Chrome Web Store: a packaged client with a side panel for sessions related to GitHub issues, pull requests, and Jira tickets.",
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
    id: "android-app",
    name: "Android app",
    platform: "Android · Google Play",
    status: "available",
    summary:
      "Available on Google Play in supported regions (177 countries and regions, excluding France): bundles the full client with native sign-in, saved hosts, and optional push notifications.",
    docsPath: "/docs/remote-access",
    downloadUrl:
      "https://play.google.com/store/apps/details?id=com.yepanywhere.mobile",
    actionLabel: "Get on Google Play",
    sourceRefs: [
      "packages/android/package.json",
      "topics/android-fcm-push.md",
      "docs/distribution/mobile/README.md",
    ],
  },
  {
    id: "ios-app",
    name: "iOS app",
    platform: "iOS · App Store",
    status: "available",
    summary:
      "Available on the App Store in supported regions (173 countries and regions, excluding France and China mainland; iOS 17+): bundles the full client with native sign-in, Keychain-protected saved hosts, and optional push notifications.",
    docsPath: "/docs/remote-access",
    downloadUrl: "https://apps.apple.com/us/app/yep-anywhere/id6818832768",
    actionLabel: "Get on the App Store",
    sourceRefs: [
      "packages/ios/README.md",
      "docs/distribution/mobile/README.md",
    ],
  },
] as const satisfies readonly PublicDistribution[];

export type DistributionId = (typeof distributions)[number]["id"];
