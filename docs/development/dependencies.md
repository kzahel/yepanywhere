# Dependency maintenance

[Contributor guide](../../DEVELOPMENT.md) · [Development docs](README.md)

Commands and code paths below are relative to the repository root unless stated
otherwise.

## Dependency Security Maintenance

CI runs `pnpm audit` on every pull request and push to `main` (the
`audit` job in `ci.yml`) and it must exit 0. Pay special attention to the
`web-push -> asn1.js -> bn.js` chain.
Keep `bn.js` patched (currently via pnpm override) until `web-push` ships an
upstream fix.

The audit includes development tools installed by CI. Native provider test
executables are an explicit workspace with a `workspace:*` development edge;
pnpm's audit omitted their transitive graph when that edge used `file:`.
Their separate package keeps CLI bins off the application's development PATH.
The 2026-11-04 repair upgrades Pi's test executable to 1.5.0 (Undici 8.12.3),
Vite to 6.4.5 and React Router to 7.18.2. The Router 7.x backport removes
its previous advisory exception. Gemini CLI and its native regression cases
are removed; Antigravity remains the maintained Google CLI test path.

The separate Node adapter migration upgrades all three consumers to
`@hono/node-server` 2.1.6 and removes deprecated `@hono/node-ws`. Hono now
owns API WebSocket handshakes through its built-in adapter and the existing
`ws` transport. The unified upgrade handler wraps Hono's sole Node upgrade
listener to preserve artifact/peer/dev-proxy routing without reading private
connection symbols. Each HTTP listener owns a separate WebSocket server, so
closing a replaced network binding does not disable another listener.
The static-path advisory exception is removed because 2.x contains its fix.

The 2.1.6 pnpm patch preserves `x-hono-already-sent` in the adapter's optimized
response path, matching its ordinary response path. Hono middleware or a second
in-process server can wrap the sentinel in the optimized Response; without the
patch, the adapter sends an empty reply before the asynchronous Vite proxy does,
then the proxy throws on its second header write. The real HTTP regression in
`test/frontend/proxy.test.ts` covers that ordering. Remove the patch when an
upstream version passes that regression through both module builds.

The same job audits both standalone npm lockfiles (`site/` and
`sharing-worker/`), including development dependencies, and the pinned STT
recovery snapshot with `pip-audit`. The Python audit queries the complete
snapshot's indexed versions without installing its CUDA stack. Its exceptions
must match the Python rows under **Known-unreachable advisories** below.
The sole commit-pinned Transformers Git requirement has no PyPI version to
query and is explicitly excluded; changes to that source pin still require
review. Other unscannable requirements fail the audit. This gate does not audit
unpinned optional speech environments or qualify installed GPU environments.

When a transitive dep has no direct upgrade path, prefer a pnpm override. Pin it
exactly if a newer major would escape the parent's declared range — `fast-uri`
is pinned to `3.1.9` rather than `^3.1.9` because 4.x is published and `ajv`
declares `^3.0.1`. When the parent's declared range already contains the patched
version, no override is needed: refresh the lockfile with
`pnpm -r update <pkg> --depth=Infinity` (plain `pnpm update` skips transitive
deps). That refresh can leave a stale transitive copy in place and bump the
direct dependents instead: `jsdom@25` (client tests only) stayed on
`ws@8.19.0`, inside two `ws` advisories, although its `^8.18.0` range admits
the patched 8.21. The scoped `"jsdom>ws": "^8.21.3"` override moves only that
edge. Drop it when a newer jsdom resolves a patched `ws` without it.
The same reasoning gives `"@google-cloud/storage>fast-xml-parser": "^5.12.0"`
(2026-11-11, GHSA-474x-hrwr-fgx4, reached only through the push broker's
`firebase-admin`): storage's `^5.3.4` admits 5.12, but the depth refresh also
re-resolved unrelated CSS and Babel packages, while the scoped override moves
only the parser and its own dependencies. Drop it once storage resolves 5.12+
on its own.

