/**
 * The nightly profile's fixture: one versioned plan, written identically for
 * the same config, that grows unrelated population and selected history while
 * the sessions the clients ask for stay the same.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  LAYER2_PROVIDERS,
  TIER1_PROVIDERS,
  nativeSessionId,
  openNativeStores,
  turnSteps,
} from "./layer2-native-stores.mjs";

/** Raise when the same config would write a different fixture. */
export const LAYER2_FIXTURE_VERSION = 1;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Population ids start well above every selected id. */
const POPULATION_ID_BASE = 1_000_000;
/** Unrelated sessions fall outside every Inbox window, over fixed days. */
const POPULATION_FIRST_AGE_DAYS = 3;
const POPULATION_AGE_DAYS = 24;
/** Sessions of about 1 MiB in each provider that keeps a parse cache. */
export const EVICTION_SESSIONS = 4;
/** Turns after each compaction; the default detail tail starts at the last. */
const TAIL_TURNS = 4;
/** Turns of a `window` session: more than the client opens or keeps. */
export const WINDOW_TURNS = 24;

/** The families a server must adopt to list every provider in the fixture. */
export const LAYER2_CATALOG_FAMILIES = [
  "claude",
  "codex",
  "antigravity",
  "pi",
  "copilot",
  "opencode",
  "grok",
];

/** Repeatable text, distinct for each seed. */
export function seededText(seed, bytes) {
  let state = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1)
    state = Math.imul(state ^ seed.charCodeAt(index), 0x01000193) >>> 0;
  const words = [];
  let length = 0;
  while (length < bytes) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const word = state.toString(36);
    words.push(word);
    length += word.length + 1;
  }
  return words.join(" ").slice(0, bytes);
}

/** Whether a listed session is one of the unrelated ones. */
export const isPopulationId = (id) =>
  Number(id.slice(-12)) >= POPULATION_ID_BASE;

function selectedSessions(profile, seed) {
  const sessions = [];
  let n = 1;
  const add = (role, provider, historyMiB) => {
    const ordinal = sessions.length;
    sessions.push({
      key: `${role}-${provider}`,
      role,
      provider,
      nativeId: nativeSessionId(provider, n++),
      projectIndex: ordinal % profile.projects,
      // The newest rows in every collection, whatever the population.
      ageMinutes: 5 + ordinal,
      historyMiB,
      seed: `${seed}:${role}:${provider}`,
    });
  };
  for (const provider of LAYER2_PROVIDERS)
    add("detail", provider, profile.historyMiB[0]);
  for (const provider of TIER1_PROVIDERS)
    add("history", provider, profile.historyMiB[1]);
  for (const provider of LAYER2_PROVIDERS) add("append", provider, 0);
  // Whole reads of these overflow the parse caches the retention cycles bound.
  for (const provider of ["claude", "codex"])
    for (let index = 0; index < EVICTION_SESSIONS; index += 1)
      add(`evict${index}`, provider, 1);
  // Long enough in turns and rows that a page may mount and keep only some.
  if (profile.windowReplies)
    for (const provider of ["claude", "codex"]) add("window", provider, 0);
  return sessions;
}

function populationSession(profile, seed, index, population) {
  const provider = LAYER2_PROVIDERS[index % LAYER2_PROVIDERS.length];
  const span = POPULATION_AGE_DAYS * 24 * 60;
  return {
    provider,
    nativeId: nativeSessionId(provider, POPULATION_ID_BASE + index),
    projectIndex: index % profile.projects,
    ageMinutes:
      POPULATION_FIRST_AGE_DAYS * 24 * 60 +
      Math.floor((index * span) / population),
    seed: `${seed}:population:${index}`,
  };
}

/**
 * Everything one arm holds, free of absolute paths and clock times. Two plans
 * of one profile differ only in `population`.
 */
