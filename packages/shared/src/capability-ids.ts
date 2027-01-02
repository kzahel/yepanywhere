export const CAPABILITY_ID_ENCODING_VERSION = 1;
export const CAPABILITY_ID_ENCODING_INTRODUCED_IN = "0.7.1";

export type CapabilityDirection = "client" | "server";

export interface CapabilityIdAllocation {
  id: number;
  direction: CapabilityDirection;
  name: string;
  introducedIn: string;
}

/**
 * Permanent capability identity ledger.
 *
 * IDs are global across both directions, append-only, and never reused. The
 * first six entries preserve the optional server-bit assignments shipped
 * before the general 0.7.1 ID contract.
 */
export const CAPABILITY_ID_ALLOCATIONS = {
  projectBossDirectAnswers: {
    id: 187,
    direction: "server",
    name: "project-boss-direct-answers",
    introducedIn: "0.16.1",
  },
  projectBossPresets: {
    id: 186,
    direction: "server",
    name: "project-boss-presets",
    introducedIn: "0.16.1",
  },
  steerQueuedMessages: {
    id: 185,
    direction: "server",
    name: "steer-queued-messages",
    introducedIn: "0.16.1",
  },
  sessionRowsById: {
    id: 184,
    direction: "server",
    name: "session-rows-by-id",
    introducedIn: "0.16.1",
  },
  remoteAccessDirectOnly: {
    id: 183,
    direction: "server",
    name: "remote-access-direct-only",
    introducedIn: "0.15.2",
  },
  timedAccess: {
    id: 188,
    direction: "server",
    name: "timed-access",
    introducedIn: "0.16.1",
  },
  agentApiCommandGuide: {
    id: 182,
    direction: "server",
    name: "agent-api-command-guide",
    introducedIn: "0.15.2",
  },
  deletedWorktreeHandoff: {
    id: 181,
    direction: "server",
    name: "deleted-worktree-handoff",
    introducedIn: "0.15.2",
  },
  fleetInbox: {
    id: 180,
    direction: "server",
    name: "fleet-inbox",
    introducedIn: "0.15.2",
  },
  artifactGrantCheck: {
    id: 179,
    direction: "server",
    name: "artifact-grant-check",
    introducedIn: "0.15.2",
  },
  taskBoundary: {
    id: 178,
    direction: "server",
    name: "task-boundary",
    introducedIn: "0.15.2",
  },
  projectBoss: {
    id: 177,
    direction: "server",
    name: "project-boss",
    introducedIn: "0.15.2",
  },
  artifactFiles: {
    id: 176,
    direction: "server",
    name: "artifact-files",
    introducedIn: "0.15.2",
  },
  condensedSessionDetail: {
    id: 175,
    direction: "server",
    name: "condensed-session-detail",
    introducedIn: "0.15.2",
  },
  gatewayServiceApiKey: {
    id: 174,
    direction: "server",
    name: "gateway-service-api-key",
    introducedIn: "0.15.2",
  },
  relayRequestCancel: {
    id: 173,
    direction: "server",
    name: "relay-request-cancel",
    introducedIn: "0.15.2",
  },
  inboxHierarchy: {
    id: 172,
    direction: "server",
    name: "inbox-hierarchy",
    introducedIn: "0.15.2",
  },
  gatewayServiceSupportsVision: {
    id: 171,
    direction: "server",
    name: "gateway-service-supports-vision",
    introducedIn: "0.15.2",
  },
  mediaGallery: {
    id: 170,
    direction: "server",
    name: "media-gallery",
    introducedIn: "0.15.2",
  },
  agentAuthRouterDashboard: {
    id: 169,
    direction: "server",
    name: "agent-auth-router-dashboard",
    introducedIn: "0.15.2",
  },
  agentAuthRouterMulti: {
    id: 168,
    direction: "server",
    name: "agent-auth-router-multi",
    introducedIn: "0.15.2",
  },
  sessionLabels: {
    id: 167,
    direction: "server",
    name: "session-labels",
    introducedIn: "0.15.2",
  },
  agentAuthRouterAntigravitySessionSwitch: {
    id: 166,
    direction: "server",
    name: "agent-auth-router-antigravity-session-switch",
    introducedIn: "0.15.2",
  },
  codexCyberAccessDaybreakAuto: {
    id: 165,
    direction: "server",
    name: "codex-cyber-access-daybreak-auto",
    introducedIn: "0.15.2",
  },
  projectAppDirectServing: {
    id: 164,
    direction: "server",
    name: "project-app-direct-serving",
    introducedIn: "0.14.1",
  },
  cliInstallations: {
    id: 161,
    direction: "server",
    name: "cli-installations",
    introducedIn: "0.12.0",
  },
  machineControlSetting: {
    id: 160,
    direction: "server",
    name: "machine-control-setting",
    introducedIn: "0.12.0",
  },
  collectionMetadataFields: {
    id: 159,
    direction: "server",
    name: "collection-metadata-fields",
    introducedIn: "0.12.0",
  },
  sidebarSessionSnapshot: {
    id: 158,
    direction: "server",
    name: "sidebar-session-snapshot",
    introducedIn: "0.12.0",
  },
  projectCollectionUpdates: {
    id: 157,
    direction: "server",
    name: "project-collection-updates",
    introducedIn: "0.12.0",
  },
  collectionQueryUpdates: {
    id: 156,
    direction: "server",
    name: "collection-query-updates",
    introducedIn: "0.12.0",
  },
  agentAuthRouterSessionSwitch: {
    id: 155,
    direction: "server",
    name: "agent-auth-router-session-switch",
    introducedIn: "0.11.1",
  },
  projectQueueRouterSelection: {
    id: 154,
    direction: "server",
    name: "project-queue-router-selection",
    introducedIn: "0.11.1",
  },
  connectionSafeSettings: {
    id: 153,
    direction: "server",
    name: "connection-safe-settings",
    introducedIn: "0.11.1",
  },
  providerSteerNowDefaults: {
    id: 152,
    direction: "server",
    name: "provider-steer-now-defaults",
    introducedIn: "0.11.1",
  },
  sessionRelationships: {
    id: 151,
    direction: "server",
    name: "session-relationships",
    introducedIn: "0.11.1",
  },
  projectAppStartCommand: {
    id: 150,
    direction: "server",
    name: "project-app-start-command",
    introducedIn: "0.11.1",
  },
  providerSteeringModes: {
    id: 149,
    direction: "server",
    name: "provider-steering-modes",
    introducedIn: "0.11.1",
  },
  queuedSessionCompaction: {
    id: 148,
    direction: "server",
    name: "queued-session-compaction",
    introducedIn: "0.11.1",
  },
  voiceInput: {
    id: 0,
    direction: "server",
    name: "voiceInput",
    introducedIn: "0.6.0",
  },
  deviceBridgeAvailable: {
    id: 1,
    direction: "server",
    name: "deviceBridge-available",
    introducedIn: "0.6.0",
  },
  deviceBridge: {
    id: 2,
    direction: "server",
    name: "deviceBridge",
    introducedIn: "0.6.0",
  },
  deviceBridgeDownload: {
    id: 3,
    direction: "server",
    name: "deviceBridge-download",
    introducedIn: "0.6.0",
  },
  deviceBridgeUpdate: {
    id: 4,
    direction: "server",
    name: "deviceBridge-update",
    introducedIn: "0.6.0",
  },
  browserSettingsBackup: {
    id: 5,
    direction: "server",
    name: "browser-settings-backup",
    introducedIn: "0.6.3",
  },
  securityClientAudit: {
    id: 6,
    direction: "server",
    name: "security-client-audit-v1",
    introducedIn: "0.7.1",
  },
  reloadSafeCodexRuntime: {
    id: 7,
    direction: "server",
    name: "reload-safe-codex-runtime",
    introducedIn: "0.7.1",
  },
  sessionSandboxing: {
    id: 8,
    direction: "server",
    name: "session-sandboxing",
    introducedIn: "0.7.1",
  },
  publicShareManagement: {
    id: 9,
    direction: "server",
    name: "public-share-management",
    introducedIn: "0.7.1",
  },
  glossaryTooltips: {
    id: 10,
    direction: "server",
    name: "glossary-tooltips",
    introducedIn: "0.7.1",
  },
  progressiveSessionCatalog: {
    id: 11,
    direction: "server",
    name: "progressive-session-catalog",
    introducedIn: "0.7.1",
  },
  projectDirectoryStoragePolicy: {
    id: 12,
    direction: "server",
    name: "project-directory-storage-policy",
    introducedIn: "0.7.1",
  },
  idleReapHoursSetting: {
    id: 13,
    direction: "server",
    name: "idle-reap-hours-setting",
    introducedIn: "0.7.1",
  },
  toolResultMediaPreservationPolicy: {
    id: 14,
    direction: "server",
    name: "tool-result-media-preservation-policy",
    introducedIn: "0.7.1",
  },
  gitDirtyFileEditor: {
    id: 15,
    direction: "server",
    name: "git-dirty-file-editor",
    introducedIn: "0.7.1",
  },
  gitSourceReview: {
    id: 16,
    direction: "server",
    name: "git-source-review",
    introducedIn: "0.7.1",
  },
  gitSourceReviewSubmissions: {
    id: 17,
    direction: "server",
    name: "git-source-review-submissions",
    introducedIn: "0.7.1",
  },
  gitSourceReviewProjections: {
    id: 18,
    direction: "server",
    name: "git-source-review-projections",
    introducedIn: "0.7.1",
  },
  claudeGateway: {
    id: 19,
    direction: "server",
    name: "claude-gateway",
    introducedIn: "0.7.1",
  },
  claudeGatewayAutostart: {
    id: 20,
    direction: "server",
    name: "claude-gateway-autostart",
    introducedIn: "0.7.1",
  },
  claudeGatewayDisableAgent: {
    id: 21,
    direction: "server",
    name: "claude-gateway-disable-agent",
    introducedIn: "0.7.1",
  },
  providerSubscriptionUsage: {
    id: 22,
    direction: "server",
    name: "provider-subscription-usage",
    introducedIn: "0.7.1",
  },
  reloadSafeCodexRuntimeSettings: {
    id: 23,
    direction: "server",
    name: "reload-safe-codex-runtime-settings",
    introducedIn: "0.7.1",
  },
  hostAgentProcessObservability: {
    id: 24,
    direction: "server",
    name: "host-agent-process-observability",
    introducedIn: "0.7.1",
  },
  sessionSandboxingStatus: {
    id: 25,
    direction: "server",
    name: "session-sandboxing-status",
    introducedIn: "0.7.1",
  },
  projectSessionDefaults: {
    id: 26,
    direction: "server",
    name: "project-session-defaults",
    introducedIn: "0.7.1",
  },
  sidebarSessionResume: {
    id: 27,
    direction: "server",
    name: "sidebar-session-resume",
    introducedIn: "0.7.1",
  },
  sessionForkTurnIntents: {
    id: 28,
    direction: "server",
    name: "session-fork-turn-intents",
    introducedIn: "0.7.1",
  },
  gitFileDiffProjections: {
    id: 29,
    direction: "server",
    name: "git-file-diff-projections",
    introducedIn: "0.7.1",
  },
  providerHostControl: {
    id: 30,
    direction: "server",
    name: "provider-host-control",
    introducedIn: "0.7.1",
  },
  remoteBrowserDiagnostics: {
    id: 31,
    direction: "server",
    name: "remote-browser-diagnostics-v1",
    introducedIn: "0.7.1",
  },
  publicShareManagementFreeze: {
    id: 32,
    direction: "server",
    name: "public-share-management-freeze",
    introducedIn: "0.7.1",
  },
  syntheticDoneCommand: {
    id: 33,
    direction: "server",
    name: "synthetic-done-command",
    introducedIn: "0.7.1",
  },
  subagentMaxDepthSetting: {
    id: 34,
    direction: "server",
    name: "subagent-max-depth-setting",
    introducedIn: "0.7.1",
  },
  codexReasoningSummarySetting: {
    id: 35,
    direction: "server",
    name: "codex-reasoning-summary-setting",
    introducedIn: "0.7.1",
  },
  claudeGatewayDisablePlanMode: {
    id: 36,
    direction: "server",
    name: "claude-gateway-disable-plan-mode",
    introducedIn: "0.7.1",
  },
  syntheticArchiveCommand: {
    id: 37,
    direction: "server",
    name: "synthetic-archive-command",
    introducedIn: "0.7.1",
  },
  gitWorkingTreeFiles: {
    id: 38,
    direction: "server",
    name: "git-working-tree-files",
    introducedIn: "0.7.1",
  },
  gitIncomingCommits: {
    id: 39,
    direction: "server",
    name: "git-incoming-commits",
    introducedIn: "0.7.1",
  },
  gitInclusiveToHead: {
    id: 40,
    direction: "server",
    name: "git-inclusive-to-head",
    introducedIn: "0.7.1",
  },
  gitWorkingTreeSections: {
    id: 41,
    direction: "server",
    name: "git-working-tree-sections",
    introducedIn: "0.7.2",
  },
  gitWorkingTreeCompleteScan: {
    id: 42,
    direction: "server",
    name: "git-working-tree-complete-scan",
    introducedIn: "0.7.2",
  },
  cacheMissBillingIgnoreAfter: {
    id: 43,
    direction: "server",
    name: "cache-miss-billing-ignore-after",
    introducedIn: "0.7.2",
  },
  gitLiveWorktreeSetting: {
    id: 44,
    direction: "server",
    name: "git-live-worktree-setting",
    introducedIn: "0.7.2",
  },
  syntheticTerminateCommand: {
    id: 45,
    direction: "server",
    name: "synthetic-terminate-command",
    introducedIn: "0.7.2",
  },
  projectCodeNames: {
    id: 46,
    direction: "server",
    name: "project-code-names",
    introducedIn: "0.7.2",
  },
  gitFileRevision: {
    id: 47,
    direction: "server",
    name: "git-file-revision",
    introducedIn: "0.7.2",
  },
  codexStreamDurableIdAlignment: {
    id: 48,
    direction: "server",
    name: "codex-stream-durable-id-alignment",
    introducedIn: "0.7.2",
  },
  cacheMissBillingExpectedExpiry: {
    id: 49,
    direction: "server",
    name: "cache-miss-billing-expected-expiry",
    introducedIn: "0.7.2",
  },
  attachmentOnlySessionMessages: {
    id: 50,
    direction: "server",
    name: "attachment-only-session-messages",
    introducedIn: "0.7.2",
  },
  publicFileShares: {
    id: 51,
    direction: "server",
    name: "public-file-shares",
    introducedIn: "0.7.2",
  },
  sessionSandboxNetworkFirewall: {
    id: 52,
    direction: "server",
    name: "session-sandbox-network-firewall",
    introducedIn: "0.7.2",
  },
  codexPlanToolSetting: {
    id: 53,
    direction: "server",
    name: "codex-plan-tool-setting",
    introducedIn: "0.8.1",
  },
  codexPaginatedRolloutLineage: {
    id: 54,
    direction: "server",
    name: "codex-paginated-rollout-lineage",
    introducedIn: "0.8.1",
  },
  projectQueueAttachmentEditing: {
    id: 55,
    direction: "server",
    name: "project-queue-attachment-editing",
    introducedIn: "0.8.1",
  },
  projectFileCompletion: {
    id: 56,
    direction: "server",
    name: "project-file-completion",
    introducedIn: "0.8.2",
  },
  sessionConversationContext: {
    id: 57,
    direction: "server",
    name: "session-conversation-context",
    introducedIn: "0.8.2",
  },
  turnEffortModifiers: {
    id: 58,
    direction: "server",
    name: "turn-effort-modifiers",
    introducedIn: "0.8.2",
  },
  artifactViewer: {
    id: 59,
    direction: "server",
    name: "artifact-viewer",
    introducedIn: "0.8.2",
  },
  sessionAsyncQuestions: {
    id: 60,
    direction: "server",
    name: "session-async-questions",
    introducedIn: "0.8.2",
  },
  nonHumanUserTurn: {
    id: 72,
    direction: "server",
    name: "non-human-user-turn",
    introducedIn: "0.8.2",
  },
  sessionContentSearch: {
    id: 73,
    direction: "server",
    name: "session-content-search",
    introducedIn: "0.8.2",
  },
  speechBackendSetup: {
    id: 74,
    direction: "server",
    name: "speech-backend-setup",
    introducedIn: "0.8.2",
  },
  vhostAppControl: {
    id: 75,
    direction: "server",
    name: "vhost-app-control",
    introducedIn: "0.8.2",
  },
  vhostBearerAccess: {
    id: 76,
    direction: "server",
    name: "vhost-bearer-access",
    introducedIn: "0.8.2",
  },
  projectQueueReadinessCheck: {
    id: 61,
    direction: "server",
    name: "project-queue-readiness-check",
    introducedIn: "0.8.2",
  },
  acliCommentaryRendering: {
    id: 62,
    direction: "server",
    name: "acli-commentary-rendering",
    introducedIn: "0.8.2",
  },
  retainedSessionCollections: {
    id: 63,
    direction: "server",
    name: "retained-session-collections",
    introducedIn: "0.8.2",
  },
  localSpeechModelSelection: {
    id: 64,
    direction: "server",
    name: "local-speech-model-selection",
    introducedIn: "0.8.2",
  },
  speechVocabulary: {
    id: 65,
    direction: "server",
    name: "speech-vocabulary",
    introducedIn: "0.8.2",
  },
  speechVocabularySessionTerms: {
    id: 66,
    direction: "server",
    name: "speech-vocabulary-session-terms",
    introducedIn: "0.8.2",
  },
  experimentalConversation: {
    id: 69,
    direction: "server",
    name: "experimental-simple-client-conversation",
    introducedIn: "0.8.2",
  },
  issueSessionAssociations: {
    id: 68,
    direction: "server",
    name: "issue-session-associations-v1",
    introducedIn: "0.8.2",
  },
  computerControl: {
    id: 70,
    direction: "server",
    name: "optional-computer-control",
    introducedIn: "0.8.2",
  },
  computerControlReleases: {
    id: 71,
    direction: "server",
    name: "computer-control-releases",
    introducedIn: "0.8.2",
  },
  codexCyberAccessProgramSetting: {
    id: 67,
    direction: "server",
    name: "codex-cyber-access-program-setting",
    introducedIn: "0.8.2",
  },
  claudeGatewayServices: {
    id: 77,
    direction: "server",
    name: "claude-gateway-services",
    introducedIn: "0.8.2",
  },
  sessionRewind: {
    id: 78,
    direction: "server",
    name: "session-rewind",
    introducedIn: "0.8.2",
  },
  projectCaptions: {
    id: 79,
    direction: "server",
    name: "project-captions",
    introducedIn: "0.8.2",
  },
  projectNames: {
    id: 80,
    direction: "server",
    name: "project-names",
    introducedIn: "0.8.2",
  },
  projectTemplateSources: {
    id: 81,
    direction: "server",
    name: "project-template-sources",
    introducedIn: "0.8.2",
  },
  fileSourceEditing: {
    id: 82,
    direction: "server",
    name: "file-source-editing",
    introducedIn: "0.9.1",
  },
  limitedUsers: {
    id: 83,
    direction: "server",
    name: "limited-users",
    introducedIn: "0.9.0",
  },
  sessionCreationProvenance: {
    id: 84,
    direction: "server",
    name: "session-creation-provenance",
    introducedIn: "0.9.3",
  },
  projectTemplateCreation: {
    id: 85,
    direction: "server",
    name: "project-template-creation",
    introducedIn: "0.9.4",
  },
  limitedUserProjectTemplates: {
    id: 86,
    direction: "server",
    name: "limited-user-project-templates",
    introducedIn: "0.9.4",
  },
  templatePreparationAttachments: {
    id: 87,
    direction: "server",
    name: "template-preparation-attachments",
    introducedIn: "0.9.4",
  },
  sidebarSessionCategories: {
    id: 88,
    direction: "server",
    name: "sidebar-session-categories",
    introducedIn: "0.9.4",
  },
  agentServerAccess: {
    id: 89,
    direction: "server",
    name: "agent-server-access",
    introducedIn: "0.9.4",
  },
  sessionScopedLocalFiles: {
    id: 90,
    direction: "server",
    name: "session-scoped-local-files",
    introducedIn: "0.9.4",
  },
  personalProjectHiding: {
    id: 91,
    direction: "server",
    name: "personal-project-hiding",
    introducedIn: "0.9.4",
  },
  projectService: {
    id: 92,
    direction: "server",
    name: "project-service",
    introducedIn: "0.9.4",
  },
  projectAppReservations: {
    id: 93,
    direction: "server",
    name: "project-app-reservations",
    introducedIn: "0.9.4",
  },
  limitedUserInstructions: {
    id: 94,
    direction: "server",
    name: "limited-user-instructions",
    introducedIn: "0.9.4",
  },
  limitedUserBrowserDefaults: {
    id: 95,
    direction: "server",
    name: "limited-user-browser-defaults",
    introducedIn: "0.9.4",
  },
  limitedUserPathGrants: {
    id: 96,
    direction: "server",
    name: "limited-user-path-grants",
    introducedIn: "0.9.4",
  },
  projectAccessSharing: {
    id: 97,
    direction: "server",
    name: "project-access-sharing",
    introducedIn: "0.9.4",
  },
  projectCopy: {
    id: 99,
    direction: "server",
    name: "project-copy",
    introducedIn: "0.9.4",
  },
  limitedUserNoProjectSessions: {
    id: 98,
    direction: "server",
    name: "limited-user-no-project-sessions",
    introducedIn: "0.9.4",
  },
  projectAppAddressLinks: {
    id: 100,
    direction: "server",
    name: "project-app-address-links",
    introducedIn: "0.9.4",
  },
  projectAppInventory: {
    id: 101,
    direction: "server",
    name: "project-app-inventory",
    introducedIn: "0.9.4",
  },
  projectLivePreview: {
    id: 102,
    direction: "server",
    name: "project-live-preview",
    introducedIn: "0.9.4",
  },
  draftSync: {
    id: 103,
    direction: "server",
    name: "draft-sync-v1",
    introducedIn: "0.9.4",
  },
  localSourceBrowse: {
    id: 104,
    direction: "server",
    name: "local-source-browse",
    introducedIn: "0.9.4",
  },
  vhostFileSites: {
    id: 105,
    direction: "server",
    name: "vhost-file-sites",
    introducedIn: "0.9.4",
  },
  fileOwnerProject: {
    id: 106,
    direction: "server",
    name: "file-owner-project",
    introducedIn: "0.9.4",
  },
  projectFileViewCommand: {
    id: 107,
    direction: "server",
    name: "project-file-view-command",
    introducedIn: "0.9.4",
  },
  contextUsageBreakdown: {
    id: 108,
    direction: "server",
    name: "context-usage-breakdown",
    introducedIn: "0.9.4",
  },
  vhostFileSiteReplacement: {
    id: 109,
    direction: "server",
    name: "vhost-file-site-replacement",
    introducedIn: "0.9.4",
  },
  projectAppDeletion: {
    id: 110,
    direction: "server",
    name: "project-app-deletion",
    introducedIn: "0.9.4",
  },
  nativePushSubscriptions: {
    id: 111,
    direction: "server",
    name: "native-push-subscriptions-v1",
    introducedIn: "0.9.4",
  },
  installedMachineControl: {
    id: 112,
    direction: "server",
    name: "installed-machine-control",
    introducedIn: "0.9.4",
  },
  agentAuthRouter: {
    id: 113,
    direction: "server",
    name: "agent-auth-router",
    introducedIn: "0.9.4",
  },
  agentAuthRouterMostRemaining: {
    id: 117,
    name: "agent-auth-router-most-remaining",
    direction: "server",
    introducedIn: "0.9.4",
  },
  agentAuthRouterOwnedPools: {
    id: 116,
    name: "agent-auth-router-owned-pools",
    direction: "server",
    introducedIn: "0.9.4",
  },
  agentAuthRouterPools: {
    id: 115,
    name: "agent-auth-router-pools",
    direction: "server",
    introducedIn: "0.9.4",
  },
  agentAuthRouterRecovery: {
    id: 114,
    direction: "server",
    name: "agent-auth-router-recovery",
    introducedIn: "0.9.4",
  },
  processServiceTierChange: {
    id: 118,
    direction: "server",
    name: "process-service-tier-change",
    introducedIn: "0.9.4",
  },
  agentSessionView: {
    id: 119,
    direction: "server",
    name: "agent-session-view",
    introducedIn: "0.9.4",
  },
  mcpAppViews: {
    id: 120,
    direction: "server",
    name: "mcp-app-views",
    introducedIn: "0.9.4",
  },
  projectCreationGitChoice: {
    id: 121,
    direction: "server",
    name: "project-creation-git-choice",
    introducedIn: "0.9.4",
  },
  unicodeProseMath: {
    id: 122,
    direction: "server",
    name: "unicode-prose-math",
    introducedIn: "0.9.4",
  },
  retainedRecents: {
    id: 123,
    direction: "server",
    name: "retained-recents",
    introducedIn: "0.9.4",
  },
  retainedProjects: {
    id: 124,
    direction: "server",
    name: "retained-projects",
    introducedIn: "0.9.4",
  },
  providerDescriptors: {
    id: 125,
    direction: "server",
    name: "provider-descriptors",
    introducedIn: "0.9.4",
  },
  vhostOauthAccess: {
    id: 126,
    direction: "server",
    name: "vhost-oauth-access",
    introducedIn: "0.9.4",
  },
  vhostOauthProviders: {
    id: 127,
    direction: "server",
    name: "vhost-oauth-providers",
    introducedIn: "0.9.4",
  },
  githubStatusControls: {
    id: 128,
    direction: "server",
    name: "github-status-controls",
    introducedIn: "0.9.4",
  },
  artifactRelayPreview: {
    id: 129,
    direction: "server",
    name: "artifact-relay-preview",
    introducedIn: "0.9.4",
  },
  projectAppAutoStart: {
    id: 130,
    direction: "server",
    name: "project-app-auto-start",
    introducedIn: "0.9.4",
  },
  rendezUploads: {
    id: 131,
    direction: "server",
    name: "rendez-uploads",
    introducedIn: "0.9.4",
  },
  patientTopicShift: {
    id: 132,
    direction: "server",
    name: "patient-topic-shift",
    introducedIn: "0.9.4",
  },
  rendezProjectStatus: {
    id: 133,
    direction: "server",
    name: "rendez-project-status",
    introducedIn: "0.9.4",
  },
  projectFolderState: {
    id: 134,
    direction: "server",
    name: "project-folder-state",
    introducedIn: "0.10.3",
  },
  rendezCompose: {
    id: 135,
    direction: "server",
    name: "rendez-active-compose",
    introducedIn: "0.11.1",
  },
  agentAuthRouterServiceTiers: {
    id: 136,
    direction: "server",
    name: "agent-auth-router-service-tiers",
    introducedIn: "0.11.1",
  },
  fileFolderListing: {
    id: 137,
    direction: "server",
    name: "file-folder-listing",
    introducedIn: "0.11.1",
  },
  agentApiBootstrap: {
    id: 138,
    direction: "server",
    name: "agent-api-bootstrap",
    introducedIn: "0.11.1",
  },
  agentApiManagement: {
    id: 139,
    direction: "server",
    name: "agent-api-management",
    introducedIn: "0.11.1",
  },
  peerAuthenticationRefresh: {
    id: 141,
    direction: "server",
    name: "peer-authentication-refresh",
    introducedIn: "0.11.1",
  },
  peerConnections: {
    id: 140,
    direction: "server",
    name: "peer-connections",
    introducedIn: "0.11.1",
  },
  sessionCreationAdmission: {
    id: 147,
    direction: "server",
    name: "session-creation-admission-v1",
    introducedIn: "0.11.1",
  },
  stagedSessionCreation: {
    id: 146,
    direction: "server",
    name: "session-creation-staged-attachments",
    introducedIn: "0.11.1",
  },
  piTextCreation: {
    id: 145,
    direction: "server",
    name: "session-creation-pi-text",
    introducedIn: "0.11.1",
  },
  opencodeTextCreation: {
    id: 144,
    direction: "server",
    name: "session-creation-opencode-text",
    introducedIn: "0.11.1",
  },
  codexTextCreation: {
    id: 143,
    direction: "server",
    name: "session-creation-codex-text",
    introducedIn: "0.11.1",
  },
  claudeTextCreation: {
    id: 142,
    direction: "server",
    name: "session-creation-claude-text",
    introducedIn: "0.11.1",
  },
  agentAuthRouterHosted: {
    id: 162,
    direction: "server",
    name: "agent-auth-router-hosted",
    introducedIn: "0.12.1",
  },
  agentAuthRouterAntigravity: {
    id: 163,
    direction: "server",
    name: "agent-auth-router-antigravity",
    introducedIn: "0.13.1",
  },
} as const satisfies Record<string, CapabilityIdAllocation>;

