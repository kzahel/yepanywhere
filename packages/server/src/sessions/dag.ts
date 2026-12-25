/**
 * DAG (Directed Acyclic Graph) utilities for JSONL conversation parsing.
 *
 * Claude Code JSONL files are not linear logs - each message has a
 * `parentUuid` pointing to its predecessor, and a parent may have several
 * children. Since no row has more than one parent, the structure is a
 * single-parent branching forest rather than a general multi-parent DAG
 * ("dag" survives in these names for historical reasons). This enables:
 * - Conversation branching (forking from any point)
 * - Dead branches (abandoned paths remain in file but are unreachable)
 * - Clean recovery (resumption picks any node as continuation point)
 *
 * Note that conversation rows routinely chain THROUGH non-conversation
 * connector rows: `attachment` rows sit between a user message and the
 * assistant reply, and `system` rows (e.g. api_error retry bookkeeping)
 * can be fork points. Traversals must keep such rows as chain links.
 */

import {
  type ClaudeSessionEntry,
  getLogicalParentUuid,
  getMessageContent,
} from "@yep-anywhere/shared";

/** A node in the conversation DAG */
export interface DagNode {
  uuid: string;
  parentUuid: string | null;
  /** Original position in JSONL file (0-indexed line number) */
  lineIndex: number;
  raw: ClaudeSessionEntry;
}

/** Result of building and traversing the DAG */
export interface DagResult {
  /** Messages on the active branch, in conversation order (root to tip) */
  activeBranch: DagNode[];
  /** UUIDs of all messages on the active branch (for quick lookup) */
  activeBranchUuids: Set<string>;
  /** The tip node (most recent message with no children), or null if empty */
  tip: DagNode | null;
  /** Whether the session has multiple branches (forks detected) */
  hasBranches: boolean;
}

/** Message types that count as conversation (not internal/progress) */
const CONVERSATION_TYPES = new Set(["user", "assistant"]);

/**
 * Collect UUIDs of all progress messages.
 * Progress messages (subagent status updates) form long chains branching off
 * tool_use nodes. The SDK parents the next user message to the last progress
 * message, which causes the real conversation to end up on a dead branch.
 * We exclude them from the DAG and use lineIndex fallback for any node
 * whose parent was a progress message.
 */
function collectProgressUuids(messages: ClaudeSessionEntry[]): Set<string> {
  const uuids = new Set<string>();
  for (const msg of messages) {
    if (msg.type === "progress" && "uuid" in msg && msg.uuid) {
      uuids.add(msg.uuid);
    }
  }
  return uuids;
}

/**
 * Walk from a tip to root, returning the count of conversation messages.
 * Only counts user/assistant messages, not progress or other internal types.
 * This ensures branch selection prefers actual conversation over progress updates.
 * Also handles compact_boundary nodes by following logicalParentUuid.
 */
function walkBranchLength(
  tipUuid: string,
  nodeMap: Map<string, DagNode>,
  progressUuids: Set<string>,
): number {
  let conversationCount = 0;
  let currentUuid: string | null = tipUuid;
  const visited = new Set<string>();

  while (currentUuid && !visited.has(currentUuid)) {
    visited.add(currentUuid);
    const node = nodeMap.get(currentUuid);
    if (!node) break;

    // Only count conversation messages for branch selection
    if (CONVERSATION_TYPES.has(node.raw.type)) {
      conversationCount++;
    }

    // Determine next node: use parentUuid, or logicalParentUuid for compact_boundary
    let nextUuid = node.parentUuid;
    const logicalParent = getLogicalParentUuid(node.raw);
    if (!nextUuid && logicalParent) {
      nextUuid = logicalParent;
    }

    // Fallback: if parent doesn't exist in the DAG, find previous node by file position.
    // This covers two cases:
    // 1. compact_boundary's logicalParentUuid references a message from a prior session
    // 2. Parent was a progress message (excluded from DAG)
    if (
      nextUuid &&
      !nodeMap.has(nextUuid) &&
      (logicalParent || progressUuids.has(nextUuid))
    ) {
      const fallback = findFallbackParentByLineIndex(
        node.lineIndex,
        nodeMap,
        visited,
      );
      currentUuid = fallback?.uuid ?? null;
    } else {
      currentUuid = nextUuid;
    }
  }

  return conversationCount;
}