The 2026-12-01 CI audit repair resolves the workspace's 7.x `cross-spawn`
edges to 7.1.0 for the
[Windows batch-file advisory](https://github.com/advisories/GHSA-ghv9-86vm-4v8m).
ESLint, the MCP SDK, and `foreground-child` already accept 7.1.0. The two
Pi test packages pin 7.0.6. Remove the override once those pins are patched
and the workspace audit passes with the resolved versions.
The 2026-12-06 repair moves the same override to 7.1.2, above the 7.1.1
patch floor for the
[follow-up Windows command injection](https://github.com/advisories/GHSA-w3gc-668g-rf8f).
7.1.2 keeps 7.1.0's dependencies and stays within every parent's 7.x range.

The 2026-12-03 CI audit repair resolves `ws` to 8.23.1 in the workspace
and in the sharing worker's Miniflare. Remove Miniflare's scoped `ws`
override when its exact pin reaches 8.23.4 or newer. The push broker's
`faye-websocket -> websocket-driver` and Storage's `fast-xml-parser` edges
resolve to 0.8.3 and 5.12.1 within their parents' ranges.

The 2026-12-04 CI audit repair resolves Mermaid's DOMPurify dependency to
3.5.1 within Mermaid's declared range. This fixes
[GHSA-hrxw-jjj6-2g2j](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j)
and [GHSA-qm7q-q8h9-jg8q](https://github.com/advisories/GHSA-qm7q-q8h9-jg8q).

The 2026-12-10 CI audit repair resolves `protobufjs` to 7.6.6 within its
consumers' declared 7.x ranges (`@google-cloud/firestore`, `google-gax`,
`@grpc/proto-loader`, `proto3-json-serializer`, and `@google/genai`), fixing
[GHSA-vr58-973w-rrxh](https://github.com/advisories/GHSA-vr58-973w-rrxh) and
[GHSA-85hq-9rm8-3w8q](https://github.com/advisories/GHSA-85hq-9rm8-3w8q)
without adding an override or audit exclusion. The website's three `css-what`
advisories (`astro -> svgo@4.1.0 -> css-select@6.0.0 -> css-what@7.0.0`,
patched only in `css-what >=8.1.0`) are triaged as build-time-only under
**Known-unreachable advisories** below.

The 2026-12-16 CI audit repair resolves `semver` for
[range-parsing ReDoS](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) across
the workspace (`@babel/core` and `@babel/helper-compilation-targets` to 6.3.2;
`jsonwebtoken` and `sharp` to 7.8.6, all within their parents' declared ranges)
and both standalone npm lockfiles (`site/` and `sharing-worker/` to 7.8.6).
`@earendil-works/pi-coding-agent` pins `semver` 7.8.5 exactly, so it uses the
scoped `"@earendil-works/pi-coding-agent>semver": "7.8.6"` override; drop that
override once Pi's pin reaches 7.8.6 or newer. No new audit exclusions are
added.

The 2026-12-22 CI audit repair resolves `parse5` to 8.1.1 for
[GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84).
jsdom 25 declares the 7.x range, so it uses the scoped
`"jsdom>parse5": "^8.1.1"` override. parse5 8 is ESM-only, and jsdom loads it
with `require`, which every supported Node release accepts. Drop the override
once jsdom's own range starts at 8.1.1 or newer.

The 2026-12-17 CI audit repair raises `vite` in `packages/client` to `^6.4.6`
(resolving 6.4.6) and in `packages/desktop` to `^7.3.8` (resolving 7.3.8 across
desktop and workspace Vitest consumers) for
[network-exposed dev server RCE](https://github.com/advisories/GHSA-p4f5-76q4-ffq7),
preserving the separate Vite 6 and 7 majors without new overrides or audit
exclusions.

ESLint 10.16.0 and its config array accept the patched minimatch 11.0.10.
Pi pins 11.0.3 and Firestore's unused GAX cleanup chain carries glob 10
with minimatch 9. Both edges use scoped overrides to 11.0.10. Remove the
Pi override when its pin is patched and the glob override when GAX drops
the cleanup dependency or that chain accepts a patched minimatch.
On 2026-12-06 a second advisory against that glob 10 copy was triaged as
unreachable under **Known-unreachable advisories** below, rather than
forcing a glob major under rimraf 5.

The 2026-09-29 audit refresh moves `fast-uri` to 3.1.7 and the MCP SDK's
`express-rate-limit -> ip-address` edge to 10.7.2 (within its `^10.2.0`
range). This resolves GHSA-qw65-cvwx-89v3, GHSA-58mr-gqgx-xq4g,
GHSA-rpw4-54j3-4h4q, and GHSA-2vr4-cq9g-pvrc without new audit exclusions.

During the 2026-09-30 CI isolation campaign, the unchanged lockfile's audit
began reporting four additional advisories. The existing exact `fast-uri`
override moves to [3.1.8](https://github.com/advisories/GHSA-hrr3-gc8f-f4qj),
and the Firestore `minimatch` edge resolves `brace-expansion` to 2.1.7 within
its declared 2.x range. That release fixes
[nested recursion](https://github.com/advisories/GHSA-qhr7-859c-m2p7),
[comma recursion](https://github.com/advisories/GHSA-6j4f-fj2g-mc7p), and
[quadratic expansion](https://github.com/advisories/GHSA-q2hr-2g5m-vwhr).
No new audit exclusions are added; unrelated resolutions remain unchanged.

The 2026-10-01 CI audit repair resolves `@grpc/grpc-js` to 1.14.5 and
`dompurify` to 3.4.16 within their parents' declared ranges, fixing
[the gRPC certificate advisory](https://github.com/advisories/GHSA-m9gg-hp2v-232j),
[gRPC error disclosure](https://github.com/advisories/GHSA-f596-whhp-79r4), and
[the DOMPurify hook advisory](https://github.com/advisories/GHSA-p98j-92pf-mc4p).
A fresh audit also reported [Hono JSX boundary escaping](https://github.com/advisories/GHSA-hxh3-vqpv-xpqv);
all Hono workspace consumers now resolve 4.13.12, above its 4.13.7 patch floor.
No new advisory exclusions or install-script permissions are added.

The 2026-11-13 repair raises all three Hono consumers to `^4.13.16`, resolving
4.13.18, for five advisories patched in 4.13.16 that had failed the audit job
on `main`: [`csrf()` request checks](https://github.com/advisories/GHSA-4h7h-rv7c-7m2v),
[`css` helper escaping](https://github.com/advisories/GHSA-3gg2-335m-rxc6),
`mount()` path forwarding, `validator('form')` and RegExpRouter wildcard
middleware. The lockfile change is Hono alone; `pnpm -r update hono` also moved
unrelated transitive packages and was not used.

The 2026-10-03 CI repair resolves Firebase Admin's `@fastify/busboy` edge
to 3.2.2 within its declared range, above the 3.2.1 patch floor for
[multipart resource exhaustion](https://github.com/advisories/GHSA-xjh9-v7x6-24jw)
and [prototype-named headers](https://github.com/advisories/GHSA-x8mw-p69m-v3mx).
Unrelated resolutions and advisory exclusions remain unchanged.

The 2026-10-06 CI audit repair moves three transitive edges within their
parents' declared ranges: the MCP SDK's `express -> proxy-addr` to 2.0.8
([IPv4-mapped IP spoofing](https://github.com/advisories/GHSA-jqcg-44mw-7w3h)),
`postcss -> source-map-js` to 1.2.2
([event-loop denial of service](https://github.com/advisories/GHSA-68fv-2mgg-jv7q)),
and the relay's `pino-pretty -> fast-copy` to 4.1.2
([stack exhaustion](https://github.com/advisories/GHSA-jggr-w7fw-pc2j)).
`pnpm -r update --depth=Infinity` also re-resolved unrelated jsdom CSS
dependencies, so these were moved with temporary exact overrides that were
then removed. [KaTeX's prototype-pollution gadget](https://github.com/advisories/GHSA-238p-pmpm-9mq7)
is patched only in 0.18.2, outside mermaid's `^0.16.47` range (12.1.0 too),
so the scoped `"mermaid>katex": "^0.18.6"` override shares the 0.18 copy the
client and server already use. Mermaid calls only `renderToString` with
`throwOnError`, `displayMode` and `output`, untouched by the 0.17 and 0.18
breaking changes. Drop the override when mermaid declares a patched KaTeX.
No new advisory exclusions are added.

The 2026-10-07 CI audit repair moves the server's exact
`@modelcontextprotocol/sdk` pin from 1.29.0 to 1.32.1, above the 1.31.0 patch
floor for [OAuth credentials sent to an MCP-chosen authorization server](https://github.com/advisories/GHSA-6qxp-vccf-f47h).
YA code imports nothing from the SDK; the pin satisfies
`@anthropic-ai/claude-agent-sdk`'s `^1.29.0` peer range, which 1.32.1 stays
within. No new advisory exclusions are added.

The 2026-10-20 release audit moves the server's exact `markdown-it` pin to
15.0.2 for [quadratic smartquotes processing](https://github.com/advisories/GHSA-r7fv-28h4-cvq7).
YA already sets `typographer: false`; the patch removes the vulnerable
dependency without adding an advisory exclusion.

The same day's CI audit repair moves that pin to 15.0.3 for
[quadratic link reference definitions](https://github.com/advisories/GHSA-gfr2-rv44-r23c)
and [quadratic inline HTML](https://github.com/advisories/GHSA-vfgh-jcmw-g37q),
raises the server's `sanitize-html` floor to 2.18.1 for
[`nonTextTags` early close](https://github.com/advisories/GHSA-x3q4-9hxx-gx8m),
[`meta` refresh URLs](https://github.com/advisories/GHSA-cv27-6wvh-8x7j), and
[SMIL namespace prefixes](https://github.com/advisories/GHSA-374f-7chj-9948),
and resolves `http-proxy -> follow-redirects` to 1.16.1 within its declared
range ([GHSA-q3jh-wrc6-jgq8](https://github.com/advisories/GHSA-q3jh-wrc6-jgq8),
[GHSA-8r9p-f939-6h3c](https://github.com/advisories/GHSA-8r9p-f939-6h3c)).
The refresh also re-resolved jsdom 29's `undici` and `tldts` to patch
releases. No new advisory exclusions are added.

The 2026-10-23 CI audit repair refreshes `mermaid -> dompurify` to 3.4.17
for the [shadow-root template bypass](https://github.com/advisories/GHSA-cg2g-xh64-v4q7),
[detached-subtree event handlers](https://github.com/advisories/GHSA-mrv2-3pqr-j5jr)
and [XHTML SMIL guard bypass](https://github.com/advisories/GHSA-c6gr-qvv4-5v3f),
and the MCP SDK's `express-rate-limit -> ip-address` edge to 10.7.4 for
[quadratic IPv6 zone parsing](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5).
Both patches fit their parents' declared ranges; no new overrides or advisory
exclusions are needed. Unrelated lockfile resolutions remain unchanged.

The 2026-10-24 security refresh raises the Zod floor to 4.6.7 for
[oversized constrained collections](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5),
resolves `express -> body-parser` to 2.4.0 within its declared range for
[compressed request trailing bytes](https://github.com/advisories/GHSA-27r3-jxmh-p828),
and moves the existing exact `fast-uri` override to 3.1.9 for its URI
normalization advisories. Vitest and its mocker move together to 4.1.12 for
[manual mock injection](https://github.com/advisories/GHSA-qxg6-89mg-rqv8)
and [Windows redirect traversal](https://github.com/advisories/GHSA-xp26-3454-mjgp).
Desktop Tokio resolves to 1.51.6 for
[AsyncFd I/O safety](https://rustsec.org/advisories/RUSTSEC-2026-0386.html).
No new audit exclusions or install-script permissions are added.

Zod 4.6.7 requires a key whose schema is `z.undefined()` to be present;
the Write acknowledgement's absent `file` key is explicitly optional so
captured native and live results retain their existing rich presentation.
The pnpm patch for Zod changes only explanatory comments in its ESM and
CommonJS builds: the comments accidentally contain Rollup's pure-annotation
token, which makes the warning-free client build fail. The executable
annotation and runtime code remain intact. Drop this patch when an upstream
release removes the misplaced annotation token.

The same day's mobile security refresh pins `crypto-bigint` to 0.7.6 in
the production Rust core and refreshes the isolated proof lockfile to match,
including its `ctutils` 0.4.5 dependency. This addresses
[RUSTSEC-2026-0387](https://rustsec.org/advisories/RUSTSEC-2026-0387.html),
which identifies secret-dependent branches in operations intended to be
constant-time. The existing SRP compatibility vectors and live connection
checks own the unchanged-server boundary. This dependency patch does not
establish whole-protocol constant-time behavior or a formal crypto audit;
the accepted limits remain in [mobile SRP](../../topics/security.md#mobile-srp-implementation-decision).

The standalone 2026-10-24 refresh resolves the website's `undici` to 8.12.2,
`fast-uri` to 3.1.9 and Zod to 4.6.6 within their parents' declared ranges.
Together these updates address eight website alerts and one sharing-worker
alert. The worker's Miniflare pins Undici exactly, so its
scoped npm override raises only `miniflare -> undici` to 7.30.1 for
[excessive content encodings](https://github.com/advisories/GHSA-xjj6-f33q-929c).
Drop that override when the pinned Miniflare declares a patched Undici.
The override names the exact Miniflare beta version: npm 10 does not apply the
unversioned parent override to this prerelease and rejects the frozen install.
CI verifies the worker's frozen install before auditing it so the deployment's
npm 10 boundary stays covered.

The 2026-11-14 repair raises the website's Astro floor to `^7.4.7`, resolving
7.4.12, for [attribute injection in dynamic tag names](https://github.com/advisories/GHSA-mh32-jxcr-mh9f)
and [a case-variant read through the image endpoint](https://github.com/advisories/GHSA-r3h5-4585-7x3w),
both patched after 7.4.6. The lockfile moves Astro's own dependency graph with
it. The website audit had been failing unseen: the audit job stopped at the
workspace audit's Hono findings, so its later steps never ran. Each audit step
now runs whether or not an earlier one failed.

The STT recovery snapshot raises `filelock` to 4.2.1 for its SQLite reader/writer
lock and Windows soft-lock advisories. Linux/Python 3.12 resolution for the
snapshot and its NeMo constraint consumer preserves the pinned Torch and
Transformers builds. This secures subsequent installs; live speech environments
need a separate update and inference qualification.
The 2026-12-06 CI repair moves that pin to 4.3.3, above the 4.3.0 patch floor
for about 30 further filelock advisories. filelock has no dependencies, and
Torch, `huggingface_hub` and the pinned Transformers commit accept any 3.10+
release. A Linux/Python 3.12 resolve of the snapshot keeps the pinned Torch,
setuptools and Transformers builds. Live environments were not updated.

The 2026-10-27 CI repair raises the snapshot's `msgpack` pin to 1.2.3 for
[strict-map-key parser memory leaks and stale parser-stack references](https://github.com/msgpack/msgpack-python/security/advisories/GHSA-j586-36cw-2gc2)
(CVE-2026-114613). This patches subsequent recovery and constrained NeMo
installs; existing speech environments need a separate update and inference
qualification. Linux/Python 3.12 resolution passes for both consumers,
preserving the pinned Torch and Transformers builds. No audit exclusion is added.

The 2026-10-27 CI repair refreshes the MCP SDK's Express and body-parser
`qs` edges to 6.17.0 within their declared ranges, above the 6.16.1 patch
floor for [comma-array serialization denial of service](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw).
No new override or audit exclusion is added.

The 2026-12-23 CI audit repair refreshes five edges within their declared
ranges: `htmlparser2 -> domutils` to 4.1.2
([nested-document CPU exhaustion](https://github.com/advisories/GHSA-42h4-gpjh-8xhf)
and five related advisories), `mermaid -> es-toolkit` to 1.53.2
([`template` option injection](https://github.com/advisories/GHSA-mc5p-3gj7-h877)),
`sanitize-html` to 2.18.2
([SMIL `attributeName` bypass](https://github.com/advisories/GHSA-8g6g-w2rq-xcmc)),
`hono` to 4.13.28
([ALB `Host` path confusion](https://github.com/advisories/GHSA-fchq-xxfc-3c5m))
and the pinned development-only `postcss-selector-parser` to 7.1.8
([quadratic selector parsing](https://github.com/advisories/GHSA-67xj-gfww-g738)).
`pnpm -r update --depth=Infinity` missed `es-toolkit` and re-resolved unrelated
jsdom and Babel packages. Temporary exact overrides, installed with
`--lockfile-only` and then removed with a second such install, moved only these
packages. No workspace override or exclusion is added; the website's separate
`domutils` 3.x copy is triaged below.

The 2026-12-30 CI audit repair moves `minimatch` to 11.0.31 for
[superlinear compile-time CPU DoS in `mergeRows`](https://github.com/advisories/GHSA-p9q2-3w37-w9wr)
and `google-gax -> @grpc/grpc-js` to 1.14.7 for
[server handler error-message disclosure](https://github.com/advisories/GHSA-f596-whhp-79r4).
ESLint, `@eslint/config-array`, and `google-gax` already accept those versions
within their declared ranges; the two existing scoped `minimatch` overrides for
`@earendil-works/pi-coding-agent` (pinned to 11.0.13) and `glob@10` move from
11.0.10 to 11.0.31. Temporary top-level overrides installed with
`--lockfile-only` and then removed kept the lockfile diff limited to these
packages and `minimatch`'s updated dependencies (`brace-expansion` 5.1.6 and
`@isaacs/nonrecursive-glob-match` 1.1.14). No new workspace override, audit
exclusion, or install-script permission is added.

The 2027-01-01 CI audit repair moves `ws` to 8.23.4, the first release that
fixes all four of its new denial-of-service advisories:
[retained buffers](https://github.com/advisories/GHSA-rx28-c24h-x234),
[a `TypeError` while parsing frames](https://github.com/advisories/GHSA-w7p6-25gg-jppr),
[decompression past the payload limit](https://github.com/advisories/GHSA-8862-65x6-997w)
and [event-loop blocking](https://github.com/advisories/GHSA-25qv-j4h4-x525).
The relay and server floors, the `jsdom>ws` override and the sharing worker's
Miniflare override all name it. The two `glob` advisories published the same
day join the glob rows below.

### Install-script allowlist

The 2026-10-31 fleet implementation adds exact `jose` 6.2.14 and
`oauth4webapi` 3.8.8 server dependencies for maintained ES256 JWT/JWS,
ECDH-ES JWE and DPoP resource construction/verification. The latter was already
an `openid-client` dependency; no install script or client bundle is added.
Library use does not constitute an audit of YA's enrollment protocol.

The same day's fresh production audit found
[cross-realm redirect credential filtering](https://github.com/advisories/GHSA-mrwp-f3q8-3g9p).
The `http-proxy -> follow-redirects` edge moves from 1.16.1 to 1.16.2 within its
declared range. Unrelated lockfile resolutions remain unchanged. The two
new glob/minimatch advisories are triaged below; no forced major overrides are
introduced for unreachable build cleanup dependencies.

Dependency install scripts (preinstall/install/postinstall) are blocked by
default via `onlyBuiltDependencies` in `pnpm-workspace.yaml`; only
`bcrypt` may run its native build. Relay and push broker used to add
`better-sqlite3` here; they now use the runtime's built-in SQLite through
`@yep-anywhere/shared/sqlite`, so the repository has no SQLite addon to build
or ignore and needs no compiler on any host.
This neutralizes the `"preinstall": "node setup.mjs"` vector used
by npm supply-chain attacks. If a newly added dep needs its build script,
`pnpm install` warns `build scripts that were ignored: <pkg>` and the
package will be missing its native binary at runtime — vet the script,
then add the package name to the allowlist. Blocked today and listed under
`ignoredBuiltDependencies` so installs stay quiet, each verified a no-op with
no performance fallback: `esbuild` (native binary ships via
`@esbuild/*` optional deps; the postinstall only swaps the bin shim, and
there is no silent WASM fallback), `@firebase/util` (bakes
`FIREBASE_WEBAPP_CONFIG` into web-SDK defaults; unset here), `protobufjs`
(prints a version-scheme warning), and `@google/genai` (Pi 1.6.0's test
dependency reached 2.32.0, whose preinstall only printed a no-op message).
The native OpenCode tests execute the optional platform package directly.
YA skips `opencode-ai`'s postinstall, which copies that executable into
the CLI wrapper or attempts a separate platform-package install.

### Known-unreachable advisories

Advisories triaged as unreachable are suppressed for the workspace by
`auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`, and for the website by
`scripts/audit-site-dependencies.mjs`. Every suppressed GHSA needs a row
here, and removing a row means removing the suppression; `pnpm lint` fails
when they differ (`scripts/check-audit-exceptions.mjs`).

An ignore is an observation about the installed versions, and it covers the
advisory wherever it appears, including a path added later. So each row says
how to check it again:

- **Why unreachable** names the whole dependency path and what would have to
  run for the defect to matter.
- **Recheck** gives a command, what it showed, and the date. Write it so that
  an agent with no other context can repeat it and see whether the answer
  changed. A reason that no command can show names the file to read instead,
  beside the command that finds the path. Write commands without `|`: a table
  has to escape it, and a copied `\|` can match nothing and look like a pass.
- **Revisit when** names the event that ends the exception.

#### Re-auditing the exceptions

Do this when a new advisory names a package in the table, when a dependency on
one of its paths changes, during a security review, and otherwise when the
oldest Recheck date is over three months old.

1. Run `node scripts/check-audit-exceptions.mjs --live`. It audits as if
   nothing were ignored, lists where each exception applies, and fails for one
   that matches nothing, because the advisory was withdrawn or narrowed or the
   package moved. Remove those.
2. Compare every path with the row, using its `pnpm why -r` or `npm ls`; the
   audit names only one path per advisory. A path the row does not name is
   untriaged, whatever the reason says about the others.
3. Repeat each row's Recheck against the installed packages rather than
   trusting the recorded result, then update its result and date. If it no
   longer holds, fix the dependency or remove the exception.
4. See whether the Revisit event has happened, such as a parent that now
   accepts the patched version.

The first such pass (2027-01-01) removed two of six workspace ignores:
GitHub withdrew the `picomatch` advisory GHSA-fc5q-39xc-vjpf on 2026-11-18,
and GHSA-c6wh-w8c3-cv3g now covers only glob 14.0.0 to 14.0.5. It also found
a second `uuid` caller that the row had not named.

| Advisory | Why unreachable | Recheck | Revisit when |
|---|---|---|---|
| `glob` traversal continuing after cancellation ([GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)), `ignore` patterns built from unescaped directory names ([GHSA-ph72-6qx5-m2gq](https://github.com/advisories/GHSA-ph72-6qx5-m2gq)) and `childrenIgnored()` bypass for literal path prefixes ([GHSA-w4g8-mp59-hhc3](https://github.com/advisories/GHSA-w4g8-mp59-hhc3)) | The push broker reaches `firebase-admin -> firestore -> google-gax -> rimraf@5 -> glob@10`, and `gaxios@7` declares rimraf too. None of them imports rimraf or glob in its published build, and YA never runs their CLIs. The patched majors are outside rimraf 5's range | `pnpm why -r glob` shows only `rimraf@5` above it. `grep -rl -e "['\"]rimraf['\"]" -e "['\"]glob['\"]" --include=*.js --include=*.cjs --include=*.mjs node_modules/.pnpm/{google-gax,gaxios,gcp-metadata,google-auth-library,@google-cloud+firestore,firebase-admin}@*/node_modules` prints nothing (2027-01-01) | One of them or YA starts using glob at runtime, or the chain accepts a patched major. `firebase-admin` 14.4+ (inside the push broker's `^14.2.0`) moves to Firestore 9 and GAX 6, which drop rimraf; it also moves `google-auth-library` 10 to 11 on the FCM send path, so it needs push delivery qualification beyond an audit repair. On that upgrade, remove the three glob ignores and the `glob@10>minimatch` override |
| `uuid` buffer bounds ([GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq)) | Only the push broker's `firebase-admin -> @google-cloud/storage` reaches uuid 9, through `gaxios@6` and `teeny-request@9`. Both call `uuid.v4()` with no arguments; the defect needs v3/v5/v6 with a caller-supplied `buf`. Patched only in `>=11.1.1`, outside both parents' ranges | `pnpm why -r uuid` shows only those two parents above uuid 9. `grep -rn uuid node_modules/.pnpm/{gaxios@6,teeny-request@}*/node_modules/{gaxios,teeny-request}/build/src --include=*.js` shows one `require` and one `v4()` call in each (2027-01-01) | Both parents declare uuid `>=11`, or a 9.x patch release appears |
| `css-what` selector delimiter injection and deeply nested selector stack overflow ([GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4), [GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942), [GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff)) | Website build only: `astro -> svgo@4.1.0 -> css-select@6.0.0 -> css-what@7.0.0`. Only repository-controlled SVG/CSS assets are built into static GitHub Pages files, so no untrusted selector reaches it. Patched `css-what >=8.1.0` is outside both parents' `^7.0.0` range | `cd site && npm ls css-what --package-lock-only` shows only the svgo path, and `pnpm why -r css-what` shows none in the workspace. `site/astro.config.mjs` sets no server `output` or adapter (2027-01-01) | `npm view svgo dependencies.css-select` allows 7, or untrusted input reaches the website build. Then update `site/package-lock.json` and remove these |
| `domutils` CPU, stack and feed-size exhaustion on deeply nested or crafted documents ([GHSA-42h4-gpjh-8xhf](https://github.com/advisories/GHSA-42h4-gpjh-8xhf), [GHSA-qx47-vpjg-465w](https://github.com/advisories/GHSA-qx47-vpjg-465w), [GHSA-f3vc-4w2g-4762](https://github.com/advisories/GHSA-f3vc-4w2g-4762), [GHSA-5pwf-qwq7-cwxj](https://github.com/advisories/GHSA-5pwf-qwq7-cwxj), [GHSA-pvqx-4ghw-x6gp](https://github.com/advisories/GHSA-pvqx-4ghw-x6gp), [GHSA-67qx-9g9r-35qr](https://github.com/advisories/GHSA-67qx-9g9r-35qr)) | Website build only: `astro -> svgo@4.1.0 -> css-select@6.0.0 -> domutils@3.2.2`, parsing the same repository-controlled assets. Patched `domutils >=4.1.0` is outside `css-select@6.0.0`'s `^3.2.2` range, and no 3.x fix exists. The workspace has the patched 4.1.2, so these are allowed for the website only | `cd site && npm ls domutils --package-lock-only` shows only the svgo path; the static-site check is the one in the `css-what` row (2027-01-01) | Same as the `css-what` row |

Anything not on this list is untriaged — treat a new advisory as actionable.

`ignoreGhsas` only quiets `pnpm audit`. GitHub's Dependabot alerts for the
same advisories are dismissed per alert, as "vulnerable code not used", with
a comment pointing here. Dependabot also scans manifests outside pnpm. The
table below records additional non-applicable findings, beginning with the
2026-09-28 triage:

| Advisory | Manifest | Why it does not apply | Revisit when |
|---|---|---|---|
| `accelerate` sharded-checkpoint path traversal (GHSA-4j2p-28q2-5m79) | `requirements/stt-known-good-2026-06-16.txt` | The affected functions are `load_checkpoint_in_model` and `load_checkpoint_and_dispatch`. YA's speech workers load models by operator-configured id through `from_pretrained` and never call either function | A speech worker loads raw accelerate checkpoints, or a patched release lands (then bump the pin) |
| `torch` `torch.jit.script` memory corruption (GHSA-rrmf-rvhw-rf47) | same snapshot | Needs crafted input to `torch.jit.script` on the local host; YA only runs inference and never scripts code | Moving the snapshot to torch ≥ 2.13, which also frees the setuptools pin |
| `setuptools` sdist MANIFEST.in bypass (GHSA-h35f-9h28-mq5c) | same snapshot | Affects building sdists on macOS filesystems. The snapshot is a Linux runtime env, and `torch==2.12.0` requires `setuptools<82`, so the patched 83 cannot be pinned | Same torch move |
| `setuptools` Windows legacy wheel path escape ([GHSA-xmj3-9gf7-h52w](https://github.com/advisories/GHSA-xmj3-9gf7-h52w)) | same snapshot | Needs Windows drive-qualified paths in `namespace_packages.txt` during legacy wheel installation. This snapshot is a Linux runtime environment; Torch 2.12.0 also requires `setuptools<82`, excluding the patched 84.1.0 | Supporting this snapshot on Windows, using legacy wheel installation there, or moving Torch so the patched setuptools can resolve |
| `glib` `VariantStrIter` unsoundness (GHSA-wrw7-89jp-8q8g) | `packages/desktop/src-tauri/Cargo.lock` | gtk-rs 0.18 is the last GTK3 binding and Tauri's Linux backend requires it, so no patched `glib` is reachable. Neither the desktop crate nor its Tauri/GTK dependencies iterate string-array variants | Tauri moves its Linux backend off gtk-rs 0.18 |
| `rand` unsound with a custom logger (GHSA-cq8v-f236-94qc) | same `Cargo.lock` | `rand 0.7.3` is used only by `phf_generator` during the build. The defect requires a custom `log` logger that itself draws random numbers | `phf_generator` moves off rand 0.7 |
| `zip` dual-header "zip cloaking" file overwrite ([GHSA-m665-v7pm-7grj](https://github.com/advisories/GHSA-m665-v7pm-7grj)) | same `Cargo.lock`; `packages/mobile-core/Cargo.lock` | Desktop: `zip 4.6.1` comes only from `tauri-plugin-updater` on Windows, which minisign-verifies the downloaded bundle against the configured `pubkey` before `install` extracts it (`channels.rs` calls `download` then `install`); a crafted archive needs the signing key, which could ship a malicious update directly. Mobile core: `zip 8.6.0` is a `libsodium-sys-stable` build dependency that extracts its own minisign-verified MSVC archive on Windows MSVC targets only; nothing is linked into the output. Patched 9.0.5 is outside both parents' declared majors | `tauri-plugin-updater` or `libsodium-sys-stable` accepts zip ≥ 9.0.5, YA extracts other zips, or updates skip signature verification |
| `zip` AES entry HMAC bypass ([GHSA-8hxf-qr8p-62x4](https://github.com/advisories/GHSA-8hxf-qr8p-62x4)) | same two `Cargo.lock` files | AES support is not compiled: the updater depends on zip with `default-features = false`, and `libsodium-sys-stable` enables only `deflate` | Either parent enables `aes-crypto`, or the same zip ≥ 9 move |
| `zip` legacy Shrink/Reduce/Implode ZIP64 size DoS ([GHSA-9hj8-73fh-9963](https://github.com/advisories/GHSA-9hj8-73fh-9963)) | `packages/mobile-core/Cargo.lock` | The legacy decoders are behind the `legacy-zip` feature, which `libsodium-sys-stable` does not enable; the crate is a build dependency only | `libsodium-sys-stable` enables `legacy-zip`, or the zip ≥ 9 move |
| `zip` symlink extraction outside the target directory ([GHSA-hjqx-j4rw-g7xv](https://github.com/advisories/GHSA-hjqx-j4rw-g7xv)) | same | Build-time only: the build script extracts its own minisign-verified libsodium MSVC archive, on Windows MSVC targets only. The desktop updater's `zip 4.6.1` predates the affected range | Same as the zip cloaking row |
| `zip` unbounded symlink-target handling ([GHSA-q7v9-x93c-xqv3](https://github.com/advisories/GHSA-q7v9-x93c-xqv3)) | same two `Cargo.lock` files | Every extracted archive is signature-verified first: the updater bundle against the configured `pubkey`, and the libsodium archive at build time | Same as the zip cloaking row |
| `transformers` `serve` model-pin bypass ([GHSA-p9cj-vqc4-6qf6](https://github.com/advisories/GHSA-p9cj-vqc4-6qf6)) | `requirements/stt-parakeet.txt` (5.17.0); the snapshot's Transformers git build is not flagged, and the same reason covers it | The defect is in the HTTP handlers of the `transformers serve` command. YA never runs that command: its speech workers import Transformers as a library, load models by operator-configured id, and do not set `trust_remote_code` | YA starts `transformers serve`, or the Parakeet environment is next requalified (then pin ≥ 5.25.0) |

The in-place NeMo 2.0.0 add-on (`requirements/stt-nemo.txt`) was deleted on
2026-11-09 rather than triaged. That closes its NeMo checkpoint-loading RCE
advisories, fixed in NeMo 2.6.1/2.6.2, and the `pytorch-lightning` 2.4.0 pin
(GHSA-75m9-98v2-hjpm) it required. `ya-nemo` uses the isolated `stt-nemo`
environment, which pins NeMo 3.0.0; see
[pluggable speech recognition](../../topics/pluggable-speech-recognition.md#stt-env-recovery-before-nemo-spikes).

The patched Python pins in that snapshot (`anyio`, `msgpack`, `pip`) were
dry-run resolved against the live `stt` env before they were committed.

The 2026-10-21 security refresh raises the snapshot's `certifi` pin from
2026.5.20 to 2026.10.19 for
[the compromised emSign CA advisory](https://github.com/advisories/GHSA-6q48-6c7w-9gw2).
Linux/Python 3.12 resolution passes for both the snapshot and its NeMo 2.0.0
constraint consumer, retaining the pinned Torch and Transformers versions.
An isolated Python environment verifies that the affected emSign ECC Root CA
G3 is absent and that `requests` and `httpx` can validate HTTPS with the new
bundle. This pin secures subsequent recovery/NeMo installs; existing speech
environments must update their installed certifi separately. Live environments
were not updated or qualified by this repository change.

The 2026-11-11 CI audit repair resolves `@google-cloud/storage ->
fast-xml-parser` to 5.12.0 within its declared `^5.3.4` range for
[quadratic unterminated stop-node scanning](https://github.com/advisories/GHSA-474x-hrwr-fgx4).
Its required parser helpers move with it; no override, advisory exclusion or
install-script permission is added.

## Automated Dependency Updates

GitHub Dependabot is the sole automated dependency PR source, with **security
updates only**. Dependabot alerts and security updates are enabled in the
repository's GitHub settings. There is no `.github/dependabot.yml` or
`.github/dependabot.yaml`, so routine version updates are not configured.
GitHub can [create security updates without that optional file](https://docs.github.com/en/code-security/concepts/supply-chain-security/about-the-dependabot-yml-file).

`renovate.json` explicitly disables Renovate. Its former weekly minor/patch
updates, automatic development-tool and Action updates, monthly lockfile
maintenance and Dependency Dashboard queue are retired. Routine upgrades are
manual work requested by a maintainer.

A security fix may itself require a patch, minor or major version bump; the
linked vulnerability determines whether it belongs in the automated queue.
Security PRs still require review and passing CI. The independent CI audits
remain enabled, including standalone npm manifests and the STT snapshot.
Dependabot may be unable to generate a fix for some alerts; those require
manual remediation or a documented applicability review.

When reviewing a security PR or making a requested upgrade:

- Workflow runtime inputs (`node-version`, `go-version`, `toolchain`,
  `java-version`) are deliberate; CI runs at the supported Node floor.
- Preserve the parent's supported range for security overrides. A major bump
  to the exact `fast-uri` pin can escape ajv's 3.x range.
- `vite` updates must preserve the client's and desktop's different majors.
  Bump their declared ranges when necessary instead of forcing one target
  version across both importers with a recursive lockfile-only update.
- `@playwright/test` remains below 1.61 until the supported Node floor moves
  past its loader fix. From 1.61, `module.registerHooks` fails to load CommonJS
  dependencies on Node 22.16 through 22.22 and on 23.11 with
  `request for './Parser.js' is not in cache`; Node 22.23 and 24 work.
  `PLAYWRIGHT_FORCE_ASYNC_LOADER` avoids that path but is undocumented.
  The held release also cannot install browsers on Ubuntu 26.04, so jobs that
  run `playwright install` use `ubuntu-24.04`. Lift the runner hold and return
  those jobs to `ubuntu-latest` together after qualifying the new Node floor.
  The hold also pins the bundled Chromium (148 at 1.60), which lags Chrome
  security fixes. Every Chromium launch therefore passes
  `chromiumSandbox: true` (enforced by `scripts/check-chromium-sandbox.mjs`
  in `pnpm lint`), and `artifact:capture`, which renders agent-authored
  pages, uses the system's Google Chrome instead of the bundled build.
- Provider SDK changes follow the [provider refresh](../../topics/provider-refresh.md)
  audit, including the Claude SDK version marker. The optional pixi STT
  environment retains its known-good snapshot and separate inference
  qualification; a passing package resolver is not a GPU runtime test.

Renovate 44's validator requires Node.js `^24.11.0`. Before changing the
explicitly disabled `renovate.json`, validate it with that runtime:

```bash
npx --yes --package=renovate@44 -- renovate-config-validator --strict
```