export type CapabilityBitset = readonly (readonly [
  wordIndex: number,
  bits: number,
])[];

export function encodeCapabilityIds(ids: Iterable<number>): CapabilityBitset {
  const words = new Map<number, number>();
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 0) {
      throw new Error(`Invalid capability ID: ${id}`);
    }
    const wordIndex = Math.floor(id / 32);
    const mask = 2 ** (id % 32);
    const current = words.get(wordIndex) ?? 0;
    if (Math.floor(current / mask) % 2 === 0) {
      words.set(wordIndex, current + mask);
    }
  }
  return [...words.entries()].sort(([left], [right]) => left - right);
}

export function capabilityBitIsSet(
  bitset: CapabilityBitset | undefined,
  id: number,
): boolean {
  const wordIndex = Math.floor(id / 32);
  const mask = 2 ** (id % 32);
  for (const [candidateWordIndex, bits] of bitset ?? []) {
    if (
      candidateWordIndex === wordIndex &&
      Number.isSafeInteger(bits) &&
      bits >= 0 &&
      bits <= 0xffff_ffff
    ) {
      return Math.floor(bits / mask) % 2 === 1;
    }
  }
  return false;
}

export function isCapabilityBitset(value: unknown): value is CapabilityBitset {
  return (
    Array.isArray(value) &&
    value.every(
      (word) =>
        Array.isArray(word) &&
        word.length === 2 &&
        Number.isSafeInteger(word[0]) &&
        word[0] >= 0 &&
        Number.isSafeInteger(word[1]) &&
        word[1] >= 0 &&
        word[1] <= 0xffff_ffff,
    )
  );
}
