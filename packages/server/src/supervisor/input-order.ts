import type { SDKMessage } from "../sdk/types.js";

const MAX_INPUTS = 512;

export const hasTempId = (message: SDKMessage, tempId: string): boolean =>
  message.tempId === tempId ||
  (Array.isArray(message.tempIds) && message.tempIds.includes(tempId));

/** Where an input's echo belongs among the provider's output. */
export interface InputPlacement {
  /** Sent into a running turn and not yet taken by the provider. */
  waiting: boolean;
  /** When the provider took it, or when a turn ended without taking it. */
  placedAt?: number;
}

interface Placed extends InputPlacement {
  /** The last message buffered for replay before the input was taken. */
  afterSeq: number;
  /** False while only a turn's end placed it: the provider may yet take it. */
  taken: boolean;
}

/**
 * Orders input echoes by when the provider took them. `Process` publishes an
 * echo when the input is sent, so output already on its way follows a steer it
 * does not answer. A provider that has never reported taking an input leaves
 * its echoes where they were sent.
 */
export class InputOrder {
  /**
   * Echoes accepted for in-turn steering, replayable through the provider turn.
   * A steer can wait behind a long-running tool for longer than the ordinary
   * replay buckets, while its durable row does not exist yet.
   */
  readonly steerEchoes = new Map<string, SDKMessage>();
  private readonly inputs = new Map<string, Placed>();
  private providerReports = false;

  /** `reportedBefore`: an earlier server saw this provider take an input. */
  constructor(private readonly reportedBefore = () => false) {}

  /** Steer echoes that have left the ordinary replay buckets. */
  expiredSteerEchoes(buffered: readonly SDKMessage[]): SDKMessage[] {
    if (this.steerEchoes.size === 0) return [];
    const ids = new Set(buffered.map((message) => message.uuid));
    return [...this.steerEchoes]
      .filter(([id]) => !ids.has(id))
      .map(([, message]) => message);
  }

  /** A steer is about to be published; returns any evicted waiting IDs. */
  steerSent(id: string): string[] {
    if ((this.providerReports || this.reportedBefore()) && !this.inputs.has(id))
      return this.place(id, { waiting: true, afterSeq: 0, taken: false });
    return [];
  }

  /** Keep a steer's echo replayable until its turn ends; returns any evicted waiting IDs. */
  retain(id: string, echo: SDKMessage): string[] {
    this.steerEchoes.set(id, echo);
    return this.bound();
  }

  /** The provider took these inputs; returns those not already placed so. */
  taken(ids: readonly string[], afterSeq: number): string[] {
    if (ids.length > 0) this.providerReports = true;
    const placed = ids.filter((id) => !this.inputs.get(id)?.taken);
    for (const id of placed)
      this.place(id, {
        waiting: false,
        placedAt: Date.now(),
        afterSeq,
        taken: true,
      });
    return placed;
  }

  /** A turn ended: what it left waiting now precedes whatever comes next. */
  turnEnded(afterSeq: number): string[] {
    const placed = [...this.inputs]
      .filter(([, input]) => input.waiting)
      .map(([id]) => id);
    for (const id of placed)
      this.place(id, {
        waiting: false,
        placedAt: Date.now(),
        afterSeq,
        taken: false,
      });
    return placed;
  }

  forget(id: string): void {
    this.steerEchoes.delete(id);
    this.inputs.delete(id);
  }

  placement(id: string): InputPlacement | undefined {
    return this.inputs.get(id);
  }

  /** Replay history with each input where the provider took it, waiting last. */
  arrange(
    history: readonly SDKMessage[],
    seqOf: (message: SDKMessage) => number,
  ): SDKMessage[] {
    const echoes = new Map<string, SDKMessage>();
    const output: SDKMessage[] = [];
    for (const message of history) {
      if (message.uuid && this.inputs.has(message.uuid))
        echoes.set(message.uuid, message);
      else output.push(message);
    }
    if (echoes.size === 0) return output;
    // `inputs` lists them in the order they were placed.
    const placed = [...this.inputs].flatMap(([id, input]) => {
      const message = echoes.get(id);
      return message ? [{ message, input }] : [];
    });
    const settled = placed.filter(({ input }) => !input.waiting);
    const arranged: SDKMessage[] = [];
    for (const message of output) {
      const seq = seqOf(message);
      while (settled[0] && settled[0].input.afterSeq < seq)
        arranged.push(settled.shift()!.message);
      arranged.push(message);
    }
    return [
      ...arranged,
      ...settled.map(({ message }) => message),
      ...placed
        .filter(({ input }) => input.waiting)
        .map(({ message }) => message),
    ];
  }

  private place(id: string, input: Placed): string[] {
    this.inputs.delete(id);
    this.inputs.set(id, input);
    return this.bound();
  }

  /**
   * An input's place and its retained echo go together, so no echo outlives
   * its place. The oldest goes first, and one still waiting only when all are.
   */
  private bound(): string[] {
    const evictedWaiting: string[] = [];
    for (const kept of [this.inputs, this.steerEchoes])
      while (kept.size > MAX_INPUTS) {
        const ids = [...kept.keys()];
        const victim =
          ids.find((id) => !this.inputs.get(id)?.waiting) ?? ids[0]!;
        if (this.inputs.get(victim)?.waiting) evictedWaiting.push(victim);
        this.forget(victim);
      }
    return evictedWaiting;
  }
}
