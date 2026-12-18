# Pi 1.10.0 baseline (real CLI, scripted model)

Captured 2026-12-18 on Linux x64 from YA commit `6ef6c7ea7`. See
`manifest.json` for prompts, expected facts, seam, redactions and limitations,
and `topics/stream-persisted-render-parity.md` § *Pi baseline* for how replay
uses it.

Recipe, all outside the checkout in a fresh temporary directory:

1. Create `project/` with `notes.txt` (`alpha\nbeta\n`) and a README naming it
   disposable, plus an empty `agent/` directory.
2. Start a local OpenAI-compatible `/v1/chat/completions` stub that streams a
   reply chosen by the number of user and tool messages in each request:
   `reasoning_content` deltas, text deltas, one `tool_calls` entry per step, and
   a trailing usage chunk. Write `agent/models.json` with an `owned` provider
   (`api: "openai-completions"`, a placeholder key, model `m1`,
   `reasoning: true`).
3. Launch the pinned test package
   (`packages/server/test/native-provider/executables`,
   `@earendil-works/pi-coding-agent/dist/bundle/cli.js`) with
   `--mode rpc --extension packages/server/src/sdk/providers/pi-yep-anywhere-extension.mjs --model owned/m1`,
   `cwd` = `project/`, and `HOME`, `PI_CODING_AGENT_DIR=agent/` and
   `PI_OFFLINE=1` set.
4. Send the two manifest prompts as RPC `prompt` commands, each after the
   previous `agent_settled`. Record every stdout line that is not a
   `response`, `extension_ui_request` or `extension_error` as `live.jsonl`.
5. Ask `get_state` for `sessionFile`, copy it as `native.jsonl`, then stop pi.
6. Replace the workspace with `/fixture/project`, the temporary root with
   `/fixture` and the pinned package install path with
   `/fixture/pi-coding-agent` in string values of both files. Check that no
   machine path, hostname or key remains.