/**
 * Find the node with the highest lineIndex below the given lineIndex.
 * Used as fallback when a compact_boundary's logicalParentUuid doesn't exist
 * in this session (e.g., references a message from a continued/parent session).
 */
function findFallbackParentByLineIndex(
  beforeLineIndex: number,
  nodeMap: Map<string, DagNode>,
  excludeUuids: Set<string>,
): DagNode | null {
  let best: DagNode | null = null;
  for (const node of nodeMap.values()) {
    if (node.lineIndex >= beforeLineIndex) continue;
    if (excludeUuids.has(node.uuid)) continue;
    if (!best || node.lineIndex > best.lineIndex) {
      best = node;
    }
  }
  return best;
}

/** Extract ISO timestamp string from a DagNode, or empty string if missing */
function getTipTimestamp(node: DagNode): string {
  return "timestamp" in node.raw && typeof node.raw.timestamp === "string"
    ? node.raw.timestamp
    : "";
}

/**
 * Pick the active tip: newest timestamp first, then branch length, then line
 * index; a full tie keeps the earliest-encountered tip. `computeLength` runs
 * only for timestamp-tied tips.
 */
function selectTipByTimestampThenLength(
  tips: DagNode[],
  computeLength: (node: DagNode) => number,
): DagNode | null {
  if (tips.length === 0) return null;

  let maxTimestamp = "";
  for (const node of tips) {
    const timestamp = getTipTimestamp(node);
    if (timestamp > maxTimestamp) maxTimestamp = timestamp;
  }
  const candidates = tips.filter(
    (node) => getTipTimestamp(node) === maxTimestamp,
  );
  if (candidates.length === 1) return candidates[0] ?? null;

  return candidates
    .map((node) => ({ node, length: computeLength(node) }))
    .reduce((best, current) => {
      if (current.length > best.length) return current;
      if (
        current.length === best.length &&
        current.node.lineIndex > best.node.lineIndex
      ) {
        return current;
      }
      return best;
    }).node;
}

/**
 * Build a DAG from raw JSONL messages and find the active conversation branch.
 *
 * Algorithm:
 * 1. Build maps: uuid → node, parentUuid → children
 * 2. Find tips: messages with no children
 * 3. Select active tip: longest branch wins (tiebreaker: latest lineIndex)
 * 4. Walk from tip to root via parentUuid chain
 * 5. Return active branch in conversation order (root to tip)
 *
 * Messages without uuid (like queue-operation, file-history-snapshot) are skipped.
 */
