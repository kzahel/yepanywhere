# Codex sends uncompressed HTTP Responses requests to AAR

`packages/server/src/sdk/providers/router-transport.ts:50`
configures `aar` as a named Responses provider with a per-binding bearer
token. In a local Codex 0.175.0 probe, `features.enable_request_compression=true`,
`model_providers.aar.request_compression="zstd"` and
`model_providers.aar.supports_request_compression=true` still produced JSON
POSTs without `Content-Encoding`. A synthetic built-in ChatGPT-auth control
sent decodable zstd. Codex's `codex-rs/core/src/client.rs:2105`
(`responses_request_compression`) gates zstd on Codex backend auth plus the
OpenAI provider check.

The HTTP fallback keeps paying the base64 transfer cost. This needs a Codex
custom-provider compression option or another compatible sender. Accepting
zstd in AAR alone cannot make the existing CLI send it, and a decoded body
limit still needs to accommodate the history.

Found 2026-12-11 while probing AAR-routed Codex image-heavy turns.
