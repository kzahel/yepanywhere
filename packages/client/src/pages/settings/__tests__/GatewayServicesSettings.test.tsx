// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  SERVER_CAPABILITIES,
  parseGatewayServices,
  type GatewayService,
} from "@yep-anywhere/shared";
import { useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, type VersionInfo } from "../../../api/client";
import type { ServerSettings } from "../../../api/serverSettingsClient";
import { GatewayServicesSettings } from "../GatewayServicesSettings";

/**
 * A settings store that behaves like useServerSettings: a save's answer
 * replaces the settings everyone renders and only then resolves the save.
 * Each save waits until the test answers it, so typing can happen while one
 * is in flight. An answer reads the write as the server does, from its real
 * serialized body, and fails the save when the server would reject the list.
 */
const { store, versionState } = vi.hoisted(() => ({
  versionState: { version: null as Partial<VersionInfo> | null },
  store: {
    settings: {} as ServerSettings,
    listeners: new Set<() => void>(),
    pending: [] as Array<{
      updates: Partial<ServerSettings>;
      answer: (
        normalize?: (settings: ServerSettings) => ServerSettings,
      ) => void;
    }>,
  },
}));

function publish(settings: ServerSettings) {
  store.settings = settings;
  for (const listener of store.listeners) listener();
}

vi.mock("../../../hooks/useServerSettings", async (importActual) => {
  const { serializeServerSettingsUpdate } =
    await importActual<typeof import("../../../hooks/useServerSettings")>();
  return {
    useServerSettings: () => ({
      settings: useSyncExternalStore(
        (listener) => {
          store.listeners.add(listener);
          return () => store.listeners.delete(listener);
        },
        () => store.settings,
      ),
      isLoading: false,
      error: null,
      updateSetting: vi.fn(),
      updateSettings: (updates: Partial<ServerSettings>) =>
        new Promise<ServerSettings>((resolve, reject) => {
          store.pending.push({
            updates,
            answer: (normalize = (settings) => settings) => {
              const body = JSON.parse(serializeServerSettingsUpdate(updates));
              const gatewayServices = parseGatewayServices(
                body.gatewayServices,
              );
              if (!gatewayServices) {
                reject(new Error("gatewayServices rejected"));
                return;
              }
              const accepted = normalize({
                ...store.settings,
                ...updates,
                gatewayServices,
              });
              publish(accepted);
              resolve(accepted);
            },
          });
        }),
      refetch: vi.fn(),
    }),
  };
});

vi.mock("../../../hooks/useVersion", () => ({
  useVersion: () => ({ version: versionState.version }),
}));

vi.mock("../../../i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const vllm: GatewayService = {
  id: "vllm",
  label: "",
  shortName: "",
  url: "http://127.0.0.1:8001",
  enabled: true,
  autoStop: false,
  autoStopAfterSeconds: 300,
  codexEnabled: false,
  codexWireApi: "responses",
};

/** Type one character at a time, as a keyboard does. */
function typeSequentially(input: HTMLElement, text: string) {
  for (const character of text) {
    const current = (input as HTMLInputElement).value;
    fireEvent.change(input, { target: { value: current + character } });
  }
}

async function answerNextSave(
  normalize?: (settings: ServerSettings) => ServerSettings,
) {
  const next = store.pending.shift();
  expect(next).toBeDefined();
  await act(async () => {
    next!.answer(normalize);
  });
}