export function buildDag(messages: ClaudeSessionEntry[]): DagResult {
  const nodeMap = new Map<string, DagNode>();
  const childrenMap = new Map<string | null, string[]>();
  const progressUuids = collectProgressUuids(messages);

  // Build node map and children map
  for (let lineIndex = 0; lineIndex < messages.length; lineIndex++) {
    const raw = messages[lineIndex];
    if (!raw) continue;

    // Access uuid - only some entry types have it
    const uuid = "uuid" in raw ? raw.uuid : undefined;
    if (!uuid) continue; // Skip messages without uuid (internal types)

    // Skip progress messages - they form long chains that break branch selection
    if (raw.type === "progress") continue;

    // Access parentUuid - only some entry types have it
    const parentUuid = "parentUuid" in raw ? (raw.parentUuid ?? null) : null;

    const node: DagNode = {
      uuid,
      parentUuid,
      lineIndex,
      raw,
    };
    nodeMap.set(uuid, node);

    // Track children for each parent
    const children = childrenMap.get(parentUuid);
    if (children) {
      children.push(uuid);
    } else {
      childrenMap.set(parentUuid, [uuid]);
    }
  }

  // Find tips (nodes with no children)
  const tips: DagNode[] = [];
  for (const node of nodeMap.values()) {
    const children = childrenMap.get(node.uuid);
    if (!children || children.length === 0) {
      tips.push(node);
    }
  }

  // Select the "active" tip: most recent timestamp wins, tiebreaker is branch length.
  // Timestamp-first ensures post-compaction branches beat stale pre-compaction ones
  // even when compacted-away history makes the old branch appear longer.
  // Branch length only breaks timestamp ties, so walk branches solely for the
  // tips tied on the newest timestamp: walking every tip is quadratic on large
  // sessions (each walk is O(depth) with O(n) fallback scans).
  const tip = selectTipByTimestampThenLength(tips, (node) =>
    walkBranchLength(node.uuid, nodeMap, progressUuids),
  );
  const hasBranches = tips.length > 1;

  // Walk from tip to root, collecting the active branch
  const activeBranch: DagNode[] = [];
  const activeBranchUuids = new Set<string>();
  const visited = new Set<string>(); // Cycle detection (defensive)

  let current: DagNode | null = tip;
  while (current && !visited.has(current.uuid)) {
    visited.add(current.uuid);
    activeBranch.unshift(current); // Prepend to maintain root→tip order
    activeBranchUuids.add(current.uuid);

    // Determine next node: use parentUuid, or logicalParentUuid for compact_boundary
    let nextUuid = current.parentUuid;
    const logicalParent = getLogicalParentUuid(current.raw);
    if (!nextUuid && logicalParent) {
      // Follow the logical parent chain across the compaction boundary
      nextUuid = logicalParent;
    }

    let nextNode = nextUuid ? (nodeMap.get(nextUuid) ?? null) : null;

    // Fallback: parent doesn't exist in the DAG. Two cases:
    // 1. compact_boundary's logicalParentUuid references a message from a prior session
    // 2. Parent was a progress message (excluded from DAG)
    // Find the most recent node before this one in file order to bridge the gap.
    if (
      !nextNode &&
      nextUuid &&
      ((logicalParent && !nodeMap.has(logicalParent)) ||
        progressUuids.has(nextUuid))
    ) {
      nextNode = findFallbackParentByLineIndex(
        current.lineIndex,
        nodeMap,
        visited,
      );
    }

    current = nextNode;
  }

  return {
    activeBranch,
    activeBranchUuids,
    tip,
    hasBranches,
  };
}

/**
 * Build a Set of all tool_result IDs from raw messages.
 *
 * This scans ALL messages (not just active branch) because parallel tool calls
 * can result in tool_results being on sibling branches. For example, when Claude
 * makes two parallel Read calls, the JSONL structure can be:
 *
 *   tool_use #1 (Read file A)
 *   ├── tool_use #2 (Read file B)
 *   │   └── tool_result for file B → continues to conversation tip
 *   └── tool_result for file A (sibling branch, no children)
 *
 * The tool_result for file A is valid but ends up on a "dead branch" because
 * the active path goes through tool_use #2. By collecting all tool_result IDs
 * from the entire file, we correctly identify that the tool_use was completed.
 */
export function collectAllToolResultIds(
  messages: ClaudeSessionEntry[],
): Set<string> {
  const toolResultIds = new Set<string>();

  for (const msg of messages) {
    const content = getMessageContent(msg);
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (typeof block === "string") continue;

      if (
        block.type === "tool_result" &&
        "tool_use_id" in block &&
        block.tool_use_id
      ) {
        toolResultIds.add(block.tool_use_id);
      }
    }
  }

  return toolResultIds;
}

/**
 * Find orphaned tool_use blocks among the shown conversation rows.
 *
 * A tool_use is orphaned if its ID doesn't have a matching tool_result
 * anywhere in the session. This happens when a process is killed while
 * waiting for tool approval or during tool execution.
 *
 * @param shownNodes - The active branch and the sibling branches kept with it
 * @param allToolResultIds - Pre-built Set of all tool_result IDs from the entire session
 */
export function findOrphanedToolUses(
  shownNodes: DagNode[],
  allToolResultIds: Set<string>,
): Set<string> {
  const toolUseIds = new Set<string>();

  // Collect tool_use IDs from the shown rows
  for (const node of shownNodes) {
    const content = getMessageContent(node.raw);
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      // Skip string content blocks (can appear in user messages)
      if (typeof block === "string") continue;

      if (block.type === "tool_use" && "id" in block && block.id) {
        toolUseIds.add(block.id);
      }
    }
  }

  // Orphaned = tool_use without matching tool_result anywhere in session
  const orphaned = new Set<string>();
  for (const id of toolUseIds) {
    if (!allToolResultIds.has(id)) {
      orphaned.add(id);
    }
  }

  return orphaned;
}

