# Codex hardware-key recovery still needs a manual restart and retry

OpenAI's backend can withhold a finished Codex response when it classifies
the output as cybersecurity work. If the account is approved for Daybreak but
the request is not tied to a sign-in that used one of its registered hardware
keys, the turn ends with `codexErrorInfo: "cyberPolicy"` and:

> You're approved for Daybreak Blue, but this response cannot be shown as this
> session was not authenticated with one of your authorized hardware keys.
> Please re-authenticate with your hardware key and try your request again.

This is decided from the response, not from the selected model or YA's cyber
access setting. It hit `gpt-6.2-sol` and Daybreak Blue reviewer and triage
sessions while `codexCyberAccessProgram` was `provider-default`, so YA
requested no program. The block arrives at the end of the turn: one
reviewer's turn ran about ten minutes and its final response was discarded.
The upstream request still reports HTTP 200, with no usage.

YA surfaces the terminal error as an
[action needed](../topics/provider-runtime-status.md#layers) banner in the
conversation. Direct sessions link to the owner's Codex sign-in. Routed
sessions link to provider settings. The user still restarts the session
and retries the prompt manually. An unattended reviewer can still end
without a result or a push alert.

## Occurrence on Direct and routed sessions

Through 2026-11-23, every hardware-key block in the local Codex history
(`thread_turns.error_json` in `~/.codex/thread_history_1.sqlite`; rollouts do
not keep the error) came from a session routed through the Agent Auth Router:
three turns in two sessions. Direct Daybreak Blue sessions completed 71 turns
without one. The router's Codex profile and the direct login are the same
ChatGPT account, and both access tokens list `urn:openai:amr:passkey` in
`amr`. That claim alone does not establish which physical key, if any,
was used in each sign-in.

On November 27, Direct session `05d1293a-4871-4b06-9b9e-8447228bb8a2`
(Codex thread `01a21ead-28d9-7a31-8a74-1c4a74984a12`) recorded the same
error. The provider's indexed history kept the error and the rollout ended
without a final answer. The conversation can recover the notice from that
saved turn.

The router's Codex adapter (`agent-auth-router/src/providers.ts`,
`forwardHeader`) already forwards `x-codex-*`, including
`x-codex-turn-metadata` and `x-codex-window-id`. Codex 0.171 sets
`x-client-request-id` to the thread ID. The router filters
`x-oai-attestation`, but Codex's app-server only requests an attestation
from a client that opts into `requestAttestation`. YA omits that capability
on both routes. The router cannot drop an app-server attestation YA never
requested. The router also records these blocked requests as `outcome: "ok"`.

## 2026-12-27 observation: routed recurrence, JWT claims, and upstream CLI

- **Per-turn trigger, unaffected account:** On 2026-12-27, the same
  hardware-key `cyberPolicy` error ended a routed `gpt-6.3-astra` turn
  (`codexCyberAccessProgram` unset / `provider-default`) immediately after
  the agent wrote a standalone Unix-socket / `FD_CLOEXEC` process-spawn race
  reproducer. Other sessions on the exact same routed AAR account and model
  continued succeeding immediately afterward, including a replacement session
  on the same task that skipped writing a standalone reproducer.
- **JWT claims before vs. after clean physical-key sign-in:**
  - *Before* (interactive `auth_time` 9 days earlier, access token refreshed
    by AAR 2 days earlier): `auth_provider: "passkey"`,
    `amr: ["urn:openai:amr:google", "pop", "urn:openai:amr:passkey", "mfa"]`.
  - *After* re-authenticating the remote AAR account via `codex login`
    (browser OAuth callback forwarded over SSH to `127.0.0.1:1455`) in an
    incognito browser window using email + physical FIDO2 security key + PIN
    (no Google sign-in): `auth_provider: "passkey"`,
    `amr: ["pop", "urn:openai:amr:passkey", "mfa"]`, with a fresh `auth_time`
    and `session_id`.
  - *Still unknown:* Neither the JWT nor upstream Codex exposes a
    hardware-key TTL. Because `urn:openai:amr:passkey` does not distinguish
    synced/software passkeys from registered physical FIDO2 keys, we do not
    yet know whether the 2026-12-27 failure happened because the prior
    `google`+`passkey` login never used a registered physical key, or because
    OpenAI also enforces an unpublished freshness window on `auth_time`
    despite refresh-token renewals. If a token from a clean physical-key
    login (refreshed only via AAR, with no intervening non-key sign-in)
    later hits this same error, that will confirm a server-side TTL.
