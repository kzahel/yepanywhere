# Compliance

> Legal and regulatory compliance baseline for Yep Anywhere's user-hosted distribution and operated public infrastructure (default relay, website, push broker, update check, and store review demo).

Topic: `compliance`
Governs: adding public-facing endpoints, third-party assets, relay persistence, telemetry, billing, outbound email, or user-shared content

*(Engineering compliance record, not legal advice. Baseline audit: 2026-12-16, sole-proprietorship / open-source posture.)*

## Product posture and operated surfaces

Yep Anywhere ships user-hosted software without hosted user accounts, paid subscriptions, ads, or outbound email. The public distribution (Graehl Arts) operates five network surfaces documented in `site/src/pages/privacy.astro`:

- `relay.yepanywhere.com` — default public relay (`packages/relay/`). Persists `(username, install_id, registered_at, last_seen_at)` in SQLite (`UsernameRegistry`) with 90-day inactivity reclaim; forwards E2EE WebSocket frames and opt-in Public Session Shares without storing payloads.
- `yepanywhere.com` — marketing/docs site (`site/`), hosted `/remote/` client, and in-browser `/demo/`. Uses cookieless Cloudflare Web Analytics on marketing/docs pages only (`/remote/` and `/demo/` exclude it).
- `push.yepanywhere.com` — hosted FCM/APNs push broker (`packages/push-broker/`) for published Android and iOS apps.
- `updates.yepanywhere.com` — version-check service receiving app version and installation identifier.
- **Review demo server** — separate evaluation server with a shared login for App Store / Play Store review, plus the published Android/iOS store listings.

## Audit summary (post-remediation)

| Domain | Status | Rationale |
| --- | --- | --- |
| **GDPR (webfonts & CDNs)** | **PASS** | `site/` self-hosts vendored Inter WOFF2 (`site/public/fonts/inter/`, `site/src/index.css`); `packages/relay/src/stats.ts` (`generateRelayStatsHtml`) renders inline SVG with zero external scripts. Client default fonts are vendored in `packages/client/src/assets/fonts/`. |
| **GDPR (relay telemetry IPs)** | **PASS** | Routine `RelayTelemetryEvent` records (`packages/relay/src/telemetry.ts`, `packages/relay/src/mux-handler.ts`) omit `clientIp`; IPs remain in memory only for rate limiting (`unauthenticated-limiter.ts`, `mux-handler.ts`). |
| **DMCA § 512(a) / § 512(c)** | **ADVISORY** | Normal E2EE traffic is a § 512(a) transitory conduit (no USCO agent required). Public Session Shares stay on the conduit side only while the relay never caches or stores share payloads. |
| **CalOPPA & Mobile Stores** | **PASS** | `site/src/pages/privacy.astro` covers all operated surfaces and `#data-deletion`. Owner action: keep store listings linked to `/privacy` and `/privacy#data-deletion`, and monitor `graehlarts@gmail.com` for push-broker and demo-server deletion requests. |
| **COPPA** | **ADVISORY** | General-audience developer tool with no birthdate collection and no monetization/ads — no age gate needed. `site/src/pages/tos-compliance.astro` covers Anthropic's ToS, not YA's own ToS; if a general `/terms` page is added for relay/push acceptable use, include a 13+ eligibility line. |
| **CIPA (session replay)** | **N/A** | No third-party session replay, chat widgets, or input-capture pixels anywhere in `packages/` or `site/`. |
| **CAN-SPAM** | **N/A** | No outbound email infrastructure or templates. |
| **CA ARL / ROSCA** | **N/A** | No paid subscriptions, recurring billing, or free-to-paid trials. |
| **CCPA / CPRA** | **N/A** | Below statutory revenue and CA-consumer thresholds. |

## Standing invariants

### Webfonts and external assets

- Every default font on `site/`, `/remote/`, `/demo/`, and the desktop/mobile bundles must be vendored locally — never add dynamic `<link>` or `<script>` loads from `fonts.googleapis.com`, `cdn.jsdelivr.net`, or other third-party CDNs on public pages.
- User-entered custom webfont URLs in `packages/client/src/lib/webFontLoader.ts` are explicitly user-initiated (default fonts are bundled and do not trigger external fetches). That path is the user's own choice and does not require a consent gate or IP-disclosure disclaimer.

### Relay conduit boundary (DMCA § 512(a))

- Keep `packages/relay` strictly non-storing for session payloads, including Public Session Shares. The user's own YA server hosts shared sessions; the relay only proxies frames.
- If the relay ever caches or persistently hosts public share snapshots, it crosses into § 512(c) hosting and would need a USCO designated agent (`dmca.copyright.gov`, $6 / 3-year renewal), which carries a sole-proprietor privacy tradeoff: USCO requires the service provider's real physical street address (no P.O. Box/CMRA without a safety waiver; the designated agent's address may be a P.O. Box).

### Relay operational endpoints (`/status`, `/stats`)

- `GET /status` (`packages/relay/src/server.ts`, `packages/relay/src/index.ts`) returns live `activeServers` (usernames, `installId`, versions) and `GET /stats` renders daily telemetry charts. Keep both restricted to localhost or an admin auth layer at the public reverse proxy (Cloudflare/nginx) on `relay.yepanywhere.com`; local tests and localhost operators continue to use them directly.

## Security & abuse alerting with IPs (GDPR Art. 6(1)(f))

Routine telemetry must not persist raw `clientIp` on benign traffic. However, **logging or alerting with a client IP strictly for suspected hack/abuse detection does not require opt-in consent** under GDPR Art. 6(1)(f) and Recital 49 (network and information security is a recognized legitimate interest), provided collection is necessary, proportionate, short-lived, and disclosed in `site/src/pages/privacy.astro`.

Viable options when implementing abuse alerts on the relay:

1. **Threshold-triggered security alerts only (recommended):** Keep `clientIp` strictly in-memory for normal traffic (as `unauthenticated-limiter.ts` and `mux-handler.ts` already do). Emit a structured security event or operator alert containing `clientIp` **only** when a concrete abuse threshold trips (e.g., per-IP rate-limit breach, unauthenticated connection flood, or repeated `unknown_username` probing), with a short retention cap (7–30 days) and a one-line disclosure in `privacy.astro`.
2. **Daily-rotating keyed hash in telemetry + raw IP only in live alerts:** Hash `clientIp` with an ephemeral daily secret (`HMAC-SHA256`) if cross-event correlation in telemetry is ever needed, while sending the raw IP only in the live operator alert for firewall/WAF blocking.
3. **Edge-only (Cloudflare WAF / rate limiting):** Delegate IP-based abuse alerting and blocking to Cloudflare at the edge so the relay process persists zero IPs on disk.

## Re-audit triggers

Re-run `/compliance` only when crossing a new feature gate: paid subscriptions or trials, relay-hosted/publicly shared user uploads, commercial/marketing email, third-party analytics/replay, or new hosted user accounts.