/**
 * Sibling tool result info with the message and tool_use IDs it contains.
 */
export interface SiblingToolResult {
  /** The raw message containing the tool_result(s) */
  raw: ClaudeSessionEntry;
  /** Tool use IDs that this message has results for */
  toolUseIds: string[];
  /** UUID of the parent message (the tool_use message) */
  parentUuid: string;
}

/**
 * Find tool_result messages that are on sibling branches (not active branch).
 *
 * When Claude makes parallel tool calls, the JSONL structure can result in
 * tool_results being on sibling branches. For example:
 *
 *   tool_use #1 (Read file A)
 *   ├── tool_use #2 (Read file B)
 *   │   └── tool_result for file B → continues to conversation tip
 *   └── tool_result for file A (sibling branch, no children)
 *
 * This function finds those sibling tool_result messages so they can be
 * included in the output for the client to pair with their tool_uses.
 *
 * @param activeBranch - The active conversation branch
 * @param allMessages - All raw messages from the session
 * @returns Array of sibling tool_result messages with metadata
 */
export function findSiblingToolResults(
  activeBranch: DagNode[],
  allMessages: ClaudeSessionEntry[],
): SiblingToolResult[] {
  // Build set of UUIDs on the active branch
  const activeBranchUuids = new Set(activeBranch.map((node) => node.uuid));

  // Collect tool_use IDs from active branch
  const activeToolUseIds = new Set<string>();
  for (const node of activeBranch) {
    const content = getMessageContent(node.raw);
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (typeof block === "string") continue;
      if (block.type === "tool_use" && "id" in block && block.id) {
        activeToolUseIds.add(block.id);
      }
    }
  }

  // Find tool_result messages not on active branch that match active tool_uses
  const siblingResults: SiblingToolResult[] = [];

  for (const msg of allMessages) {
    // Skip messages on the active branch
    const uuid = "uuid" in msg ? msg.uuid : undefined;
    if (!uuid || activeBranchUuids.has(uuid)) continue;

    // Check if this message has tool_results
    const content = getMessageContent(msg);
    if (!Array.isArray(content)) continue;

    const matchingToolUseIds: string[] = [];
    for (const block of content) {
      if (typeof block === "string") continue;
      if (
        block.type === "tool_result" &&
        "tool_use_id" in block &&
        block.tool_use_id &&
        activeToolUseIds.has(block.tool_use_id)
      ) {
        matchingToolUseIds.push(block.tool_use_id);
      }
    }

    if (matchingToolUseIds.length > 0) {
      const parentUuid = "parentUuid" in msg ? (msg.parentUuid ?? "") : "";
      siblingResults.push({
        raw: msg,
        toolUseIds: matchingToolUseIds,
        parentUuid,
      });
    }
  }

  return siblingResults;
}

/** The API response that an assistant row is one part of. */
function getResponseId(
  raw: ClaudeSessionEntry | undefined,
): string | undefined {
  if (raw?.type !== "assistant") return undefined;
  const id = (raw.message as { id?: unknown } | undefined)?.id;
  return typeof id === "string" && id ? id : undefined;
}

/** A user row that carries text rather than tool results. */
function isPrompt(raw: ClaudeSessionEntry): boolean {
  if (raw.type !== "user") return false;
  const content = getMessageContent(raw);
  return !(
    Array.isArray(content) &&
    content.some(
      (block) => typeof block !== "string" && block.type === "tool_result",
    )
  );
}

/** A complete sibling branch that contains tool_use/tool_result pairs,
 * conversation rows orphaned by provider bookkeeping, or the rest of a
 * response (see findSiblingToolBranches). */
export interface SiblingToolBranch {
  /** UUID of the node on active branch where this branch diverges */
  branchPoint: string;
  /** All nodes in this branch (including tool_use and tool_result messages) */
  nodes: DagNode[];
  /** Tool use IDs in this branch that have matching results
   * (empty when none has, as while parallel calls still run) */
  completedToolUseIds: string[];
}

