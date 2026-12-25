import {
  type CSSProperties,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

const HEIGHT_EPSILON_PX = 0.5;
const UNCONSTRAINED_WIDTH_MARGIN_PX = 1;

export interface UserPromptActionLayout {
  columns: number;
  rows: number;
}

interface ActionLayoutCandidate extends UserPromptActionLayout {
  actionBlockSize: number;
  promptBlockSize: number;
  totalBlockSize: number;
}

interface ActionLayoutMeasurement {
  layout: UserPromptActionLayout;
  promptBlockSize: number;
}

function chooseUserPromptActionLayoutWithHeight({
  actionCount,
  actionGap,
  actionSize,
  availableInlineSize,
  inlineEndInset,
  measurePromptBlockSize,
}: {
  actionCount: number;
  actionGap: number;
  actionSize: number;
  availableInlineSize: number;
  inlineEndInset: number;
  measurePromptBlockSize: (maxInlineSize: number) => number;
}): ActionLayoutMeasurement {
  if (actionCount <= 1) {
    return {
      layout: { columns: 1, rows: Math.max(1, actionCount) },
      promptBlockSize: 0,
    };
  }

  const columnOptions = [
    ...new Set([1, Math.min(2, actionCount), actionCount]),
  ];
  const candidates: ActionLayoutCandidate[] = columnOptions.map((columns) => {
    const rows = Math.ceil(actionCount / columns);
    const actionInlineSize =
      columns * actionSize + Math.max(0, columns - 1) * actionGap;
    const promptInlineSize = Math.max(
      1,
      availableInlineSize - actionInlineSize - actionGap - inlineEndInset,
    );
    const promptBlockSize = measurePromptBlockSize(promptInlineSize);
    const actionBlockSize =
      rows * actionSize + Math.max(0, rows - 1) * actionGap;
    return {
      columns,
      rows,
      actionBlockSize,
      promptBlockSize,
      totalBlockSize: Math.max(actionBlockSize, promptBlockSize),
    };
  });

  const containing = candidates.find(
    (candidate) =>
      candidate.actionBlockSize <=
      candidate.promptBlockSize + HEIGHT_EPSILON_PX,
  );
  if (containing) {
    return {
      layout: { columns: containing.columns, rows: containing.rows },
      promptBlockSize: containing.promptBlockSize,
    };
  }

  const baselinePromptSize = candidates[0]?.promptBlockSize ?? 0;
  const samePromptHeight = candidates.filter(
    (candidate) =>
      candidate.promptBlockSize <= baselinePromptSize + HEIGHT_EPSILON_PX,
  );
  const pool = samePromptHeight.length > 1 ? samePromptHeight : candidates;
  const best = pool.reduce((current, candidate) => {
    if (candidate.totalBlockSize !== current.totalBlockSize) {
      return candidate.totalBlockSize < current.totalBlockSize
        ? candidate
        : current;
    }
    if (candidate.promptBlockSize !== current.promptBlockSize) {
      return candidate.promptBlockSize < current.promptBlockSize
        ? candidate
        : current;
    }
    return candidate.columns < current.columns ? candidate : current;
  });
  return {
    layout: { columns: best.columns, rows: best.rows },
    promptBlockSize: best.promptBlockSize,
  };
}

export function chooseUserPromptActionLayout(params: {
  actionCount: number;
  actionGap: number;
  actionSize: number;
  availableInlineSize: number;
  inlineEndInset: number;
  measurePromptBlockSize: (maxInlineSize: number) => number;
}): UserPromptActionLayout {
  return chooseUserPromptActionLayoutWithHeight(params).layout;
}

function numericCssValue(value: string, fallback: number): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function defaultLayout(actionCount: number): UserPromptActionLayout {
  return { columns: 1, rows: Math.max(1, actionCount) };
}

function columnOptionsFor(actionCount: number): number[] {
  return [...new Set([1, Math.min(2, actionCount), actionCount])];
}

function promptInlineSizeFor({
  availableInlineSize,
  columns,
  actionSize,
  actionGap,
  inlineEndInset,
}: {
  availableInlineSize: number;
  columns: number;
  actionSize: number;
  actionGap: number;
  inlineEndInset: number;
}): number {
  const actionInlineSize =
    columns * actionSize + Math.max(0, columns - 1) * actionGap;
  return Math.max(
    1,
    availableInlineSize - actionInlineSize - actionGap - inlineEndInset,
  );
}

interface LastMeasuredState {
  actionCount: number;
  actionGap: number;
  actionSize: number;
  availableInlineSize: number;
  direction: string;
  expectedBubbleHeight: number;
  inlineEndInset: number;
  measurementKey: string;
}

interface PackingTask {
  actionCount: number;
  actionsRef: RefObject<HTMLDivElement | null>;
  applyLayout: (next: UserPromptActionLayout) => void;
  bubbleRef: RefObject<HTMLDivElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  currentColumns: number;
  lastMeasured: LastMeasuredState | null;
  measurementKey: string;
  mounted: boolean;
}

interface ProbeJob {
  actionCount: number;
  actionGap: number;
  actionSize: number;
  availableInlineSize: number;
  columnOptions: number[];
  container: HTMLDivElement;
  direction: string;
  inlineEndInset: number;
  measuredHeights: Map<number, number>;
  probe: HTMLDivElement;
  probeHost: HTMLDivElement;
  task: PackingTask;
}

const pendingMicrotaskTasks = new Set<PackingTask>();
const pendingFrameTasks = new Set<PackingTask>();
/** Mounted prompts that had no geometry to measure, such as in a hidden list. */
const undisplayedTasks = new Set<PackingTask>();
let microtaskScheduled = false;
let frameHandle = 0;

function flushTasks(tasks: readonly PackingTask[]): void {
  const probeJobs: ProbeJob[] = [];

  // Pass 1 (pure reads, zero DOM mutations): read live geometry for every
  // queued prompt and resolve trivial short/tall/unchanged prompts directly.
  for (const task of tasks) {
    if (!task.mounted || task.actionCount <= 1) continue;
    const container = task.containerRef.current;
    const bubble = task.bubbleRef.current;
    const actions = task.actionsRef.current;
    const firstAction = actions?.querySelector<HTMLElement>(
      "[data-user-prompt-action]",
    );
    if (!container || !bubble || !actions || !firstAction) continue;

    const containerRect = container.getBoundingClientRect();
    const actionRect = firstAction.getBoundingClientRect();
    const actionsRect = actions.getBoundingClientRect();
    if (containerRect.width <= 0 || actionRect.width <= 0) {
      undisplayedTasks.add(task);
      continue;
    }
    undisplayedTasks.delete(task);

    const bubbleRect = bubble.getBoundingClientRect();
    const actionsStyle = getComputedStyle(actions);
    const containerStyle = getComputedStyle(container);
    const actionGap = numericCssValue(actionsStyle.columnGap, 4);
    const actionSize = Math.max(actionRect.width, actionRect.height);
    const direction = containerStyle.direction;
    const inlineEndInset = Math.max(
      0,
      direction === "rtl"
        ? actionsRect.left - containerRect.left
        : containerRect.right - actionsRect.right,
    );

    const prev = task.lastMeasured;
    if (
      prev &&
      prev.actionCount === task.actionCount &&
      prev.measurementKey === task.measurementKey &&
      prev.direction === direction &&
      Math.abs(prev.availableInlineSize - containerRect.width) <=
        HEIGHT_EPSILON_PX &&
      Math.abs(prev.actionSize - actionSize) <= HEIGHT_EPSILON_PX &&
      Math.abs(prev.actionGap - actionGap) <= HEIGHT_EPSILON_PX &&
      Math.abs(prev.inlineEndInset - inlineEndInset) <= HEIGHT_EPSILON_PX &&
      Math.abs(prev.expectedBubbleHeight - bubbleRect.height) <=
        HEIGHT_EPSILON_PX
    ) {
      continue;
    }

    const recordAndApply = (result: ActionLayoutMeasurement) => {
      task.lastMeasured = {
        actionCount: task.actionCount,
        actionGap,
        actionSize,
        availableInlineSize: containerRect.width,
        direction,
        expectedBubbleHeight: result.promptBlockSize,
        inlineEndInset,
        measurementKey: task.measurementKey,
      };
      task.applyLayout(result.layout);
    };

    const oneColumnActionHeight =
      task.actionCount * actionSize +
      Math.max(0, task.actionCount - 1) * actionGap;
    const narrowestPromptInlineSize = promptInlineSizeFor({
      availableInlineSize: containerRect.width,
      columns: task.actionCount,
      actionSize,
      actionGap,
      inlineEndInset,
    });

    // Fast path 1: when currently laid out with 1 column (the widest prompt
    // space) and the bubble still fits strictly inside the narrowest prompt
    // space, widening the action rail cannot wrap the bubble any further.
    if (
      task.currentColumns === 1 &&
      bubbleRect.width > 0 &&
      bubbleRect.width <=
        narrowestPromptInlineSize - UNCONSTRAINED_WIDTH_MARGIN_PX
    ) {
      recordAndApply(
        chooseUserPromptActionLayoutWithHeight({
          actionCount: task.actionCount,
          actionGap,
          actionSize,
          availableInlineSize: containerRect.width,
          inlineEndInset,
          measurePromptBlockSize: () => bubbleRect.height,
        }),
      );
      continue;
    }

    // Fast path 2: when currently laid out with 1 column and the prompt is
    // already tall enough to contain the 1-column action rail, 1 column is
    // guaranteed to win as the first containing layout.
    if (
      task.currentColumns === 1 &&
      oneColumnActionHeight <= bubbleRect.height + HEIGHT_EPSILON_PX
    ) {
      recordAndApply({
        layout: { columns: 1, rows: task.actionCount },
        promptBlockSize: bubbleRect.height,
      });
      continue;
    }

    const probeHost = document.createElement("div");
    const probe = bubble.cloneNode(true) as HTMLDivElement;
    probeHost.setAttribute("aria-hidden", "true");
    for (const element of probe.querySelectorAll("[id]")) {
      element.removeAttribute("id");
    }
    Object.assign(probeHost.style, {
      boxSizing: "border-box",
      contain: "layout style paint",
      direction,
      inset: "0 auto auto 0",
      margin: "0",
      pointerEvents: "none",
      position: "fixed",
      visibility: "hidden",
      width: `${containerRect.width}px`,
      zIndex: "-1",
    });
    Object.assign(probe.style, {
      margin: "0",
      maxHeight: "none",
      minWidth: "0",
    });
    probeHost.append(probe);
    probeJobs.push({
      actionCount: task.actionCount,
      actionGap,
      actionSize,
      availableInlineSize: containerRect.width,
      columnOptions: columnOptionsFor(task.actionCount),
      container,
      direction,
      inlineEndInset,
      measuredHeights: new Map(),
      probe,
      probeHost,
      task,
    });
  }

  if (probeJobs.length === 0) return;

  // Pass 2 (batched DOM writes + reads): mount all probes once, then step
  // through each candidate index across all jobs together so N medium prompts
  // cause at most 3 layout passes instead of 3*N.
  try {
    for (const job of probeJobs) {
      job.container.append(job.probeHost);
    }
    const maxCandidates = probeJobs.reduce(
      (max, job) => Math.max(max, job.columnOptions.length),
      0,
    );
    for (let index = 0; index < maxCandidates; index++) {
      for (const job of probeJobs) {
        const columns = job.columnOptions[index];
        if (columns === undefined) continue;
        const promptInlineSize = promptInlineSizeFor({
          availableInlineSize: job.availableInlineSize,
          columns,
          actionSize: job.actionSize,
          actionGap: job.actionGap,
          inlineEndInset: job.inlineEndInset,
        });
        job.probeHost.style.paddingInlineEnd = `${job.availableInlineSize - promptInlineSize}px`;
      }
      for (const job of probeJobs) {
        const columns = job.columnOptions[index];
        if (columns === undefined) continue;
        job.measuredHeights.set(
          columns,
          job.probe.getBoundingClientRect().height,
        );
      }
    }
  } finally {
    for (const job of probeJobs) {
      job.probeHost.remove();
    }
  }

  for (const job of probeJobs) {
    const result = chooseUserPromptActionLayoutWithHeight({
      actionCount: job.actionCount,
      actionGap: job.actionGap,
      actionSize: job.actionSize,
      availableInlineSize: job.availableInlineSize,
      inlineEndInset: job.inlineEndInset,
      measurePromptBlockSize: (maxInlineSize) => {
        for (const columns of job.columnOptions) {
          const candidateInline = promptInlineSizeFor({
            availableInlineSize: job.availableInlineSize,
            columns,
            actionSize: job.actionSize,
            actionGap: job.actionGap,
            inlineEndInset: job.inlineEndInset,
          });
          if (Math.abs(candidateInline - maxInlineSize) <= 0.01) {
            return job.measuredHeights.get(columns) ?? 0;
          }
        }
        return 0;
      },
    });
    job.task.lastMeasured = {
      actionCount: job.actionCount,
      actionGap: job.actionGap,
      actionSize: job.actionSize,
      availableInlineSize: job.availableInlineSize,
      direction: job.direction,
      expectedBubbleHeight: result.promptBlockSize,
      inlineEndInset: job.inlineEndInset,
      measurementKey: job.task.measurementKey,
    };
    job.task.applyLayout(result.layout);
  }
}

function enqueueMicrotaskMeasure(task: PackingTask): void {
  pendingMicrotaskTasks.add(task);
  if (microtaskScheduled) return;
  microtaskScheduled = true;
  queueMicrotask(() => {
    microtaskScheduled = false;
    if (pendingMicrotaskTasks.size === 0) return;
    const batch = [...pendingMicrotaskTasks];
    pendingMicrotaskTasks.clear();
    // This microtask runs before the paint of the commit that queued it.
    // Committing here keeps the provisional column from being painted, which
    // would move every following row and then move it back.
    flushSync(() => flushTasks(batch));
  });
}

/**
 * Pack the prompts a commit has just displayed, before that commit paints.
 * Call from a layout effect; the resize observer would be a frame late.
 */
export function measureDisplayedUserPromptActions(): void {
  for (const task of undisplayedTasks) enqueueMicrotaskMeasure(task);
}

function enqueueFrameMeasure(task: PackingTask): void {
  pendingFrameTasks.add(task);
  if (frameHandle !== 0) return;
  frameHandle = requestAnimationFrame(() => {
    frameHandle = 0;
    if (pendingFrameTasks.size === 0) return;
    const batch = [...pendingFrameTasks];
    pendingFrameTasks.clear();
    flushTasks(batch);
  });
}

function releaseTask(task: PackingTask): void {
  task.mounted = false;
  pendingMicrotaskTasks.delete(task);
  pendingFrameTasks.delete(task);
  undisplayedTasks.delete(task);
}

export interface UserPromptActionPacking {
  actionsRef: RefObject<HTMLDivElement | null>;
  bubbleRef: RefObject<HTMLDivElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  layout: UserPromptActionLayout;
  style: CSSProperties;
}

export function useUserPromptActionPacking(
  actionCount: number,
  measurementKey: string,
): UserPromptActionPacking {
  const containerRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState(() => defaultLayout(actionCount));

  const taskRef = useRef<PackingTask | null>(null);

  useLayoutEffect(() => {
    let task = taskRef.current;
    if (!task) {
      task = {
        actionCount,
        actionsRef,
        applyLayout: (next) => {
          setLayout((current) =>
            current.columns === next.columns && current.rows === next.rows
              ? current
              : next,
          );
        },
        bubbleRef,
        containerRef,
        currentColumns: 1,
        lastMeasured: null,
        measurementKey,
        mounted: false,
      };
      taskRef.current = task;
    }
    task.actionCount = actionCount;
    task.measurementKey = measurementKey;
    task.mounted = true;

    setLayout((current) => {
      const fallback = defaultLayout(actionCount);
      return current.columns <= actionCount &&
        current.rows === Math.ceil(actionCount / current.columns)
        ? current
        : fallback;
    });

    if (actionCount <= 1) {
      task.lastMeasured = null;
      return () => {
        releaseTask(task);
      };
    }

    enqueueMicrotaskMeasure(task);

    if (typeof ResizeObserver === "undefined") {
      return () => {
        releaseTask(task);
      };
    }

    const observer = new ResizeObserver(() => {
      enqueueFrameMeasure(task);
    });
    if (containerRef.current) observer.observe(containerRef.current);
    if (bubbleRef.current) observer.observe(bubbleRef.current);
    if (actionsRef.current) observer.observe(actionsRef.current);

    return () => {
      releaseTask(task);
      observer.disconnect();
    };
  }, [actionCount, measurementKey]);

  useLayoutEffect(() => {
    if (taskRef.current) {
      taskRef.current.currentColumns = layout.columns;
    }
  }, [layout.columns]);

  return {
    actionsRef,
    bubbleRef,
    containerRef,
    layout,
    style: {
      "--user-prompt-action-columns": layout.columns,
      "--user-prompt-action-count": actionCount,
      "--user-prompt-action-rows": layout.rows,
    } as CSSProperties,
  };
}
