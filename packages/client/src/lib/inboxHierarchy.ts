/**
 * Groups Inbox rows into creation trees for the Grouped view
 * (topics/inbox.md#grouped-view). Pure and linear in the number of rows.
 *
 * Input order is preserved: Inbox keeps rows in a stable order while it
 * refreshes in the background, and re-sorting here would move cards around as
 * children change phase.
 */
import type { InboxItem } from "../api/inbox";
import type { InboxLineage } from "./inboxLineage";
import type { InboxSection } from "./inboxSections";

/**
 * Levels below a root. It matches the ancestors the server reports; a longer
 * chain continues as another tree.
 */
export const MAX_INBOX_TREE_DEPTH = 8;

/** Highest priority first; a tree sits in its members' first section here. */
const SECTION_PRIORITY = [
  "needsAttention",
  "active",
  "background",
  "recentActivity",
  "unread8h",
  "unread24h",
] as const satisfies readonly InboxSection[];

export type InboxHierarchyItem = Pick<
  InboxItem,
  | "sessionId"
  | "createdBySessionId"
  | "pendingInputType"
  | "activity"
  | "providerPhase"
  | "activityInferredFromInboxTier"
>;

export type InboxChildStatus =
  | "attention"
  | "generating"
  | "waiting"
  /** Active only because Project Queue work targets it. */
  | "queued"
  | "background"
  /** Finished within Recent Activity. */
  | "recent"
  /** Finished earlier and still unread. */
  | "unread";

export interface InboxTreeChild<T> {
  item: T;
  section: InboxSection;
  status: InboxChildStatus;
}

export interface InboxTreeGroup<T> {
  root: T;
  /** The root's own section, or null for a root that is in no tier. */
  rootSection: InboxSection | null;
  /**
   * What the root itself is doing. A root in no tier can still be running: its
   * own row may have fallen past the tier's cap. Null means idle.
   */
  rootState: InboxSection | null;
  /** Where the tree is shown: the first section any member belongs to. */
  section: InboxSection;
  /** Every listed descendant, by section and then input order. */
  children: InboxTreeChild<T>[];
  childCounts: Readonly<Record<InboxChildStatus, number>>;
  /** Created children anywhere in the tree that Inbox does not list. */
  hiddenChildCount: number;
  /** Draw the tree card even without children; see `useInboxRenameHold`. */
  keepTreeCard?: boolean;
}

export type InboxTreeSections<T> = Record<InboxSection, InboxTreeGroup<T>[]>;

/** Running, blocked or background-held, as opposed to finished work. */
export function isLiveInboxSection(section: InboxSection | null): boolean {
  return (
    section === "needsAttention" ||
    section === "active" ||
    section === "background"
  );
}

/** The live section a session's own fields put it in, whatever tier lists it. */
export function liveSectionOf(
  item: Omit<InboxHierarchyItem, "sessionId" | "createdBySessionId">,
): InboxSection | null {
  if (item.pendingInputType) return "needsAttention";
  if (item.providerPhase)
    return item.providerPhase.phase === "background" ? "background" : "active";
  // Project Queue work marks a session in turn before it runs.
  if (item.activityInferredFromInboxTier) return null;
  return item.activity === "in-turn" || item.activity === "waiting-input"
    ? "active"
    : null;
}

/** What a row in `section` is doing, as an outline row or a rollup shows it. */
export function inboxChildStatus(
  item: Pick<
    InboxHierarchyItem,
    "providerPhase" | "activityInferredFromInboxTier"
  >,
  section: InboxSection,
): InboxChildStatus {
  switch (section) {
    case "needsAttention":
      return "attention";
    case "background":
      return "background";
    case "recentActivity":
      return "recent";
    case "unread8h":
    case "unread24h":
      return "unread";
    case "active":
      if (item.providerPhase?.phase === "waiting") return "waiting";
      return item.activityInferredFromInboxTier && !item.providerPhase
        ? "queued"
        : "generating";
  }
}

type MutableGroup<T> = InboxTreeGroup<T> & {
  childCounts: Record<InboxChildStatus, number>;
};

const noChildren = () => ({
  children: [],
  childCounts: {
    attention: 0,
    generating: 0,
    waiting: 0,
    queued: 0,
    background: 0,
    recent: 0,
    unread: 0,
  },
  hiddenChildCount: 0,
});

export function withoutChildren<T>(
  group: InboxTreeGroup<T>,
): InboxTreeGroup<T> {
  return { ...group, ...noChildren() };
}

function createGroup<T extends InboxHierarchyItem>(
  root: T,
  rootSection: InboxSection | null,
  section: InboxSection,
): MutableGroup<T> {
  return {
    root,
    rootSection,
    rootState: isLiveInboxSection(rootSection)
      ? rootSection
      : (liveSectionOf(root) ?? rootSection),
    section,
    ...noChildren(),
  };
}

function createSections<T>(): InboxTreeSections<T> {
  return {
    needsAttention: [],
    active: [],
    background: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
  };
}

/** The Flat view: every row is its own childless group. */
export function flatInboxSections<T extends InboxHierarchyItem>(
  sections: Readonly<Record<InboxSection, readonly T[]>>,
): InboxTreeSections<T> {
  const result = createSections<T>();
  for (const section of SECTION_PRIORITY) {
    result[section] = sections[section].map((item) =>
      createGroup(item, section, section),
    );
  }
  return result;
}