interface MessageForest {
  nodes: Map<string, DagNode>;
  children: Map<string | null, string[]>;
}

/** Every row with a uuid, progress rows included, and each row's children. */
function indexMessageForest(messages: ClaudeSessionEntry[]): MessageForest {
  const nodes = new Map<string, DagNode>();
  const children = new Map<string | null, string[]>();

  for (let lineIndex = 0; lineIndex < messages.length; lineIndex++) {
    const raw = messages[lineIndex];
    if (!raw) continue;

    const uuid = "uuid" in raw ? raw.uuid : undefined;
    if (!uuid) continue;

    const parentUuid = "parentUuid" in raw ? (raw.parentUuid ?? null) : null;

    nodes.set(uuid, { uuid, parentUuid, lineIndex, raw });

    const siblings = children.get(parentUuid) ?? [];
    siblings.push(uuid);
    children.set(parentUuid, siblings);
  }

  return { nodes, children };
}

/** How the active conversation went on from each of its nodes. */
interface ActiveContinuation {
  /** The next row, to recognize forks that continued through bookkeeping */
  successorByUuid: Map<string, ClaudeSessionEntry>;
  /** Nodes left with a prompt, whatever connector rows lie between */
  leftWithPrompt: Set<string>;
}

function indexActiveContinuation(activeBranch: DagNode[]): ActiveContinuation {
  const successorByUuid = new Map<string, ClaudeSessionEntry>();
  const leftWithPrompt = new Set<string>();
  let nextConversationRow: ClaudeSessionEntry | undefined;
  for (let i = activeBranch.length - 1; i >= 0; i--) {
    const node = activeBranch[i];
    if (!node) continue;
    const successor = activeBranch[i + 1];
    if (successor) successorByUuid.set(node.uuid, successor.raw);
    if (nextConversationRow && isPrompt(nextConversationRow)) {
      leftWithPrompt.add(node.uuid);
    }
    if (CONVERSATION_TYPES.has(node.raw.type)) nextConversationRow = node.raw;
  }
  return { successorByUuid, leftWithPrompt };
}

/** All nodes at and below `startUuid`, breadth first. */
function collectSubtree(startUuid: string, forest: MessageForest): DagNode[] {
  const subtreeNodes: DagNode[] = [];
  const queue = [startUuid];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const uuid = queue.shift();
    if (!uuid || visited.has(uuid)) continue;
    visited.add(uuid);

    const node = forest.nodes.get(uuid);
    if (!node) continue;

    subtreeNodes.push(node);

    for (const childUuid of forest.children.get(uuid) ?? []) {
      if (!visited.has(childUuid)) {
        queue.push(childUuid);
      }
    }
  }

  return subtreeNodes;
}

/** IDs of the tool_use blocks in these rows that have a result anywhere. */
function collectCompletedToolUseIds(
  nodes: DagNode[],
  allToolResultIds: Set<string>,
): string[] {
  const completedToolUseIds: string[] = [];
  for (const node of nodes) {
    const content = getMessageContent(node.raw);
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (typeof block === "string") continue;
      if (
        block.type === "tool_use" &&
        "id" in block &&
        block.id &&
        allToolResultIds.has(block.id)
      ) {
        completedToolUseIds.push(block.id);
      }
    }
  }
  return completedToolUseIds;
}

/**
 * The rows of a dead subtree to show: all of them when it has a completed
 * tool_use, or conversation rows the provider orphaned behind a bookkeeping
 * fork (the active branch continues through a system row, not a user-authored
 * row); otherwise only the rest of the response that was cut at the fork.
 */
function selectShownSubtreeNodes(
  subtreeNodes: DagNode[],
  hasCompletedToolUse: boolean,
  branchNode: DagNode | undefined,
  branchPoint: string,
  { successorByUuid, leftWithPrompt }: ActiveContinuation,
): DagNode[] {
  const orphanedByBookkeeping =
    successorByUuid.get(branchPoint)?.type === "system" &&
    subtreeNodes.some((node) => CONVERSATION_TYPES.has(node.raw.type));
  if (hasCompletedToolUse || orphanedByBookkeeping) return subtreeNodes;
  if (leftWithPrompt.has(branchPoint)) return [];

  const responseId = getResponseId(branchNode?.raw);
  if (responseId === undefined) return [];
  return subtreeNodes.filter(({ raw }) => getResponseId(raw) === responseId);
}

