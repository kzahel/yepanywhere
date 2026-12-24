import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { writeFileAtomically } from "../utils/writeFileAtomically.js";

interface OnboardingState {
  complete: boolean;
  completedAt?: string;
}

const ONBOARDING_FILE = "onboarding.json";

async function loadOnboardingState(dataDir: string): Promise<OnboardingState> {
  try {
    return JSON.parse(await readFile(join(dataDir, ONBOARDING_FILE), "utf-8"));
  } catch {
    // A missing or corrupted file reads as incomplete.
    return { complete: false };
  }
}

async function saveOnboardingState(
  dataDir: string,
  state: OnboardingState,
): Promise<void> {
  await writeFileAtomically(
    join(dataDir, ONBOARDING_FILE),
    JSON.stringify(state, null, 2),
    { mode: "umask" },
  );
}

export interface OnboardingRoutesOptions {
  dataDir: string;
  completeByDefault?: boolean;
}

export function createOnboardingRoutes(options: OnboardingRoutesOptions): Hono {
  const app = new Hono();

  // GET /api/onboarding - Get onboarding status
  app.get("/", async (c) => {
    if (options.completeByDefault) {
      return c.json({ complete: true });
    }
    const state = await loadOnboardingState(options.dataDir);
    return c.json({ complete: state.complete });
  });

  // POST /api/onboarding/complete - Mark onboarding as complete
  app.post("/complete", async (c) => {
    const state: OnboardingState = {
      complete: true,
      completedAt: new Date().toISOString(),
    };
    await saveOnboardingState(options.dataDir, state);
    return c.json({ success: true });
  });

  // POST /api/onboarding/reset - Reset onboarding (for re-launching)
  app.post("/reset", async (c) => {
    const state: OnboardingState = { complete: false };
    await saveOnboardingState(options.dataDir, state);
    return c.json({ success: true });
  });

  return app;
}
