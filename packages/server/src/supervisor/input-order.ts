import type { SDKMessage } from "../sdk/types.js";

const MAX_PLACED_INPUTS = 512;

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

  /** Steer echoes that have left the ordinary replay buckets. */
  expiredSteerEchoes(buffered: readonly SDKMessage[]): SDKMessage[] {
    if (this.steerEchoes.size === 0) return [];
    const ids = new Set(buffered.map((message) => message.uuid));
    return [...this.steerEchoes]
      .filter(([id]) => !ids.has(id))
      .map(([, message]) => message);
  }

  /** A steer is about to be published. */
  steerSent(id: string): void {
    if (this.providerReports && !this.inputs.has(id))
      this.place(id, { waiting: true, afterSeq: 0, taken: false });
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

  private place(id: string, input: Placed): void {
    this.inputs.delete(id);
    this.inputs.set(id, input);
    if (this.inputs.size > MAX_PLACED_INPUTS)
      this.inputs.delete(this.inputs.keys().next().value!);
  }
}