/**
 * Find complete sibling tool branches - branches that diverge from the active branch
 * and contain completed tool_use/tool_result pairs.
 *
 * This handles the case where Claude spawns parallel Tasks as CHAINED messages:
 * Each Task is in a separate assistant message that chains from the previous.
 * When results come back, the conversation continues from one branch, leaving
 * other tasks on "dead" branches.
 *
 * Example structure:
 *   text-msg → task-1-msg → task-2-msg → task-3-msg → result-3
 *                  │              └──→ result-2
 *                  └──→ result-1 → continues... (ACTIVE BRANCH)
 *
 * In this case:
 * - Active branch: text-msg → task-1-msg → result-1 → continues
 * - Sibling branch: task-2-msg → task-3-msg → result-3 (with result-2 as sub-sibling)
 *
 * This function finds task-2-msg, task-3-msg, result-2, and result-3 as siblings.
 *
 * It also returns "falsely dead" conversation branches orphaned by provider
 * bookkeeping, even when they contain no tool work. Observed mechanism: an
 * api_error retry row is buffered at error time and flushed at the NEXT user
 * turn, which gets parented to it instead of to the real conversation tip —
 * orphaning the successful retry output (see topics/claude.md § Transcript
 * Structure). Discriminator: the active branch continues from the fork
 * through a `system` row (bookkeeping), not through a user-authored row. A
 * deliberate rewind/fork continues through a `user` row, and its abandoned
 * branch stays hidden unless the existing completed-tool rule applies.
 *
 * Finally it returns the rest of one response. Claude writes each part as its
 * own row under the same `message.id`, so while parallel calls run, the first
 * result makes the calls after it a branch without any result. Only the rows
 * of that response return, never a prompt or reply below them; once one of
 * the calls has a result, the completed-tool rule applies instead. When the
 * conversation went on from the fork with a prompt, directly or behind
 * connector rows, that was a rewind into the response and nothing returns.
 *
 * @param activeBranch - The active conversation branch
 * @param allMessages - All raw messages from the session
 * @returns Array of sibling branches with their nodes
 */
export function findSiblingToolBranches(
  activeBranch: DagNode[],
  allMessages: ClaudeSessionEntry[],
): SiblingToolBranch[] {
  if (activeBranch.length === 0) return [];

  const activeBranchUuids = new Set(activeBranch.map((node) => node.uuid));
  const forest = indexMessageForest(allMessages);
  const allToolResultIds = collectAllToolResultIds(allMessages);
  const continuation = indexActiveContinuation(activeBranch);

  // Find sibling branch starting points: children of active branch nodes that are not on active branch
  const siblingStarts = activeBranch.flatMap((node) =>
    (forest.children.get(node.uuid) ?? [])
      .filter((childUuid) => !activeBranchUuids.has(childUuid))
      .map((startUuid) => ({ branchPoint: node.uuid, startUuid })),
  );

  const siblingBranches: SiblingToolBranch[] = [];

  for (const { branchPoint, startUuid } of siblingStarts) {
    const subtreeNodes = collectSubtree(startUuid, forest);

    // Progress chains can bridge into the active branch while remaining excluded
    // from it. Those are not sibling branches and would duplicate active content.
    if (subtreeNodes.some((node) => activeBranchUuids.has(node.uuid))) {
      continue;
    }

    const completedToolUseIds = collectCompletedToolUseIds(
      subtreeNodes,
      allToolResultIds,
    );
    const nodes = selectShownSubtreeNodes(
      subtreeNodes,
      completedToolUseIds.length > 0,
      forest.nodes.get(branchPoint),
      branchPoint,
      continuation,
    );

    if (nodes.length > 0) {
      // Sort nodes by lineIndex for consistent ordering
      nodes.sort((a, b) => a.lineIndex - b.lineIndex);
      siblingBranches.push({ branchPoint, nodes, completedToolUseIds });
    }
  }

  return siblingBranches;
}