describe("GatewayServicesSettings saving", () => {
  const reloadProviders = vi.fn(async () => {});

  beforeEach(() => {
    store.listeners.clear();
    store.pending = [];
    versionState.version = {
      current: "0.15.1",
      capabilities: [
        SERVER_CAPABILITIES.claudeGatewayServices.name,
        SERVER_CAPABILITIES.gatewayServiceApiKey.name,
        SERVER_CAPABILITIES.gatewayServiceSupportsVision.name,
      ],
    };
    store.settings = {
      serviceWorkerEnabled: true,
      persistRemoteSessionsToDisk: false,
      gatewayServices: [vllm],
      defaultGatewayServiceId: "vllm",
    };
    reloadProviders.mockClear();
  });

  it("keeps what is typed in the next field while the last field saves", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

    const shortName = screen.getByRole("textbox", {
      name: "providersGatewayServiceShortNameLabel",
    });
    typeSequentially(shortName, "gpu");
    fireEvent.blur(shortName);
    expect(store.pending).toHaveLength(1);

    // Tab on and keep typing while that save is still out.
    const context = screen.getByRole("spinbutton", {
      name: "providersGatewayServiceContextLabel",
    });
    typeSequentially(context, "252");
    fireEvent.blur(context);
    // The second save waits for the first instead of racing it.
    expect(store.pending).toHaveLength(1);

    await answerNextSave();

    expect(shortName).toHaveProperty("value", "gpu");
    expect(context).toHaveProperty("value", "252");

    // Then the waiting save sends the draft as it stands, both fields in it.
    expect(store.pending).toHaveLength(1);
    expect(store.pending[0]!.updates.gatewayServices).toEqual([
      expect.objectContaining({ shortName: "gpu", contextWindowTokens: 252 }),
    ]);
    await answerNextSave();

    expect(context).toHaveProperty("value", "252");
    expect(store.pending).toHaveLength(0);
    expect(reloadProviders).toHaveBeenCalledTimes(2);
    expect(screen.getByText("providersGatewayServiceAutoSaved")).toBeTruthy();
  });

  it("keeps typing into the saved entry itself while its save is out", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

    const shortName = screen.getByRole("textbox", {
      name: "providersGatewayServiceShortNameLabel",
    });
    typeSequentially(shortName, "gp");
    fireEvent.blur(shortName);
    fireEvent.focus(shortName);
    typeSequentially(shortName, "u");

    await answerNextSave();

    expect(shortName).toHaveProperty("value", "gpu");
    expect(screen.getByText("providersGatewayServicePendingBlur")).toBeTruthy();
  });

  it("shows the saved copy of an entry nobody has changed since sending", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

    const url = screen.getByRole("textbox", {
      name: "providersGatewayServiceUrlLabel",
    });
    fireEvent.change(url, { target: { value: "http://127.0.0.1:8002/" } });
    fireEvent.blur(url);

    // The server stores the endpoint without its trailing slash.
    await answerNextSave((settings) => ({
      ...settings,
      gatewayServices: settings.gatewayServices?.map((service) => ({
        ...service,
        url: service.url.replace(/\/$/u, ""),
      })),
    }));

    expect(url).toHaveProperty("value", "http://127.0.0.1:8002");
    expect(screen.getByText("providersGatewayServiceAutoSaved")).toBeTruthy();
  });

  it("saves an added service only once its endpoint has been entered", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

    fireEvent.click(
      screen.getByRole("button", { name: "providersGatewayServiceAdd" }),
    );
    const url = screen.getAllByRole("textbox", {
      name: "providersGatewayServiceUrlLabel",
    })[1]!;
    expect(url).toHaveProperty("value", "");
    expect(store.pending).toHaveLength(0);

    // Operating the new entry, or another one, does not publish it yet.
    fireEvent.click(
      screen.getAllByRole("checkbox", {
        name: "providersGatewayServiceCodex",
      })[1]!,
    );
    expect(store.pending).toHaveLength(0);
    const shortName = screen.getAllByRole("textbox", {
      name: "providersGatewayServiceShortNameLabel",
    })[0]!;
    typeSequentially(shortName, "gpu");
    fireEvent.blur(shortName);
    expect(store.pending).toHaveLength(1);
    expect(store.pending[0]!.updates.gatewayServices).toEqual([
      expect.objectContaining({ id: "vllm", shortName: "gpu" }),
    ]);
    await answerNextSave();
    fireEvent.blur(url);
    expect(store.pending).toHaveLength(0);

    fireEvent.change(url, { target: { value: "http://127.0.0.1:9000" } });
    fireEvent.blur(url);

    expect(store.pending).toHaveLength(1);
    expect(store.pending[0]!.updates.gatewayServices).toEqual([
      expect.objectContaining({ id: "vllm" }),
      expect.objectContaining({
        id: "127-0-0-1-9000",
        url: "http://127.0.0.1:9000",
        codexEnabled: false,
      }),
    ]);
    await answerNextSave();
    expect(screen.getByText("providersGatewayServiceAutoSaved")).toBeTruthy();
  });

  it("keeps an added service out of saves while its endpoint is unusable", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
    fireEvent.click(
      screen.getByRole("button", { name: "providersGatewayServiceAdd" }),
    );
    const url = screen.getAllByRole("textbox", {
      name: "providersGatewayServiceUrlLabel",
    })[1]!;
    typeSequentially(url, "http");
    fireEvent.blur(url);
    expect(store.pending).toEqual([]);

    typeSequentially(url, "://127.0.0.1:9000");
    fireEvent.blur(url);
    expect(
      store.pending[0]!.updates.gatewayServices!.map(({ id }) => id),
    ).toEqual(["vllm", "127-0-0-1-9000"]);
  });

  it("drops an added service removed before its endpoint was entered", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

    fireEvent.click(
      screen.getByRole("button", { name: "providersGatewayServiceAdd" }),
    );
    const id = screen.getAllByRole("textbox", {
      name: "providersGatewayServiceIdAria",
    })[1]!;
    fireEvent.change(id, { target: { value: "spare" } });
    fireEvent.blur(id);
    fireEvent.click(
      screen.getAllByRole("button", {
        name: "providersGatewayServiceRemove",
      })[1]!,
    );

    expect(store.pending).toHaveLength(0);
    expect(
      screen.getAllByRole("textbox", {
        name: "providersGatewayServiceUrlLabel",
      }),
    ).toHaveLength(1);
    expect(screen.getByText("providersGatewayServiceAutoSaved")).toBeTruthy();
  });

  it("saves each vision choice without losing typing in progress", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

    const vision = screen.getByRole("combobox", {
      name: "providersGatewayServiceVisionLabel",
    });
    const output = screen.getByRole("spinbutton", {
      name: "providersGatewayServiceOutputLabel",
    });
    expect(vision).toHaveProperty("value", "inherit");

    // "No" overrides a catalog that says yes, so it is distinct from unset.
    fireEvent.change(vision, { target: { value: "off" } });
    expect(store.pending[0]!.updates.gatewayServices).toEqual([
      { ...vllm, supportsVision: false },
    ]);
    typeSequentially(output, "65536");
    await answerNextSave();
    expect(vision).toHaveProperty("value", "off");
    expect(output).toHaveProperty("value", "65536");

    fireEvent.change(vision, { target: { value: "on" } });
    expect(store.pending[0]!.updates.gatewayServices).toEqual([
      { ...vllm, supportsVision: true, maxOutputTokens: 65536 },
    ]);
    await answerNextSave();

    fireEvent.change(vision, { target: { value: "inherit" } });
    expect(
      store.pending[0]!.updates.gatewayServices![0]!.supportsVision,
    ).toBeUndefined();
    await answerNextSave();
    expect(vision).toHaveProperty("value", "inherit");
  });

  it.each([
    [
      "a server without the capability",
      {
        current: "0.15.1",
        capabilities: [SERVER_CAPABILITIES.claudeGatewayServices.name],
      },
    ],
    ["a version not loaded yet", null],
  ])(
    "offers and writes no vision choice or API key for %s",
    async (_, version) => {
      versionState.version = version;
      render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

      expect(
        screen.queryByRole("combobox", {
          name: "providersGatewayServiceVisionLabel",
        }),
      ).toBeNull();
      expect(
        screen.queryByLabelText("providersGatewayServiceApiKeyLabel"),
      ).toBeNull();

      const output = screen.getByRole("spinbutton", {
        name: "providersGatewayServiceOutputLabel",
      });
      typeSequentially(output, "65536");
      fireEvent.blur(output);
      const sent = store.pending[0]!.updates.gatewayServices!;
      expect(sent).toEqual([{ ...vllm, maxOutputTokens: 65536 }]);
      expect(sent[0]).not.toHaveProperty("supportsVision");
      expect(sent[0]).not.toHaveProperty("apiKey");
      await answerNextSave();
      expect(screen.getByText("providersGatewayServiceAutoSaved")).toBeTruthy();
    },
  );

  it("offers the vision choice from the release that introduced it", () => {
    versionState.version = {
      current: SERVER_CAPABILITIES.gatewayServiceSupportsVision.introducedIn,
      capabilities: [],
    };
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

    expect(
      screen.getByRole("combobox", {
        name: "providersGatewayServiceVisionLabel",
      }),
    ).toBeTruthy();
  });

  it("saves an API key when the field is left, and clears it when emptied", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
    const key = screen.getByLabelText("providersGatewayServiceApiKeyLabel");
    expect(key).toHaveProperty("type", "password");
    expect(key).toHaveProperty("autocomplete", "off");

    typeSequentially(key, "sk-one");
    expect(store.pending).toEqual([]);
    fireEvent.blur(key);
    expect(store.pending[0]!.updates.gatewayServices).toEqual([
      { ...vllm, apiKey: "sk-one" },
    ]);
    await answerNextSave();
    expect(key).toHaveProperty("value", "sk-one");

    fireEvent.change(key, { target: { value: "" } });
    fireEvent.blur(key);
    expect(store.pending[0]!.updates.gatewayServices![0]!.apiKey).toBe(
      undefined,
    );
    await answerNextSave();
    expect(key).toHaveProperty("value", "");
    expect(store.settings.gatewayServices).toEqual([vllm]);
    expect(screen.getByText("providersGatewayServiceAutoSaved")).toBeTruthy();
  });

  it("keeps the spaces in a key while it is typed and trims its ends on leaving", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
    const key = screen.getByLabelText("providersGatewayServiceApiKeyLabel");
    typeSequentially(key, " two words ");
    expect(key).toHaveProperty("value", " two words ");

    // A save started by another control must not reach into the field either.
    fireEvent.click(
      screen.getByRole("checkbox", { name: "providersGatewayServiceCodex" }),
    );
    expect(store.pending[0]!.updates.gatewayServices![0]!.apiKey).toBe(
      "two words",
    );
    await answerNextSave();
    expect(key).toHaveProperty("value", " two words ");

    fireEvent.blur(key);
    expect(key).toHaveProperty("value", "two words");
    expect(store.pending).toEqual([]);
  });

  describe("an API key and the URL it was entered for", () => {
    const keyed = { ...vllm, apiKey: "sk-one" };
    const other = "http://127.0.0.1:9000";
    const field = {
      url: () =>
        screen.getByRole("textbox", {
          name: "providersGatewayServiceUrlLabel",
        }),
      key: () => screen.getByLabelText("providersGatewayServiceApiKeyLabel"),
    };
    const sentService = () => store.pending[0]!.updates.gatewayServices![0]!;
    const retype = (input: HTMLElement, text: string) => {
      fireEvent.change(input, { target: { value: "" } });
      typeSequentially(input, text);
    };

    beforeEach(() => {
      store.settings = { ...store.settings, gatewayServices: [keyed] };
      render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
    });

    it("removes the key when the entry moves to another URL", async () => {
      retype(field.url(), other);
      fireEvent.blur(field.url());
      expect(field.key()).toHaveProperty("value", "");
      expect(sentService().url).toBe(other);
      expect(sentService().apiKey).toBeUndefined();
      await answerNextSave();
      expect(store.settings.gatewayServices).toEqual([{ ...vllm, url: other }]);

      typeSequentially(field.key(), "sk-two");
      fireEvent.blur(field.key());
      expect(sentService()).toMatchObject({ url: other, apiKey: "sk-two" });
    });

    it.each([
      ["the key's own URL", vllm.url, "sk-one"],
      ["a changed URL still being typed", other, undefined],
    ])("asks about effort and saves with %s", async (_, url, apiKey) => {
      const detect = vi
        .spyOn(api, "detectGatewayServiceEffort")
        .mockResolvedValue({ detected: false, reason: "unreachable" });
      try {
        retype(field.url(), url);
        await act(async () => {
          fireEvent.click(
            screen.getByRole("radio", {
              name: "providersGatewayServiceEffortModeStated",
            }),
          );
        });
        expect(detect).toHaveBeenCalledExactlyOnceWith(url, apiKey);
        // The answer saves the entry while the URL field is still focused.
        expect(sentService().url).toBe(url);
        expect(sentService().apiKey).toBe(apiKey);
      } finally {
        detect.mockRestore();
      }
    });

    it("keeps the key for another spelling of the same URL", () => {
      retype(field.url(), `${vllm.url}/`);
      fireEvent.blur(field.url());
      expect(field.key()).toHaveProperty("value", "sk-one");
      expect(sentService().apiKey).toBe("sk-one");
    });

    it("does not carry the key past a URL left unusable", () => {
      retype(field.url(), "http");
      fireEvent.blur(field.url());
      fireEvent.focus(field.key());
      fireEvent.blur(field.key());
      store.pending = [];
      retype(field.url(), other);
      fireEvent.blur(field.url());
      expect(field.key()).toHaveProperty("value", "");
    });
  });

  it("keeps a key typed before a new entry's URL", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
    fireEvent.click(
      screen.getByRole("button", { name: "providersGatewayServiceAdd" }),
    );
    const key = screen.getAllByLabelText(
      "providersGatewayServiceApiKeyLabel",
    )[1]!;
    typeSequentially(key, "sk-new");
    const url = screen.getAllByRole("textbox", {
      name: "providersGatewayServiceUrlLabel",
    })[1]!;
    typeSequentially(url, "http://127.0.0.1:9000");
    fireEvent.blur(url);
    expect(store.pending[0]!.updates.gatewayServices![1]).toMatchObject({
      url: "http://127.0.0.1:9000",
      apiKey: "sk-new",
    });
  });

  it("takes a list saved elsewhere when nothing here is unsaved", async () => {
    render(<GatewayServicesSettings reloadProviders={reloadProviders} />);

    act(() => {
      publish({
        ...store.settings,
        gatewayServices: [
          vllm,
          { ...vllm, id: "copilot", url: "http://127.0.0.1:4141" },
        ],
      });
    });

    expect(
      screen.getAllByRole("textbox", {
        name: "providersGatewayServiceUrlLabel",
      }),
    ).toHaveLength(2);
  });

  describe("renaming an entry", () => {
    const other = { ...vllm, id: "gpu", url: "http://127.0.0.1:9000" };
    const idFields = () =>
      screen.getAllByRole("textbox", {
        name: "providersGatewayServiceIdAria",
      }) as HTMLInputElement[];
    const isDefault = () =>
      screen
        .getAllByRole("radio", { name: "providersGatewayServiceDefault" })
        .map((radio) => (radio as HTMLInputElement).checked);

    /** Keys go to whatever holds focus, so losing it loses the rest. */
    const typeIntoFocused = (field: HTMLInputElement, text: string) => {
      for (const character of text) {
        const before = field.value;
        expect(document.activeElement).toBe(field);
        fireEvent.change(document.activeElement!, {
          target: { value: before + character },
        });
        expect(field.isConnected).toBe(true);
        expect(field.value).toBe(before + character);
      }
      expect(document.activeElement).toBe(field);
    };

    beforeEach(() => {
      store.settings = { ...store.settings, gatewayServices: [other, vllm] };
    });

    it.each([
      ["the default entry", "vllm", "gpu-2", [false, true]],
      ["another entry", "gpu", "gpu", [true, false]],
    ])(
      "keeps focus, open settings and the default while typing the id of %s",
      async (_, savedDefault, sentDefault, defaults) => {
        store.settings.defaultGatewayServiceId = savedDefault;
        render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
        const field = idFields()[1]!;
        const details = field.closest("fieldset")!.querySelector("details")!;
        details.open = true;
        field.focus();
        fireEvent.change(field, { target: { value: "" } });

        // The id reads the same as the other entry's on its way past "gpu".
        typeIntoFocused(field, "gpu");
        expect(isDefault()).toEqual(defaults);
        act(() => {
          publish({
            ...store.settings,
            gatewayServices: [{ ...other, label: "Elsewhere" }, vllm],
          });
        });
        typeIntoFocused(field, "-2");
        expect(isDefault()).toEqual(defaults);
        expect(store.pending).toEqual([]);

        act(() => field.blur());
        expect(store.pending).toHaveLength(1);
        expect(store.pending[0]!.updates).toEqual({
          gatewayServices: [
            { ...other, label: "Elsewhere" },
            { ...vllm, id: "gpu-2" },
          ],
          defaultGatewayServiceId: sentDefault,
        });
        await answerNextSave();

        expect(store.pending).toEqual([]);
        expect(idFields()[1]).toBe(field);
        expect(field.value).toBe("gpu-2");
        expect(field.closest("fieldset")!.querySelector("details")).toBe(
          details,
        );
        expect(details.open).toBe(true);
        expect(isDefault()).toEqual(defaults);
        expect(
          screen.getByText("providersGatewayServiceAutoSaved"),
        ).toBeTruthy();
      },
    );

    it("keeps typing the id while a save of its beginning is out", async () => {
      render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
      const field = idFields()[1]!;
      field.focus();
      typeIntoFocused(field, "-a");
      act(() => field.blur());
      act(() => field.focus());
      typeIntoFocused(field, "b");
      await answerNextSave();
      typeIntoFocused(field, "c");

      act(() => field.blur());
      expect(store.pending[0]!.updates).toEqual({
        gatewayServices: [other, { ...vllm, id: "vllm-abc" }],
        defaultGatewayServiceId: "vllm-abc",
      });
    });

    it("keeps an entry's field when another client renames it", () => {
      render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
      const field = idFields()[1]!;
      field.focus();
      act(() => {
        publish({
          ...store.settings,
          gatewayServices: [{ ...vllm, id: "renamed" }, other],
          defaultGatewayServiceId: "renamed",
        });
      });
      expect(idFields()[0]).toBe(field);
      expect(field.value).toBe("renamed");
      expect(isDefault()).toEqual([true, false]);
    });

    it("merges a list changed elsewhere into a rename being typed", async () => {
      const added = { ...vllm, id: "new", url: "http://127.0.0.1:7000" };
      render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
      const field = idFields()[1]!;
      field.focus();
      typeIntoFocused(field, "-a");
      act(() => {
        publish({
          ...store.settings,
          gatewayServices: [vllm, added],
          defaultGatewayServiceId: "new",
        });
      });
      typeIntoFocused(field, "b");
      expect(idFields().map(({ value }) => value)).toEqual(["vllm-ab", "new"]);
      expect(isDefault()).toEqual([false, true]);

      act(() => field.blur());
      expect(store.pending[0]!.updates).toEqual({
        gatewayServices: [{ ...vllm, id: "vllm-ab" }, added],
        defaultGatewayServiceId: "new",
      });
      await answerNextSave();
      expect(store.pending).toEqual([]);
      expect(screen.getByText("providersGatewayServiceAutoSaved")).toBeTruthy();
    });

    it.each(["URL", "API key", "removal"])(
      "discards detected effort after the entry's %s changed",
      async (change) => {
        type Detection = Awaited<
          ReturnType<typeof api.detectGatewayServiceEffort>
        >;
        let answer: (detection: Detection) => void = () => {};
        const detect = vi
          .spyOn(api, "detectGatewayServiceEffort")
          .mockReturnValue(
            new Promise((resolve) => {
              answer = resolve;
            }),
          );
        try {
          render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
          fireEvent.click(
            screen.getAllByRole("radio", {
              name: "providersGatewayServiceEffortModeStated",
            })[1]!,
          );
          if (change === "removal") {
            fireEvent.click(
              screen.getAllByRole("button", {
                name: "providersGatewayServiceRemove",
              })[1]!,
            );
            await answerNextSave();
          } else {
            typeSequentially(
              screen.getAllByLabelText(
                change === "URL"
                  ? "providersGatewayServiceUrlLabel"
                  : "providersGatewayServiceApiKeyLabel",
              )[1]!,
              "1",
            );
          }
          await act(async () => {
            answer({
              detected: true,
              levels: ["low"],
              modelId: "qwen",
              noThinking: false,
            });
          });
          expect(store.pending).toEqual([]);
          expect(
            screen.queryByText("providersGatewayServiceEffortDetecting"),
          ).toBeNull();
          expect(
            screen.queryByText("providersGatewayServiceEffortDetected"),
          ).toBeNull();
        } finally {
          detect.mockRestore();
        }
      },
    );

    it("gives detected effort to the entry asked, though renamed and moved", async () => {
      type Detection = Awaited<
        ReturnType<typeof api.detectGatewayServiceEffort>
      >;
      let answer: (detection: Detection) => void = () => {};
      const detect = vi
        .spyOn(api, "detectGatewayServiceEffort")
        .mockReturnValue(
          new Promise((resolve) => {
            answer = resolve;
          }),
        );
      try {
        render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
        fireEvent.click(
          screen.getAllByRole("radio", {
            name: "providersGatewayServiceEffortModeStated",
          })[1]!,
        );
        typeSequentially(idFields()[1]!, "-2");
        fireEvent.click(
          screen.getAllByRole("button", {
            name: "providersGatewayServiceMoveUp",
          })[1]!,
        );
        await answerNextSave();
        await act(async () => {
          answer({
            detected: true,
            levels: ["low"],
            modelId: "qwen",
            noThinking: false,
          });
        });
        expect(store.pending[0]!.updates.gatewayServices).toEqual([
          { ...vllm, id: "vllm-2", effortLevels: ["low"] },
          other,
        ]);
        expect(
          screen
            .getByText("providersGatewayServiceEffortDetected")
            .closest("fieldset"),
        ).toBe(idFields()[0]!.closest("fieldset"));
      } finally {
        detect.mockRestore();
      }
    });

    it("does not delete an externally saved service matching an unpublished local addition", async () => {
      render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
      fireEvent.click(
        screen.getByRole("button", { name: "providersGatewayServiceAdd" }),
      );
      const urlInputs = screen.getAllByLabelText(
        "providersGatewayServiceUrlLabel",
      ) as HTMLInputElement[];
      const addedUrl = urlInputs[2]!;
      const addedId = idFields()[2]!;
      fireEvent.change(addedId, { target: { value: "shared-id" } });
      fireEvent.change(addedUrl, {
        target: { value: "http://127.0.0.1:7777" },
      });

      const externalService = {
        ...vllm,
        id: "shared-id",
        url: "http://127.0.0.1:7777",
      };
      act(() => {
        publish({
          ...store.settings,
          gatewayServices: [other, vllm, externalService],
        });
      });

      fireEvent.change(addedUrl, { target: { value: "" } });
      act(() => addedUrl.blur());
      expect(store.pending).toEqual([]);
      expect(store.settings.gatewayServices).toEqual([
        other,
        vllm,
        externalService,
      ]);
    });

    it("ignores a stale older effort probe failure after a newer probe succeeded", async () => {
      type Detection = Awaited<
        ReturnType<typeof api.detectGatewayServiceEffort>
      >;
      const resolvers: Array<(detection: Detection) => void> = [];
      const detect = vi
        .spyOn(api, "detectGatewayServiceEffort")
        .mockImplementation(
          () =>
            new Promise((resolve) => {
              resolvers.push(resolve);
            }),
        );
      try {
        render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
        const statedRadio = screen.getAllByRole("radio", {
          name: "providersGatewayServiceEffortModeStated",
        })[1]!;
        fireEvent.click(statedRadio);
        fireEvent.click(statedRadio);
        expect(resolvers).toHaveLength(2);

        await act(async () => {
          resolvers[1]!({
            detected: true,
            levels: ["high"],
            modelId: "qwen",
            noThinking: false,
          });
        });
        expect(store.pending).toHaveLength(1);
        expect(store.pending[0]!.updates.gatewayServices?.[1]).toMatchObject({
          id: "vllm",
          effortLevels: ["high"],
        });
        await answerNextSave();

        await act(async () => {
          resolvers[0]!({
            detected: false,
            reason: "unreachable",
          });
        });
        expect(store.pending).toEqual([]);
        expect(
          screen.getByText("providersGatewayServiceEffortDetected"),
        ).toBeTruthy();
        expect(store.settings.gatewayServices?.[1]).toMatchObject({
          id: "vllm",
          effortLevels: ["high"],
        });
      } finally {
        detect.mockRestore();
      }
    });

    it("restores the caret when normalizing uppercase or non-slug characters mid-id", () => {
      render(<GatewayServicesSettings reloadProviders={reloadProviders} />);
      const field = idFields()[1]!;
      field.focus();
      const setSelectionRange = vi.spyOn(field, "setSelectionRange");

      fireEvent.change(field, {
        target: { value: "vGllm", selectionStart: 2, selectionEnd: 2 },
      });
      expect(field.value).toBe("vgllm");
      expect(setSelectionRange).toHaveBeenLastCalledWith(2, 2, "none");

      // Multi-code-unit surrogate pair collapses to a single hyphen.
      fireEvent.change(field, {
        target: { value: "vg🚀llm", selectionStart: 4, selectionEnd: 4 },
      });
      expect(field.value).toBe("vg-llm");
      expect(setSelectionRange).toHaveBeenLastCalledWith(3, 3, "none");

      // Replacing a letter with its own uppercase keeps the caret in place
      // even though the normalized value equals the previous draft value.
      fireEvent.change(field, {
        target: { value: "Vg-llm", selectionStart: 1, selectionEnd: 1 },
      });
      expect(field.value).toBe("vg-llm");
      expect(setSelectionRange).toHaveBeenLastCalledWith(1, 1, "none");
    });
  });
});
