# Codex OSS - Local Models

Codex OSS uses the Codex CLI app-server for local and gateway models. The model
endpoint supplies inference. Codex manages turns, tools, and the native rollout.
An OpenAI account is optional.

There are two ways to point it at a model server:

- **A configured model service.** Add the endpoint under Settings → Providers →
  Model services and allow CodexOSS to use it (new services already have the
  "Allow CodexOSS" checkbox checked). YA then lists that endpoint's
  `/v1/models` and launches with Codex model-provider overrides on the command
  line, so any OpenAI-compatible server — vLLM, llama.cpp, LM Studio, Ollama —
  works without Ollama being installed and without editing `~/.codex/config.toml`.
  See also [gateway services](../topics/gateway-services.md).
- **Built-in local provider.** With no service enabled for Codex OSS, YA
  selects the built-in Ollama provider and lists models from `ollama list`.
  The adapter also supports Codex's built-in LM Studio provider. When services
  are enabled, choose a model that resolves to a service. If two services list
  the same model, choose its service-qualified entry.

## Requirements

- An OpenAI-compatible endpoint serving the Responses API, such as [Ollama](https://ollama.ai/) for the local fallback
- [Codex CLI](https://github.com/openai/codex) installed (`npm install -g @openai/codex`)
- Models with **32K+ context window** (see below)

## Context Window Issue

Codex's system prompt is ~6K tokens. Ollama's default context window is 4K tokens. When the prompt exceeds the context window, Ollama silently truncates it, losing conversation history.

**Symptom:** Model says "I don't have information on previous interactions" even though you just told it something.

**Solution:** Create model variants with larger context windows.

## Creating 32K Context Models

### Qwen 2.5 Coder (32B)

```bash
cat > /tmp/Modelfile-qwen-32k << 'EOF'
FROM qwen2.5-coder:32b-instruct-q4_K_M
PARAMETER num_ctx 32768
EOF

ollama create qwen2.5-coder:32b-32k -f /tmp/Modelfile-qwen-32k
```

### Mistral Small (24B)

```bash
cat > /tmp/Modelfile-mistral-32k << 'EOF'
FROM mistral-small:24b
PARAMETER num_ctx 32768
EOF

ollama create mistral-small:24b-32k -f /tmp/Modelfile-mistral-32k
```

### Generic Template

```bash
cat > /tmp/Modelfile-32k << 'EOF'
FROM your-model:tag
PARAMETER num_ctx 32768
EOF

ollama create your-model:tag-32k -f /tmp/Modelfile-32k
```

After creating, select the `-32k` variant in the Yep Anywhere UI.

## Codex Configuration

The built-in Ollama and LM Studio providers use the Responses API. Codex defaults
to `http://localhost:11434/v1` for Ollama and `http://localhost:1234/v1` for LM
Studio. If you use a configured gateway service, YA passes the service URL and
provider configuration to the app-server at launch. Use `wire_api = "responses"`
with current Codex releases.

## Sessions and controls

Each live session uses one app-server. YA uses `thread/start` for a new thread,
`turn/start` for follow-ups, and `thread/resume` when reopening a stopped thread.
Codex stores rollouts under `CODEX_HOME/sessions`, which defaults to
`~/.codex/sessions`. YA's public session id can differ from the native UUID.

The session supports streaming tool output and thinking, permission modes,
inline images, native steering, and Codex slash commands such as `/compact`.
Model-side capabilities such as image input and compaction depend on the model
and its endpoint. A model switch within a gateway keeps the running session.
Switching endpoints restarts the app-server on the same native thread. On a
cold gateway resume without a model selection, YA looks up the last recorded
model in the enabled gateway catalogs. Local sessions can resume their saved
model after gateway services are enabled. The built-in local provider uses
`gpt-oss:20b` by default on both new threads and resumes.

You can fork a thread at its current state or at a completed turn, and use
side-session recaps or fork-backed recaps, retitles, and handoff summaries.
Use a service-qualified helper model to pick its endpoint, or select **Same
as main** to reuse the session's model and endpoint. Helpers use low effort
when the endpoint supports it and omit effort otherwise.

A native fork preserves the rollout's provider key, even when the selected
service changes. Built-in local threads can fork onto a service without a key.
For a keyed service, start a new session on that service. YA passes the key
through the child environment and redacts it from app-server diagnostics.

See [scoped Codex OSS continuation](../topics/codex-sessions.md#scoped-codex-oss-continuation)
for the native UUID and rollout checks.

## Troubleshooting

### Check for Context Truncation

```bash
journalctl -u ollama --since "5 minutes ago" | grep truncat
```

If you see messages like:
```
msg="truncating input prompt" limit=4096 prompt=5990
```

Your model needs a larger context window. Create a 32K variant as shown above.

### Check Context Size Being Used

```bash
journalctl -u ollama --since "5 minutes ago" | grep n_ctx
```

Good (32K):
```
llama_context: n_ctx = 32768
```

Bad (default 4K):
```
llama_context: n_ctx = 4096
```

## Available Models

List your Ollama models:
```bash
ollama list
```

Models with `-32k` suffix have been configured with larger context:
```
qwen2.5-coder:32b-32k    (32K context)
mistral-small:24b-32k    (32K context)
qwen2.5-coder:32b        (4K context - will truncate!)
```

## Memory Requirements

Larger context windows require more VRAM:
- 4K context: Base model size
- 32K context: ~8x KV cache size increase

For a 32B model with 32K context, expect ~24-32GB VRAM usage.