export function planLayer2Fixture(profile, population) {
  const seed = profile.seed;
  const plan = {
    version: LAYER2_FIXTURE_VERSION,
    seed,
    projects: profile.projects,
    selected: selectedSessions(profile, seed),
    population: Array.from({ length: population }, (_, index) =>
      populationSession(profile, seed, index, population),
    ),
  };
  const digest = (value) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return {
    ...plan,
    digest: digest(plan),
    // Equal across arms: the clients are offered the same work.
    selectedDigest: digest([plan.version, plan.projects, plan.selected]),
  };
}

function conversation(session, { fillerBytes, windowReplies }) {
  if (session.role === "window")
    return Array.from({ length: WINDOW_TURNS }, (_, index) =>
      turnSteps(`${session.key}-turn${index + 1}`, windowReplies),
    ).flat();
  const steps = [
    { type: "prompt", text: `Fixture question ${session.key ?? session.seed}` },
  ];
  const turn = (label) => {
    steps.push({ type: "prompt", text: "Next question" });
    steps.push({
      type: "reply",
      text: `Answer ${label} ${seededText(`${session.seed}:${label}`, 200)}`,
      marker: label,
    });
  };
  const filler = Math.floor((session.historyMiB ?? 0) * 1024 * 1024);
  if (!filler) {
    turn(`${session.key ?? "population"}-1`);
    return steps;
  }
  // One block of text with its own heading each time: the server never sees
  // two equal replies, and writing 100 MiB stays quick.
  const block = seededText(session.seed, fillerBytes);
  for (let written = 0; written < filler; written += fillerBytes)
    steps.push({ type: "reply", text: `${session.key} ${written} ${block}` });
  // Two compactions, so the default tail and its predecessor are both short.
  for (const window of ["a", "b"]) {
    steps.push({ type: "compact" });
    for (let index = 1; index <= TAIL_TURNS; index += 1)
      turn(`${session.key}-${window}${index}`);
  }
  return steps;
}

/**
 * Write one arm under `root`: a private home holding every native store, the
 * projects its sessions ran in, and a data directory that has already adopted
 * every provider. `now` dates the whole fixture.
 */
export async function createLayer2Fixture(root, profile, plan, now) {
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const projects = Array.from({ length: plan.projects }, (_, index) =>
    path.join(root, "projects", `project-${String(index).padStart(2, "0")}`),
  );
  await Promise.all(
    [home, dataDir, ...projects].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );
  await writeFile(
    path.join(dataDir, "install.json"),
    `${JSON.stringify({
      version: 2,
      installId: "00000000-0000-4000-8000-000000000001",
      createdAt: "2026-01-01T00:00:00.000Z",
      catalogFamilies: LAYER2_CATALOG_FAMILIES,
      catalogMetadataMigrationComplete: true,
    })}\n`,
  );
  // The welcome dialog would cover the page the browser run drives.
  await writeFile(
    path.join(dataDir, "onboarding.json"),
    JSON.stringify({ complete: true }),
  );

  const stores = await openNativeStores(home);
  const open = (session, title) => {
    const updatedAt = now - session.ageMinutes * MINUTE_MS;
    return stores.session({
      key: session.key,
      provider: session.provider,
      id: session.nativeId,
      projectPath: projects[session.projectIndex],
      projectIndex: session.projectIndex,
      title,
      createdAt: updatedAt - DAY_MS / 2,
      updatedAt,
    });
  };
  const selected = new Map();
  await stores.bulk(async () => {
    for (const session of plan.selected) {
      const opened = open(session, `Selected ${session.key}`);
      await opened.create(conversation(session, profile));
      selected.set(session.key, opened);
    }
    let next = 0;
    const write = async () => {
      while (next < plan.population.length) {
        const session = plan.population[next++];
        await open(session, `Unrelated ${session.nativeId.slice(-6)}`).create(
          conversation(session, profile),
        );
      }
    };
    await Promise.all(Array.from({ length: 32 }, write));
  });
  return { root, home, dataDir, projects, selected, stores };
}
