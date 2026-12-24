// @vitest-environment node
import { CODEX_TOOL_CORRELATION_FIELD } from "@yep-anywhere/shared";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { describe, expect, it } from "vitest";
import type { Message } from "../../../types";
import {
  longText,
  prompt,
  TRIMMED_SOURCE_KEY,
  trimmingRuntime,
  TrimmingServer,
} from "../__fixtures__/trimmingServer";
import { FULL_DETAIL_VIEW } from "../conversationDetailView";
import { selectSessionDetailMessages } from "../selectors";
import { createSessionDetailCoordinator } from "../sessionDetailCoordinator";

const WINDOW = { projectId: "proj-1", sessionId: "sess-1", tailCompactions: 2 };

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Codex calls whose live and saved IDs differ", () => {
  const second = (value: number) =>
    new Date(
      Date.parse("2026-12-23T10:00:00.000Z") + value * 1000,
    ).toISOString();
  const correlated = (
    row: Message,
    origin: string,
    itemId: string,
    at: number,
  ): Message => ({
    ...row,
    timestamp: second(at),
    [CODEX_TOOL_CORRELATION_FIELD]: { itemId, turnId: "turn-1", origin },
  });
  /** One command as both providers' copies: a saved pair or a live pair. */
  const command = (
    id: string,
    text: string,
    output: string,
    from: number,
    to: number,
  ): [Message, Message] => {
    const saved = id.startsWith("call_");
    const origin = saved ? "function_call" : "command_execution";
    return [
      correlated(
        {
          uuid: id,
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id,
                name: "Bash",
                input: { command: text, cwd: "/repo" },
              },
            ],
          },
        },
        origin,
        id,
        from,
      ),
      correlated(
        {
          uuid: `${id}-result`,
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: longText(output),
              },
            ],
          },
        },
        origin,
        id,
        to,
      ),
    ];
  };
  const reply = (id: string, at: number): Message => ({
    ...prompt(id),
    type: "assistant",
    timestamp: second(at),
    message: { role: "assistant", content: "Working" },
  });
  /** As session detail trims: the last two minutes stay whole. */
  const load = async (
    saved: Message[],
    trim: boolean,
    /** What the stream brought while the window was being read. */
    buffered: Message[] = [],
  ) => {
    const server = new TrimmingServer([prompt("ask"), ...saved], "codex");
    server.keepNewestMs = 120_000;
    const detail = createSessionDetailCoordinator({
      entryKey: {
        sourceKey: TRIMMED_SOURCE_KEY,
        projectId: "proj-1",
        sessionId: "sess-1",
      },
      runtime: trimmingRuntime(server),
      detailView: { ...FULL_DETAIL_VIEW, shouldTrim: () => trim },
    });
    detail.retain();
    const applyLive = (row: Message) => detail.applyStreamMessage(row);
    const initialLoad = detail.beginInitialLoad();
    for (const row of buffered) detail.handleStreamMessage(row, applyLive);
    detail.applyInitialLoad(await detail.loadDetail(WINDOW));
    initialLoad.completeReveal({ processMessage: applyLive });
    const rows = () => detail.readSelected(selectSessionDetailMessages) ?? [];
    return {
      detail,
      server,
      row: (id: string) => rows().find((item) => getMessageId(item) === id),
      ids: () => rows().map(getMessageId),
      trimmed: () => rows().filter(isBodyTrimmed).map(getMessageId),
    };
  };
  const later = reply("later", 200);

  it("reconciles every call a stream can replay as complete windows do", async () => {
    const long = (end: string) =>
      `make && cat ${longText("shared")} ${longText(end)}`;
    const saved = [
      ...command("call_old", long("old"), "old", 1, 2),
      later,
      ...command("call_1", long("A"), "A-out", 380, 398),
      ...command("call_2", "git status", "B-out", 399, 400),
    ];
    const replay = [
      ...command("exec-B", "/bin/zsh -lc 'git status'", "B-out", 399, 400),
      ...command("exec-A", `/bin/zsh -lc '${long("A")}'`, "A-out", 380, 398),
      ...command("exec-C", "git status", "C-out", 415, 416),
    ];
    const outcomes = [];
    for (const trim of [false, true]) {
      const session = await load(saved, trim);
      for (const row of replay) session.detail.applyStreamMessage(row);
      // A replaced window forgets which rows were paired.
      session.detail.applyFullTailReconciliation(
        await session.detail.loadDetail(WINDOW),
      );
      for (const row of replay) session.detail.applyStreamMessage(row);
      expect(session.trimmed()).toEqual(
        trim ? ["call_old", "call_old-result"] : [],
      );
      outcomes.push(session.ids());
      expect(session.row("exec-C-result")?.message?.content).toMatchObject([
        { content: longText("C-out") },
      ]);
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[0]).toEqual([
      ...["ask", "call_old", "call_old-result", "later"],
      ...["call_1", "call_1-result", "call_2", "call_2-result"],
      ...["exec-C", "exec-C-result"],
    ]);
  });

  it("keeps another run of a settled command, before and after hydration", async () => {
    // Started seconds apart in one turn; the second one ran on for minutes.
    const session = await load(
      [
        ...command("call_1", "make check", "saved", 1, 2),
        later,
        reply("last", 400),
      ],
      true,
    );
    expect(session.trimmed()).toEqual(["call_1-result"]);
    const live = command("exec-2", "make check", "live", 4, 401);
    for (const row of live) session.detail.applyStreamMessage(row);
    const pending = session.detail.hydration.hydrate(["call_1-result"]);
    await flush();
    session.server.hydrations[0]?.answer();
    expect(await pending).toBe(true);
    for (const row of live) session.detail.applyStreamMessage(row);

    expect(session.ids()).toHaveLength(7);
    for (const [id, output] of [
      ["call_1-result", "saved"],
      ["exec-2-result", "live"],
    ] as const)
      expect(session.row(id)?.message?.content).toMatchObject([
        { content: longText(output) },
      ]);
  });

  describe("replayed while the first window was read for minutes", () => {
    const replayed = (rows: Message[]) =>
      rows.map((row) => ({ ...row, isReplay: true }));
    const outputOf = (row: Message | undefined) => row?.message?.content;
    const long = (end: string) =>
      `make && cat ${longText("shared")} ${longText(end)}`;
    // The view opens at 100 s. The read is answered after 230 s, when the turn
    // has gone on, so the live edge begins at 110 s.
    const goingOn = [
      reply("later", 105),
      reply("edge", 109),
      reply("last", 230),
    ];

    it.each([
      ["a short command", "git status"],
      ["a command cut by trimming", long("A")],
    ])("shows %s once", async (_, text) => {
      const saved = [
        ...command("call_old", long("old"), "old", 1, 2),
        ...command("call_1", text, "out", 70, 75),
        ...goingOn,
      ];
      const session = await load(
        saved,
        true,
        replayed(
          command("exec-1", `/bin/zsh -lc '${text}'`, "out", 70.1, 75.1),
        ),
      );
      expect(session.ids()).toEqual([
        ...["ask", "call_old", "call_old-result", "call_1", "call_1-result"],
        ...["later", "edge", "last"],
      ]);
      expect(session.trimmed()).toEqual(["call_old", "call_old-result"]);
      expect(outputOf(session.row("call_1-result"))).toMatchObject([
        { tool_use_id: "call_1", content: longText("out") },
      ]);
    });

    it("pairs each replayed run of one command with its own saved copy", async () => {
      // Only the later run was still in the stream's replay buffer, although
      // the first one was started within the time copies may be apart.
      const saved = [
        ...command("call_1", "git status", "first", 66, 69),
        ...command("call_2", "git status", "second", 71, 74),
        ...goingOn,
      ];
      const session = await load(
        saved,
        true,
        replayed(command("exec-2", "git status", "second", 71, 74)),
      );
      expect(session.ids()).toEqual(["ask", ...saved.map(getMessageId)]);
      expect(session.trimmed()).toEqual(["call_1-result"]);
      expect(outputOf(session.row("call_2-result"))).toMatchObject([
        { content: longText("second") },
      ]);
    });

    it("tells a short run from a longer one that overlapped it", async () => {
      const saved = [
        ...command("call_slow", "make check", "slow", 66, 90),
        ...command("call_fast", "make check", "fast", 71, 74),
        ...goingOn,
      ];
      const session = await load(
        saved,
        true,
        replayed(command("exec-fast", "make check", "fast", 71, 74)),
      );
      expect(session.trimmed()).toEqual(["call_slow-result"]);
      expect(outputOf(session.row("call_fast-result"))).toMatchObject([
        { content: longText("fast") },
      ]);
    });

    it("keeps apart what only looks alike", async () => {
      const saved = [
        ...command("call_1", long("A"), "A-out", 70, 75),
        ...goingOn,
      ];
      const session = await load(
        saved,
        true,
        replayed([
          ...command("exec-other", "make check", "other", 70, 75),
          // The same command, started after the saved one had ended.
          ...command("exec-again", long("A"), "again", 78, 79),
        ]),
      );
      expect(session.trimmed()).toEqual(["call_1", "call_1-result"]);
      expect(session.ids()).toEqual(
        expect.arrayContaining(["exec-other-result", "exec-again-result"]),
      );
    });

    // One command run twice: [saved start, live start, end] of each run.
    const twoRuns = {
      "the second was saved after a slow start of the first": [
        [70, 73.3, 76],
        [74, 74.2, 78],
      ],
      "they started almost together": [
        [70, 70.06, 75],
        [70.1, 70.16, 75.1],
      ],
      // The lag of a native capture: each start is nearer to the other run.
      "both were saved before either started": [
        [70, 70.186, 75],
        [70.1, 70.286, 75.1],
      ],
    } as const;
    it.each(
      Object.entries(twoRuns).flatMap(([name, runs]) =>
        [false, true].map((reversed) => ({ name, runs, reversed })),
      ),
    )(
      "gives each run its own output when $name (reversed: $reversed)",
      async ({ runs: [a, b], reversed }) => {
        const saved = [
          ...command("call_A", "make check", "A-out", a[0], a[2]),
          ...command("call_B", "make check", "B-out", b[0], b[2]),
        ].sort((x, y) =>
          String(x.timestamp).localeCompare(String(y.timestamp)),
        );
        const live = [
          command("exec-A", "make check", "A-out", a[1], a[2] + 0.001),
          command("exec-B", "make check", "B-out", b[1], b[2] + 0.001),
        ];
        if (reversed) live.reverse();
        const session = await load(
          [...saved, ...goingOn],
          true,
          replayed(live.flat()),
        );
        expect(session.ids()).toEqual([
          "ask",
          ...saved.map(getMessageId),
          "later",
          "edge",
          "last",
        ]);
        expect(session.trimmed()).toEqual([]);
        for (const run of ["A", "B"])
          expect(outputOf(session.row(`call_${run}-result`))).toMatchObject([
            { tool_use_id: `call_${run}`, content: longText(`${run}-out`) },
          ]);
      },
    );

    // Runs whose recorded times do not say which is which:
    // [saved start, live start, saved end, live end].
    const unclearRuns = {
      "Codex saved both results 1 ms apart": [
        [70, 70.186, 80, 80],
        [70.1, 70.286, 80.001, 72],
      ],
      "Codex saved both results at once": [
        [70, 70.186, 75, 75],
        [70.1, 70.286, 75, 74.9],
      ],
      "the server handled both ends as late as the runs were apart": [
        [70, 70.186, 75, 75.1],
        [70.1, 70.286, 75.1, 75.2],
      ],
      "the first started too long after it was saved to be its copy": [
        [59, 70.186, 75, 75],
        [70.1, 70.286, 75, 75],
      ],
    } as const;
    const arrivals = {
      "one after the other": [0, 1, 2, 3],
      reversed: [2, 3, 0, 1],
      interleaved: [0, 2, 1, 3],
    };
    /** Only the output of the first run is long enough to be trimmed. */
    const withShortB = (rows: Message[]) =>
      rows.map((row) =>
        JSON.parse(
          JSON.stringify(row).replace(longText("B-out"), "short B-out"),
        ),
      ) as Message[];
    it.each([
      ...Object.entries(unclearRuns).flatMap(([name, runs]) =>
        Object.entries(arrivals).map(([order, at]) => ({
          name,
          runs,
          order,
          at,
          shortB: false,
        })),
      ),
      ...Object.entries(arrivals).map(([order, at]) => ({
        name: "only the first was trimmed",
        runs: [
          [70, 70.186, 75, 75],
          [70.1, 70.286, 75.1, 75.1],
        ] as const,
        order,
        at,
        shortB: true,
      })),
    ])(
      "never shows one run's output as another's when $name ($order)",
      async ({ runs: [a, b], at, shortB }) => {
        const size = shortB ? withShortB : (rows: Message[]) => rows;
        const saved = size([
          ...command("call_A", "make check", "A-out", a[0], a[2]),
          ...command("call_B", "make check", "B-out", b[0], b[2]),
        ]).sort((x, y) =>
          String(x.timestamp).localeCompare(String(y.timestamp)),
        );
        const live = size([
          ...command("exec-A", "make check", "A-out", a[1], a[3]),
          ...command("exec-B", "make check", "B-out", b[1], b[3]),
        ]);
        const session = await load(
          [...saved, ...goingOn],
          true,
          replayed(at.map((index) => live[index] as Message)),
        );
        const pending = session.detail.hydration.hydrateLoaded();
        await flush();
        session.server.hydrations[0]?.answer();
        expect(await pending).toBe(true);

        const output = { A: "A-out-399", B: shortB ? "short B" : "B-out-399" };
        const shown = session.ids().filter((id) => id.endsWith("-result"));
        expect(shown).toEqual(
          expect.arrayContaining(["call_A-result", "call_B-result"]),
        );
        for (const id of shown)
          expect(JSON.stringify(outputOf(session.row(id))), id).toContain(
            output[id.includes("A") ? "A" : "B"],
          );
        if (!shortB)
          expect(shown).toEqual(
            expect.arrayContaining(["exec-A-result", "exec-B-result"]),
          );
      },
    );

    it.each(["before", "during", "after"])(
      "pairs a copy that arrives %s hydration",
      async (arrival) => {
        const saved = [
          ...command("call_1", long("A"), "out", 70, 75),
          ...goingOn,
        ];
        const session = await load(saved, true);
        const replay = () => {
          for (const row of replayed(
            command("exec-1", `/bin/zsh -lc '${long("A")}'`, "out", 70, 75),
          ))
            session.detail.applyStreamMessage(row);
        };
        if (arrival === "before") replay();
        const pending = session.detail.hydration.hydrate([
          "call_1",
          "call_1-result",
        ]);
        await flush();
        if (arrival === "during") replay();
        session.server.hydrations[0]?.answer();
        expect(await pending).toBe(true);
        if (arrival === "after") replay();

        expect(session.server.hydrations).toHaveLength(
          arrival === "before" ? 0 : 1,
        );
        expect(session.ids()).toEqual(["ask", ...saved.map(getMessageId)]);
        expect(session.trimmed()).toEqual([]);
        expect(outputOf(session.row("call_1-result"))).toMatchObject([
          { tool_use_id: "call_1", content: longText("out") },
        ]);
      },
    );
  });
});