- **Upstream Codex CLI behavior (checked 2026-12-27):**
  - Codex TUI does not guide hardware-key re-authentication on `CyberPolicy`;
    `on_cyber_policy_error` replaces the error with Daybreak/model-switch
    guidance (`Notice::Astra`, `Notice::SwitchModel`) and optional
    `TurnModerationMetadataNotification` rewrite suggestions
    (`safety_recourse.rs`).
  - `codex-rs/login` (`build_authorize_url`) sends no step-up parameters
    (`prompt=login`, `max_age`, `acr_values`), so re-authenticating in a
    normal browser with an existing ChatGPT cookie can skip the hardware-key
    prompt unless done in a private/incognito window.
  - `daybreak_red_strong_session_required` stops retries and prints plain
    re-sign-in guidance; `userVerification/*` (`openai/userVerification`) is
    local biometric/P-256 verification for MCP/Apps, not FIDO2 hardware-key
    OAuth re-auth.
- **Routed AAR recovery gap:** On routed sessions, `CodexHardwareKeyNotice`
  links only to `/settings/providers` without identifying the router or
  account. On a headless remote AAR host, AAR's dashboard `accounts/login`
  runs `codex login` (localhost callback on the router host), while
  `aar terminal-login` rewrites "Show a sign-in link" to `--device-auth`.
  Completing browser sign-in with a physical key required SSH forwarding
  `127.0.0.1:1455` and choosing the "Open a browser" option in
  `aar terminal-login` to obtain the `oauth/authorize` URL.

## Reproduction evidence

- On November 23, a matched live pair reviewed the same Plan 195 step 6
  commits as the failed reviewer. Both used GPT-6.2 Sol at high effort and
  existing sign-ins. The narrower prompt restricted the review to reading
  the source and existing tests. Both routes completed in about 3m20s. The
  native threads are `01a20a00-1e55-7f43-9f94-bf70eefd7935` (Direct) and
  `01a20a00-2499-7021-90fb-72675e612f6c` (routed).
- The [native-provider fixture](../packages/server/test/native-provider/fixture.ts)
  reproduced the YA behavior with the real Codex 0.171 CLI. Return HTTP 200
  with a Responses stream ending in `response.failed`. Supply
  `response.error.code: "cyber_policy"` and the saved hardware-key wording in
  `response.error.message`. Codex emits a terminal `cyberPolicy` error, YA
  records it as `unknown`, and a subsequent normal turn completes in the
  same session. This test covers turn handling independently of the backend's
  decision to block a response.

## Fix direction

1. Report hardware-key failures to supervised reviewers and push subscribers.
   Verify whether device login completed with the registered key qualifies
   the next turn on Direct and routed sessions.
2. Codex 0.171's app-server adds step-up pieces YA has not adopted:
   `userVerification/status|enroll|verify|cancel` (a local, fingerprint-backed
   P-256 credential that signs a backend challenge), the `attestation/generate`
   server request behind the `requestAttestation` initialize capability, an
   `openai/userVerification` elicitation mode, and
   `account/securitySetup/read`. None is documented as the remedy for this
   error. Evaluate them during the next Codex protocol refresh, which needs
   user approval under [provider development](../docs/development/providers.md).
3. Record the terminal stream error and upstream request ID when available
   so successful HTTP transport is distinguishable from turn completion.
   Compare sign-in evidence through supported provider flows if the
   hardware-key message recurs.
4. For routed AAR sessions, identify the router and account on
   `CodexHardwareKeyNotice`, add remote device-code login (or guided
   incognito hardware-key re-auth) in AAR, expose `auth_time` on account
   status so YA can confirm a fresh interactive sign-in occurred, and
   offer a restart-and-retry action once re-authenticated.

Found 2026-11-23 while investigating reviewer sessions that ended with a
hardware-key cyber error.
