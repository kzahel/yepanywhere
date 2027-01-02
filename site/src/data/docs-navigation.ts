export interface DocsNavItem {
  path: `/docs/${string}`;
  title: string;
  description: string;
}

export interface DocsNavSection {
  title: string;
  items: DocsNavItem[];
}

export const docsNavigation: DocsNavSection[] = [
  {
    title: "Start here",
    items: [
      {
        path: "/docs/getting-started",
        title: "Getting started",
        description:
          "Choose an install, launch Yep Anywhere, and open your first session.",
      },
      {
        path: "/docs/desktop-apps",
        title: "Desktop apps",
        description: "Install the beta macOS or Windows desktop release.",
      },
      {
        path: "/docs/install-npm",
        title: "Install from npm",
        description: "Install the server and web client from the command line.",
      },
      {
        path: "/docs/updating",
        title: "Updating",
        description: "Keep npm, source, and desktop installations current.",
      },
    ],
  },
  {
    title: "Connect",
    items: [
      {
        path: "/docs/remote-access",
        title: "Remote access",
        description:
          "Control any host from anything with a modern web browser.",
      },
      {
        path: "/docs/chrome-extension",
        title: "Chrome extension",
        description:
          "Find sessions beside GitHub issues, pull requests, and Jira tickets.",
      },
      {
        path: "/docs/home-screen",
        title: "iPad and iPhone Home Screen",
        description:
          "Add an app icon with Safari and stay signed in, owner or limited user.",
      },
      {
        path: "/docs/timed-access",
        title: "Hosts that need a one-time code",
        description:
          "Enter codes for time-limited SSH hosts in the session page.",
      },
      {
        path: "/docs/local-access",
        title: "Local access and passwords",
        description:
          "Require a password, add limited users, and recover a lost password.",
      },
      {
        path: "/docs/limited-users",
        title: "Limited users (preview)",
        description:
          "Give trusted people their own login with access to selected projects.",
      },
      {
        path: "/docs/multi-server-and-agent-api",
        title: "Multiple servers and the Agent API",
        description:
          "Pair servers and let agents start and follow sessions across machines.",
      },
      {
        path: "/docs/security-and-privacy",
        title: "Security and privacy",
        description:
          "Understand local data, relay encryption, shares, and analytics.",
      },
    ],
  },
  {
    title: "Use Yep Anywhere",
    items: [
      {
        path: "/docs/providers",
        title: "Providers",
        description: "See stable and experimental agent integrations.",
      },
      {
        path: "/docs/agent-auth-router",
        title: "Agent Auth Router",
        description:
          "Pool provider accounts, see quotas, and pin sessions to an account.",
      },
      {
        path: "/docs/sessions-and-approvals",
        title: "Sessions and approvals",
        description:
          "Start, resume, steer, queue, and supervise agent sessions.",
      },
      {
        path: "/docs/project-boss",
        title: "Project boss",
        description: "Coordinate workers and decide when to put sessions away.",
      },
      {
        path: "/docs/project-queue",
        title: "Project Queue",
        description:
          "Schedule durable follow-up work after an entire project is quiet.",
      },
      {
        path: "/docs/project-templates",
        title: "Project templates",
        description:
          "Make reusable project starters and share a template source.",
      },
      {
        path: "/docs/project-apps",
        title: "Project apps and hosted apps",
        description:
          "Manage app services, reserved addresses and local port forwards.",
      },
      {
        path: "/docs/notifications-and-voice",
        title: "Notifications and voice",
        description: "Stay responsive and talk to agents from a phone.",
      },
      {
        path: "/docs/files-and-source-control",
        title: "Files and source control",
        description: "Open files, review diffs, and use guarded Git actions.",
      },
      {
        path: "/docs/artifacts-and-sharing",
        title: "Artifacts and sharing",
        description:
          "Preview agent-built HTML safely and publish revocable share links.",
      },
      {
        path: "/docs/machine-control",
        title: "Machine Control and device streaming",
        description:
          "Offer desktop control to agents and stream Android or iOS Simulators.",
      },
    ],
  },
  {
    title: "Get help",
    items: [
      {
        path: "/docs/troubleshooting",
        title: "Troubleshooting",
        description:
          "Diagnose startup, provider, connection, and notification problems.",
      },
    ],
  },
];

export const docsItems = docsNavigation.flatMap((section) => section.items);
export const publishedDocPaths = new Set(docsItems.map((item) => item.path));
