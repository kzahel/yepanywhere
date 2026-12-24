import type { ProviderName } from "../types";
import styles from "./SessionProviderCue.module.css";

const SHORT_PROVIDER_LABELS: Record<ProviderName, string> = {
  claude: "Claude",
  "claude-gateway": "Gateway",
  "claude-ollama": "Ollama",
  codex: "Codex",
  "codex-oss": "Codex",
  antigravity: "Agy",
  grok: "Grok",
  opencode: "OpenCode",
  pi: "pi",
  copilot: "Copilot",
};

const PROVIDER_DOT_CLASS: Record<ProviderName, string | undefined> = {
  claude: styles.claude,
  "claude-gateway": styles.claude,
  "claude-ollama": styles.claude,
  codex: styles.codex,
  "codex-oss": styles.codex,
  antigravity: styles.antigravity,
  grok: styles.grok,
  opencode: styles.opencode,
  pi: styles.pi,
  copilot: styles.opencode,
};

/** A child row's provider: its color and a short name. */
export function SessionProviderCue({ provider }: { provider: ProviderName }) {
  return (
    <span className={styles.root}>
      <span
        className={`${styles.dot} ${PROVIDER_DOT_CLASS[provider] ?? styles.claude}`}
        aria-hidden="true"
      />
      <span className={styles.label}>
        {SHORT_PROVIDER_LABELS[provider] ?? provider}
      </span>
    </span>
  );
}
