import { describe, expect, it } from "vitest";
import {
  CAPABILITY_ID_ALLOCATIONS,
  CAPABILITY_ID_ENCODING_VERSION,
  DEVICE_BRIDGE_CAPABILITY,
  DEVICE_BRIDGE_UPDATE_CAPABILITY,
  PROJECT_SESSION_DEFAULTS_CAPABILITY,
  PROVIDER_HOST_CONTROL_CAPABILITY,
  PUBLIC_SHARE_MANAGEMENT_FREEZE_CAPABILITY,
  PUBLIC_SHARE_SESSION_CHUNKS_CAPABILITY,
  VOICE_INPUT_CAPABILITY,
  encodeVersionedServerCapabilities,
  hasServerCapabilityAdvertisement,
  negotiateServerCapabilityEncoding,
  serverHasCapability,
  getSessionTextCreationCapability,
} from "../src/index.js";

describe("server capability advertisements", () => {
  it("allocates every permanent ID and name once", () => {
    const allocations = Object.values(CAPABILITY_ID_ALLOCATIONS);
    expect(new Set(allocations.map(({ id }) => id)).size).toBe(
      allocations.length,
    );
    expect(new Set(allocations.map(({ name }) => name)).size).toBe(
      allocations.length,
    );
  });

  it("does not infer full admission from older text or attachment contracts", () => {
    const name = CAPABILITY_ID_ALLOCATIONS.sessionCreationAdmission.name;
    for (const current of [
      "0.8.0",
      "0.8.1",
      "0.9.0",
      "0.9.1",
      "0.9.2",
      "0.10.0",
      "0.10.1",
      "0.10.2",
      "0.11.0",
      "0.11.1",
    ])
      expect(serverHasCapability({ current }, name)).toBe(false);
    expect(
      serverHasCapability(
        {
          capabilities: [
            "session-creation-claude-text",
            "session-creation-staged-attachments",
          ],
        },
        name,
      ),
    ).toBe(false);
    expect(serverHasCapability({ capabilities: [name] }, name)).toBe(true);
  });
  it("keeps attachment acceptance independent of text support across the creation release corpus", () => {
    const name = CAPABILITY_ID_ALLOCATIONS.stagedSessionCreation.name;
    for (const current of [
      "0.8.0",
      "0.8.1",
      "0.9.0",
      "0.9.1",
      "0.9.2",
      "0.10.0",
      "0.10.1",
      "0.10.2",
      "0.11.0",
      "99.0.0",
    ]) {
      const text = [
        CAPABILITY_ID_ALLOCATIONS.claudeTextCreation.name,
        CAPABILITY_ID_ALLOCATIONS.codexTextCreation.name,
      ];
      expect(
        serverHasCapability(
          { current, ...encodeVersionedServerCapabilities(text, current) },
          name,
        ),
      ).toBe(false);
      expect(
        serverHasCapability(
          {
            current,
            ...encodeVersionedServerCapabilities([...text, name], current),
          },
          name,
        ),
      ).toBe(true);
    }
  });

  it("requires the Pi-specific text creation bit across supported releases", () => {
    const name = getSessionTextCreationCapability("pi")!.name;
    expect(name).toBe(CAPABILITY_ID_ALLOCATIONS.piTextCreation.name);
    expect(getSessionTextCreationCapability("unqualified")).toBeUndefined();
    for (const current of ["0.8.0", "0.9.0", "0.10.0", "0.11.0", "99.0.0"]) {
      expect(serverHasCapability({ current }, name)).toBe(false);
      expect(
        serverHasCapability(
          {
            current,
            ...encodeVersionedServerCapabilities(
              [
                CAPABILITY_ID_ALLOCATIONS.codexTextCreation.name,
                CAPABILITY_ID_ALLOCATIONS.claudeTextCreation.name,
              ],
              current,
            ),
          },
          name,
        ),
      ).toBe(false);
      expect(
        serverHasCapability(
          { current, ...encodeVersionedServerCapabilities([name], current) },
          name,
        ),
      ).toBe(true);
    }
  });

  it("requires the OpenCode-specific text creation bit across supported releases", () => {
    const name = getSessionTextCreationCapability("opencode")!.name;
    expect(name).toBe(CAPABILITY_ID_ALLOCATIONS.opencodeTextCreation.name);
    expect(getSessionTextCreationCapability("unqualified")).toBeUndefined();
    for (const current of ["0.8.0", "0.9.0", "0.10.0", "0.11.0", "99.0.0"]) {
      expect(serverHasCapability({ current }, name)).toBe(false);
      expect(
        serverHasCapability(
          {
            current,
            ...encodeVersionedServerCapabilities(
              [
                CAPABILITY_ID_ALLOCATIONS.codexTextCreation.name,
                CAPABILITY_ID_ALLOCATIONS.claudeTextCreation.name,
              ],
              current,
            ),
          },
          name,
        ),
      ).toBe(false);
      expect(
        serverHasCapability(
          { current, ...encodeVersionedServerCapabilities([name], current) },
          name,
        ),
      ).toBe(true);
    }
  });

  it("requires separate explicit router recovery support, including on an older router-capable server", () => {
    const base = CAPABILITY_ID_ALLOCATIONS.agentAuthRouter.name;
    const recovery = CAPABILITY_ID_ALLOCATIONS.agentAuthRouterRecovery.name;
    for (const current of ["0.9.0", "0.9.1", "0.9.2", "0.9.4"]) {
      expect(
        serverHasCapability(
          { current, ...encodeVersionedServerCapabilities([base], current) },
          recovery,
        ),
      ).toBe(false);
      expect(
        serverHasCapability(
          {
            current,
            ...encodeVersionedServerCapabilities([base, recovery], current),
          },
          recovery,
        ),
      ).toBe(true);
    }
  });
  it("distinguishes absent legacy advertisements from empty ID sets", () => {
    expect(hasServerCapabilityAdvertisement({ current: "0.7.0" })).toBe(false);
    expect(
      hasServerCapabilityAdvertisement({
        capabilityEncoding: CAPABILITY_ID_ENCODING_VERSION,
        capabilityBits: [],
      }),
    ).toBe(true);
  });

  it("infers monotonic capabilities from the server release", () => {
    expect(
      serverHasCapability(
        { current: "0.7.1" },
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ),
    ).toBe(true);
    expect(
      serverHasCapability(
        { current: "0.7.1-3-gabcdef" },
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ),
    ).toBe(true);
    expect(
      serverHasCapability(
        { current: "0.7.1-beta.1" },
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ),
    ).toBe(false);
    expect(
      serverHasCapability(
        { current: "0.7.0" },
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ),
    ).toBe(false);
  });

  it("lets a negative bit override an otherwise implied capability", () => {
    const deniedCapabilityBits = [
      [0, 2 ** CAPABILITY_ID_ALLOCATIONS.projectSessionDefaults.id],
    ] as const;

    expect(
      serverHasCapability(
        {
          current: "0.7.1",
          capabilities: [PROJECT_SESSION_DEFAULTS_CAPABILITY],
          deniedCapabilityBits,
        },
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ),
    ).toBe(false);
    expect(
      serverHasCapability(
        {
          current: "0.7.1",
          deniedCapabilityBits: [[31, 2 ** 7]],
        },
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ),
    ).toBe(true);
  });

  it("encodes optional capability presence in sparse 32-bit words", () => {
    const { capabilityBits } = encodeVersionedServerCapabilities(
      [
        VOICE_INPUT_CAPABILITY,
        DEVICE_BRIDGE_UPDATE_CAPABILITY,
        VOICE_INPUT_CAPABILITY,
      ],
      "99.0.0",
    );
    const source = { current: "99.0.0", capabilityBits };

    expect(capabilityBits).toEqual([[0, 17]]);
    expect(serverHasCapability(source, VOICE_INPUT_CAPABILITY)).toBe(true);
    expect(serverHasCapability(source, DEVICE_BRIDGE_UPDATE_CAPABILITY)).toBe(
      true,
    );
    expect(serverHasCapability(source, DEVICE_BRIDGE_CAPABILITY)).toBe(false);
  });

  it("keeps provider-host control optional at its permanent id", () => {
    const { capabilityBits } = encodeVersionedServerCapabilities(
      [PROVIDER_HOST_CONTROL_CAPABILITY],
      "0.7.1",
    );
    expect(capabilityBits).toEqual([
      [0, 2 ** CAPABILITY_ID_ALLOCATIONS.providerHostControl.id],
    ]);
    expect(
      serverHasCapability(
        { current: "0.7.1", capabilityBits },
        PROVIDER_HOST_CONTROL_CAPABILITY,
      ),
    ).toBe(true);
    expect(
      serverHasCapability(
        { current: "0.7.1", capabilityBits: [] },
        PROVIDER_HOST_CONTROL_CAPABILITY,
      ),
    ).toBe(false);
  });

  it("encodes source-ahead capabilities by permanent ID", () => {
    const capabilities = [
      PROJECT_SESSION_DEFAULTS_CAPABILITY,
      VOICE_INPUT_CAPABILITY,
    ];

    expect(encodeVersionedServerCapabilities(capabilities, "0.7.1")).toEqual({
      capabilityEncoding: CAPABILITY_ID_ENCODING_VERSION,
      capabilityBits: [[0, 1]],
    });

    const sourceAdvertisement = encodeVersionedServerCapabilities(
      capabilities,
      "0.7.0-741-gabcdef",
    );
    expect(sourceAdvertisement).toEqual({
      capabilityEncoding: CAPABILITY_ID_ENCODING_VERSION,
      capabilityBits: [
        [0, 2 ** CAPABILITY_ID_ALLOCATIONS.projectSessionDefaults.id + 1],
      ],
    });
    expect(
      serverHasCapability(
        { current: "0.7.0-741-gabcdef", ...sourceAdvertisement },
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ),
    ).toBe(true);
  });

  it("encodes selective share freeze in the second capability word", () => {
    const advertisement = encodeVersionedServerCapabilities(
      [PUBLIC_SHARE_MANAGEMENT_FREEZE_CAPABILITY],
      "0.7.0-741-gabcdef",
    );

    expect(advertisement).toEqual({
      capabilityEncoding: CAPABILITY_ID_ENCODING_VERSION,
      capabilityBits: [[1, 1]],
    });
    expect(
      serverHasCapability(
        { current: "0.7.0-741-gabcdef", ...advertisement },
        PUBLIC_SHARE_MANAGEMENT_FREEZE_CAPABILITY,
      ),
    ).toBe(true);
  });

  it("encodes withdrawals only when the release would imply support", () => {
    expect(
      encodeVersionedServerCapabilities([], "0.7.1", [
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ]),
    ).toEqual({
      capabilityEncoding: CAPABILITY_ID_ENCODING_VERSION,
      capabilityBits: [],
      deniedCapabilityBits: [
        [0, 2 ** CAPABILITY_ID_ALLOCATIONS.projectSessionDefaults.id],
      ],
    });
    expect(
      encodeVersionedServerCapabilities([], "0.7.0-741-gabcdef", [
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ]),
    ).toEqual({
      capabilityEncoding: CAPABILITY_ID_ENCODING_VERSION,
      capabilityBits: [],
    });
    expect(() =>
      encodeVersionedServerCapabilities([], "0.7.1", [VOICE_INPUT_CAPABILITY]),
    ).toThrow("Only version-implied server capabilities can be denied");
  });

  it("chooses the newest mutually supported capability encoding", () => {
    expect(negotiateServerCapabilityEncoding(undefined, "0.7.1")).toBeNull();
    expect(negotiateServerCapabilityEncoding("0.7.0", "0.7.1")).toBeNull();
    expect(negotiateServerCapabilityEncoding("0.7.1-beta.1", "0.7.1")).toBe(
      CAPABILITY_ID_ENCODING_VERSION,
    );
    expect(
      negotiateServerCapabilityEncoding(
        "0.7.0-741-gabcdef",
        "0.7.0-750-g1234567",
      ),
    ).toBe(CAPABILITY_ID_ENCODING_VERSION);
    expect(negotiateServerCapabilityEncoding("99.0.0", "0.7.1")).toBe(
      CAPABILITY_ID_ENCODING_VERSION,
    );
  });

  it("keeps legacy and scoped capability-name checks", () => {
    expect(
      serverHasCapability(
        { capabilities: [PUBLIC_SHARE_SESSION_CHUNKS_CAPABILITY] },
        PUBLIC_SHARE_SESSION_CHUNKS_CAPABILITY,
      ),
    ).toBe(true);
    expect(
      serverHasCapability(
        {
          current: "0.7.0-741-gabcdef",
          capabilities: [PROJECT_SESSION_DEFAULTS_CAPABILITY],
        },
        PROJECT_SESSION_DEFAULTS_CAPABILITY,
      ),
    ).toBe(true);
  });
});