interface Node<T> {
  id: string;
  item: T;
  section: InboxSection | null;
  creator?: Node<T>;
  placement?: {
    depth: number;
    /** Topmost known ancestor, possibly an idle one. */
    top: Node<T>;
    /** Topmost ancestor (or self) that has a tier; null when none does. */
    topListed: Node<T> | null;
  };
  /** Set on a `top` whose tree has a live member. */
  live?: boolean;
  group?: MutableGroup<T>;
}

/**
 * Place `start` and its unplaced ancestors, top down. A creation cycle is cut
 * above its smallest session id, so the same member leads whatever the order.
 */
function placeLineage<T>(start: Node<T>): void {
  const path: Node<T>[] = [];
  const onPath = new Set<Node<T>>();
  let node: Node<T> | undefined = start;
  while (node && !node.placement) {
    if (onPath.has(node)) {
      const cut = path
        .slice(path.indexOf(node))
        .reduce((lowest, next) => (next.id < lowest.id ? next : lowest));
      cut.creator = undefined;
      path.length = 0;
      onPath.clear();
      node = start;
      continue;
    }
    onPath.add(node);
    path.push(node);
    node = node.creator;
  }
  for (const next of path.reverse()) {
    const above = next.creator?.placement;
    next.placement =
      above && above.depth < MAX_INBOX_TREE_DEPTH
        ? {
            depth: above.depth + 1,
            top: above.top,
            topListed: above.topListed ?? (next.section ? next : null),
          }
        : { depth: 0, top: next, topListed: next.section ? next : null };
  }
}

/** The node heading this node's tree, or null when nothing listed heads it. */
function treeRoot<T>(node: Node<T>): Node<T> | null {
  const placement = node.placement;
  if (!placement) return null;
  return placement.top.live ? placement.top : placement.topListed;
}

/**
 * Group listed rows under their creators.
 *
 * - A tree with live work (needs attention, active or background) is headed by
 *   its topmost known ancestor, idle or not, and sits in its most urgent
 *   member's section. Its finished descendants are nested and also keep their
 *   own rows in Recent Activity and Unread.
 * - A tree of finished work only is headed by its topmost listed session. An
 *   idle ancestor is not pulled in, so finished sessions stay directly visible.
 *
 * `sections` and `parents` must already be narrowed by the active filters, and
 * `parents` by Inbox visibility (`inboxAncestorVisible`). No session heads two
 * groups, so group roots are unique selection keys.
 */
export function groupInboxSections<T extends InboxHierarchyItem>({
  sections,
  parents,
  hiddenChildCounts,
}: {
  sections: Readonly<Record<InboxSection, readonly T[]>>;
  parents: Readonly<Record<string, T>>;
  hiddenChildCounts: InboxLineage["hiddenChildCounts"];
}): InboxTreeSections<T> {
  // Insertion order is section priority and then row order, then idle parents.
  const nodes = new Map<string, Node<T>>();
  const listed: Array<Node<T> & { section: InboxSection }> = [];
  for (const section of SECTION_PRIORITY) {
    for (const item of sections[section]) {
      if (nodes.has(item.sessionId)) continue;
      const node = { id: item.sessionId, item, section };
      nodes.set(node.id, node);
      listed.push(node);
    }
  }
  for (const [id, item] of Object.entries(parents)) {
    if (!nodes.has(id)) nodes.set(id, { id, item, section: null });
  }
  for (const node of nodes.values()) {
    const creatorId = node.item.createdBySessionId;
    if (creatorId && creatorId !== node.id) node.creator = nodes.get(creatorId);
  }
  for (const node of nodes.values()) placeLineage(node);
  for (const node of listed) {
    if (isLiveInboxSection(node.section) && node.placement)
      node.placement.top.live = true;
  }

  // The first member met is in the tree's most urgent section, so it decides
  // both the section and the tree's position there.
  const result = createSections<T>();
  for (const node of listed) {
    const root = treeRoot(node) ?? node;
    if (!root.group) {
      root.group = createGroup(root.item, root.section, node.section);
      result[node.section].push(root.group);
    }
    if (root === node) continue;
    const status = inboxChildStatus(node.item, node.section);
    root.group.children.push({
      item: node.item,
      section: node.section,
      status,
    });
    root.group.childCounts[status] += 1;
    if (root.live && !isLiveInboxSection(node.section)) {
      result[node.section].push(
        createGroup(node.item, node.section, node.section),
      );
    }
  }

  // An idle ancestor between a root and its listed descendants has no row, so
  // it stays counted among the children its creator does not show.
  for (const node of nodes.values()) {
    const group = treeRoot(node)?.group;
    if (group) group.hiddenChildCount += hiddenChildCounts[node.id] ?? 0;
  }
  // An idle root is itself a hidden child when a cycle or the depth limit cut
  // it from its creator. It has a row, so its creator must not count it.
  for (const node of nodes.values()) {
    if (node.section !== null || !node.group) continue;
    const creator = nodes.get(node.item.createdBySessionId ?? "");
    const group = creator && treeRoot(creator)?.group;
    if (group && group.hiddenChildCount > 0) group.hiddenChildCount -= 1;
  }
  return result;
}
