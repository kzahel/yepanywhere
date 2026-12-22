import {
  legacyGatewayServiceEntry,
  type GatewayService,
} from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import {
  createDraftEntry,
  draftDefaultId,
  draftServices,
  keySavedServices,
  mergeSavedServices,
  type ServicesDraft,
} from "../gatewayServicesDraft";

const service = (id: string, url = `http://${id}.example`): GatewayService =>
  legacyGatewayServiceEntry(url, undefined, { id });
const saved = (services: GatewayService[], defaultId = services[0]?.id) => ({
  services,
  defaultId,
});
const [a, b, c] = [service("a"), service("b"), service("c")];
const base = keySavedServices(saved([a, b]));
const [entryA, entryB] = [base.entries[0]!, base.entries[1]!];
const renamedA = { ...entryA, service: { ...a, id: "a2" } };
const added = createDraftEntry(service("local"));

const ids = (draft: ServicesDraft) => draftServices(draft).map(({ id }) => id);

describe("mergeSavedServices", () => {
  it.each<
    [string, Partial<ServicesDraft>, ReturnType<typeof saved>, string[], string]
  >([
    [
      "takes additions, removals and the default around an edited entry",
      { entries: [renamedA, entryB] },
      saved([c, a]),
      ["c", "a2"],
      "c",
    ],
    [
      "takes an order set elsewhere",
      { entries: [renamedA, entryB] },
      saved([b, a], "a"),
      ["b", "a2"],
      "a2",
    ],
    [
      "keeps an order set here, with an addition beside its neighbor",
      { entries: [entryB, entryA] },
      saved([a, c, b]),
      ["b", "a", "c"],
      "a",
    ],
    [
      "keeps an edited entry that was removed elsewhere",
      { entries: [renamedA, entryB] },
      saved([b]),
      ["a2", "b"],
      "b",
    ],
    [
      "keeps an addition made here",
      { entries: [entryA, entryB, added] },
      saved([c, a, b], "a"),
      ["c", "a", "b", "local"],
      "a",
    ],
    [
      "keeps a removal made here",
      { entries: [entryB] },
      saved([a, b, c], "c"),
      ["b", "c"],
      "c",
    ],
    [
      "keeps a default chosen here",
      { defaultKey: entryB.key },
      saved([a, b, c], "c"),
      ["a", "b", "c"],
      "b",
    ],
    [
      "gives up a default chosen here once it is removed elsewhere",
      { defaultKey: entryB.key },
      saved([a, c], "c"),
      ["a", "c"],
      "c",
    ],
    [
      "recognizes a rename that was saved but never answered",
      { entries: [renamedA, entryB, added] },
      saved([renamedA.service, b, added.service]),
      ["a2", "b", "local"],
      "a2",
    ],
  ])("%s", (_, changes, incoming, expected, defaultId) => {
    const merged = mergeSavedServices({ ...base, ...changes }, base, incoming);
    expect(ids(merged.draft)).toEqual(expected);
    expect(draftDefaultId(merged.draft)).toBe(defaultId);
    // Nothing further to take from the same list.
    expect(
      ids(mergeSavedServices(merged.draft, merged.base, incoming).draft),
    ).toEqual(expected);
  });
});

describe("keySavedServices", () => {
  it("does not match renamed entries by a URL they share", () => {
    const url = "http://shared.example";
    const shared = keySavedServices(
      saved([service("one", url), service("two", url)]),
    );
    const known = new Set(shared.entries.map(({ key }) => key));
    for (const incoming of [
      saved([service("three", url), service("four", url)]),
      saved([service("three", url)]),
    ]) {
      const { entries } = keySavedServices(incoming, shared);
      expect(entries.filter(({ key }) => known.has(key))).toEqual([]);
    }
  });

  it("does not match renamed entries by an unusable URL", () => {
    const known = keySavedServices(saved([service("one", "http")]));
    const { entries } = keySavedServices(
      saved([service("two", "http")]),
      known,
    );
    expect(entries[0]!.key).not.toBe(known.entries[0]!.key);
  });
});
