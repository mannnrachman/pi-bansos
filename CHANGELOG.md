# Changelog

## [0.9.6] - 2026-12-28

### Added
- **Auto-discover models** ([#19](https://github.com/mannnrachman/pi-bansos/issues/19), reported by @bramikoko) — new zero-cost catalog entries register themselves on every catalog refresh. OpenCode: live-zen free entries with tool support (Responses-routed and tool-less candidates stay out). KiloCode: `:free`-suffixed or `$0`-priced entries with tool support; the dynamic `kilo-auto/*` routers (`-1` pricing) stay out on their own, and a `$0` listing next to a curated `:free` id is de-duplicated (same model twice). Discovered models are named `<Model> (auto)`, take limits/vision/reasoning from the live catalog, are persisted with the catalog cache, and are re-derived on every refresh — a model that vanishes or turns paid drops the same way it arrived. Known-unusable ids sit on a permanent skip list (`jev-1.13-free`, `scaledown/toolcall*`, probe-dead `particle-ai/particle-1:free` and `google/gemma-4-31b-it:free`). New arrivals are logged, and `/bansos refresh-models` shows them immediately.
- **Relay/catalog hardening phases 1–4** (@artefvck, [#18](https://github.com/mannnrachman/pi-bansos/pull/18)) — 60 s header deadline disarmed at headers (long generations no longer die mid-stream to a total request bound), 120 s byte-silence stall watchdog for wedged upstream legs (`BANSOS_STALL_CUT_MS`), serialized catalog refresh with per-source timestamps (failed source keeps its last-known list), and request-id (`x-request-id`) correlation across the whole failover sequence. Plus follow-up warp fixes from the same branch: start-epoch holes closed before first spawn and inside hop, adopted-tunnel revalidation, respawn once on slow cold starts, and canceled discarded response bodies on the failover path.

### Fixed
- **Uncaught-exception crash under Bun/omp** ([#21](https://github.com/mannnrachman/pi-bansos/issues/21), reported by @honglac3579) — `tlsCustomFetch` destroyed the request for an already-aborted signal *before* attaching its `error` listener, so the destroyed request's error had no listener and Bun turned it into a process-level uncaughtException, killing the whole omp host (observed 20× across 6 sessions). The listener is now attached before any `req.destroy()`, turning the abort into a rejection of the pending promise. Regression test: a pre-aborted `tlsCustomFetch` rejects and no uncaught exception fires.
- **Model sweep 2026-12-28** — dropped `seaglass-alpha-free` and `subq-savant-1.4-free` (zen chat answers `410 ModelDeprecated`; both gone from the live catalog) and `meta/muse-ember-1.1:free` (gateway `404`, model unknown; the OpenCode lane keeps `muse-ember-1.1-free`). First auto-discovered entries (keyless chat-verified `200`): `upstage/solar-mini-4-5-free`, `prime-intellect/intellect-4:free`, `~recursive/flint-latest:free`. Curated total is now **19 models: 9 OpenCode + 10 KiloCode**; zero-cost arrivals no longer need a hand-curated release.

## [0.9.5] - 2026-12-10

### Added
- **Cloudflare relay deploy works under Bun** (@artefvck, [#16](https://github.com/mannnrachman/pi-bansos/pull/16)) — the multipart upload now uses named `File` objects (`index.js`, `metadata.json`); Bun drops a `Blob`'s filename, which made Cloudflare reject the deploy with `10021 No such module: index.js`.
- **`/bansos deploy` defaults to Cloudflare** — `/bansos deploy vercel` reaches Vercel explicitly, aliases (`cf`, `workers`) are case-insensitive, and a cancelled selection no longer falls through to the Vercel token prompt (#16).
- **Relay requests bypass the host-wrapped fetch** (#16) — `relayHttpsFetch` sends raw `https.request` straight to the worker (omp's wrapped fetch dropped `x-relay-auth`, so hardened workers answered bare `401`), sets `Host` from the connection target so failover attempts reach the alternate relay, treats `204`/`205`/`304` as bodyless, streams with backpressure, and reloads relay state from disk to retry once with a fresh secret when a redeploy rotated the worker's credential.

### Changed
- **Model sweep 2026-12-10** — OpenCode Zen (`cost=0` catalog + inference probes): added `flint-v1.1-free` (262K/262K), `muse-ember-1.1-free` (1M/270K, vision), and `subq-savant-1.4-free` (4M/4M, vision); dropped `beam-free` and `flint-40b-free` (gone from the catalog); synced `deepseek-v4.1-flash-free` to the upstream-advertised 200K/32K; all 11 OpenCode models answered `200` through the proxy. KiloCode gateway (`isFree=true` + keyless chat probes): added `reflection/beam-contributor` (1M/131K), `recursive/flint-v1.1:free` (262K/235K), and `meta/muse-ember-1.1:free` (1M/524K, vision); dropped `reflection/beam-free`, `baidu/ernie-5.5-flash-preview:free`, and `recursive/flint-v1.0:free` (gone from the gateway). Synced limits: `stealth/glyph-cluster` 256K output, `kilo-auto/free` 32K. Skipped `google/gemma-4-31b-it:free` (cataloged free, but its provider answered `429` on every probe), `scaledown/toolcall:free` (tool-call-only), and `jev-1.13-free` (decision output, no tool support). **Release-check correction (2026-12-10, keyless probes)**: `particle-ai/particle-1:free` — whose probe-burst `429` turned out to be the model dying, not a transient limit — answered `404` and is dropped; `liquid/lfm-3-1.7b:free` stays (verified `200`). Curated total is now **22 models: 11 OpenCode Zen + 11 KiloCode**. Contract tests updated with the new ids and the retired ones moved into the "dead models" assertions.

### Fixed
- **Relay failover hardening** — the 20 s connect deadline only applies to replay-safe requests (catalog/health GETs); an inference POST is never aborted-and-replayed by the timer, so a slow first token cannot cause duplicate delivery. The relay state temp file is created exclusively (`wx`, `0600`).
- **WARP opt-out freshness** — the reactive hop re-reads the persisted `autoHop` flag before the hop and again before re-activating reactive mode (not the dispatch-time snapshot), and the proactive warm-up re-checks the opt-out after its rotation and stops the tunnel if `/bansos warp off` landed during it.
- **Queued rotations are observable** — a `hop()` issued while a cold start is in flight publishes its promise immediately, so `pendingHop()` (and the per-turn 20 s wait) covers the queued rotation instead of racing it.
- **Proxy error paths** — bind failures reject unconditionally (the debug log flag is defined in scope again), and a client disconnect during a non-streaming body read is surfaced through the normal result path instead of escaping the handler.
- **Kilo cooldown vs relay** — a recorded Kilo cooldown only blocks the fallback replay on the direct egress; with an eligible relay configured the replay goes out through the worker's different IP, and the cooldown is preserved if the relay also refuses.
- **WARP start/hop mutex** — `WarpHopEngine` serializes `start`/`hop` through its in-flight promises: `hop()` waits for a cold start before rotating, `ensureStarted()` waits for an in-flight hop, and concurrent hops coalesce. (The adoption probe in `ensureStarted()` is bounded, so a hop issued during it waits behind startup rather than racing it.) A turn in the request lane joins an in-flight hop (`pendingHop()`) instead of giving up after the 20 s pre-dispatch wait and going out on the retired block.
- **Compaction auto-continue is opt-in** — the `session_compact` follow-up now fires only with `BANSOS_AUTO_CONTINUE=1`, so threshold compaction behaves like core pi by default.
- **Kilo fallback hardening** — the fallback and the Kilo lane honor the client disconnect (AbortSignal), `429`/`403` are triaged and recorded, and inherited `max_tokens` / `max_completion_tokens` are clamped to the fallback model's output cap.
- **Relay hardening** — the relay state file is written `0600`; each relay attempt gets a 20 s connect/headers timeout bounding the wait for connection and response headers (draining an error body may still delay the roll); cooling relays are skipped when a healthy candidate exists.
- **Live UA resolution actually reads the disk cache** — `getOpenCodeUA()` loads the persisted dev-wire stamp on an offline start, and a bare `BANSOS_OPENCODE_UA=x.y.z` now expands to the dev-wire stamp (a full UA still passes through). Dead request-listener/cipher constant wiring removed.

### Changed (source layout)
- **Split `index.ts` into modules** — `core.ts` (paths, logging, upstream endpoints, cipher fetch, flood guard), `wire.ts` (v3 fingerprint), `models.ts` (catalog/cache), `stream.ts` (SSE piping), `health.ts` (429/403 triage), `relay.ts` (pool + deploy), `warp-runtime.ts` (engine, reactive/proactive hops), `proxy.ts` (local proxy, injectable transport for tests), `commands.ts` (`/bansos`); `index.ts` is now the factory glue. New `tests/proxy-integration.test.ts` drives the proxy against a fake upstream HTTP server (models list, OpenCode wire rewriting + alias restore, Kilo routing). Suite: **53/53**.

## [0.9.4] - 2026-12-02

### Added
- **Proactive WARP `/64` rotation (`extensions/proactive-hop.ts`, on by default)** — OpenCode meters its free tier per egress IP, so the previous behaviour (wait for the `429`, then hop) always spent a refused turn discovering the wall. The egress now rotates *ahead* of it:
  - **Session start warms the egress** — `warmProactiveWarp()` installs the binaries if needed, starts the tunnel, and registers a fresh `/64` in the background, so the session does not begin on the previous run's (usually spent) block.
  - **Per-turn budget** — `ProactiveHopPolicy` rotates after `rotateAfterRequests` turns on one block (default **20**) or `rotateAfterMs` on it (default **20 min**), whichever comes first, with a 45 s minimum interval and a 60 s backoff after a failed rotation.
  - **Turns wait for a rotation in flight** (bounded to 20 s, `PROACTIVE_HOP_WAIT_MS`) instead of falling back to a direct request on the block being retired; `WarpHopEngine.pendingHop()` exposes the in-flight hop.
  - **Reactive and manual hops reset the budget** (`hopAndTrack`), so a recovery is not immediately followed by a proactive rotation.
  - New opt-outs and tuning: `/bansos warp proactive on|off` (persisted as `warp.proactive` in the state file), `BANSOS_WARP_PROACTIVE=0`, `BANSOS_WARP_ROTATE_EVERY`, `BANSOS_WARP_ROTATE_MINUTES`. `/bansos warp off` and `BANSOS_WARP_AUTO=0` still disable everything WARP-automatic.
  - `/bansos warp status` and `/bansos status` report the rotation state; the WARP menu gained a `Toggle proactive /64 rotation` entry.
  - New `tests/proactive-hop.test.ts` covers the request budget, the wall-clock net, the minimum interval, the failure backoff, the disabled state, and env parsing.
- **Spent `/64` tracking (adapted from Opencode-Unlimited-Limit-Bypass)** — a block that hits the free wall is spent for the rest of its UTC day, and the old code only avoided the block it was leaving, so a hop could land on a sibling block that had already burned.
  - `WarpHopEngine.markBurnt()` / `isBurnt()` / `currentBurnt()` keep a `/64 → UTC day` ledger, pruned on rollover (the allowance resets at 00:00 UTC) and persisted to `burnt-blocks.json` in the WARP data dir, so a restart does not hand a spent block back. `hopInternal` treats a burnt block as not fresh and re-registers instead of accepting it.
  - Attribution: a quota `429` served through the WARP tunnel marks the /64 the attempt actually left from (`markBurnt` on the dispatch-time egress), recorded **before** any recovery decision and independent of whether the hop succeeds. A request that fell back to the direct route says nothing about the block and does not spend it — and a concurrent proactive rotation can never make one attempt's rejection mark a different prefix.
  - A tunnel that comes back on a spent or unchanged block is now reported as `samePrefix` and no longer counted as a rotation by the proactive paths, so they back off instead of resetting the budget. `/bansos warp hop` keeps its explicit "(same block returned by Cloudflare)" message.
  - A block already spent today skips the turn budget: the next turn rotates immediately (still bounded by the rotation backoff, so a failing hop cannot reconnect the tunnel on every request).
  - New `tests/warp-hop.test.ts` case covers the mark, its persistence across an engine restart, the skip of a burnt block mid-hop, and the UTC-day expiry.

### Changed
- **Model sweep 2026-11-30, corrected in the 2026-12-02 release check against the live catalogs** — OpenCode Zen: added `seaglass-alpha-free` (1M/131K, reasoning); dropped `longcat-2.5-free` and `tidepool-alpha-free` (both gone from the live `cost=0` catalog), and `beam-free` (gone from the catalog as of 2026-12-02). KiloCode gateway: added `stealth/glyph-cluster` (256K, reasoning — re-verified keyless `200`; its old sign-in gate is gone); dropped `inclusionai/ling-3.2-flash:free`, `reflection/beam-free` and `particle-ai/particle-1:free` (all `404` keyless, removed from the gateway). `scaledown/toolcall:free` is cataloged at `$0` but stays out: it is a tool-only model that rejects plain chat, same category as `jev-1.13-free`. Curated total is now **19 models: 9 OpenCode Zen + 10 KiloCode**. Contract tests updated with the new ids and the retired ones moved into the "dead models" assertions.
- `package.json` now declares `"type": "module"`, matching the extension sources and the test harness.

### Fixed (review findings on this PR, applied post-merge)
- **Proactive warm-up cannot resurrect `/bansos warp off`** — the opt-out is re-checked before the binary install, and again after `ensureStarted()`; an off that lands mid-start stops the tunnel instead of re-activating proactive mode.
- **Spent-`/64` ledger writes are atomic and merge-aware** — persistence now merges marks another pi/omp process may have written (newest UTC day per prefix wins) and replaces the file via a unique temp file + rename, so concurrent processes cannot clobber each other's marks or leave a half-written ledger.
- **Quota attribution uses the dispatch-time egress** — each WARP-lane attempt captures the /64 it leaves from and a quota wall records exactly that block, independent of any concurrent rotation; the coalesced-hop path can no longer mark the wrong prefix (the `burnCurrent` hop option is replaced by this precise, earlier recording).
- **`ensureStarted()` waits for an in-flight hop** to settle before deciding whether a start is needed, and **adopts an already-running healthy daemon** from another process instead of killing and re-spawning it, so multi-process setups (pi + omp together) stop fighting over port 42901.
- **`/bansos warp status`** now reports `proactive=OFF` from the persisted flag (it previously showed the in-memory policy summary even after an off), and the WARP menu's proactive toggle passes an explicit on/off choice the action handler actually understands.
- README spent-block description qualified: avoidance uses bounded retries (3 registration attempts); if all of them land on spent prefixes the tunnel may finish on a spent block and the turn falls through to the Kilo fallback — retries are not counted as fresh rotations.

## [0.9.3] - 2026-11-23

### Fixed
- **Reactive WARP `/64` hop no longer discarded when the tunnel is slow to become ready** — live-reproduced: after a fresh registration, the first successful Cloudflare trace through the new tunnel can take longer than the 25 s readiness window (`32.5 s` observed), and the hop was declared failed *after* the tunnel came up, throwing away the fresh `/64` and falling through to the Kilo fallback every time (the openhop reference implementation tolerates slow/failed rotations the same way their keeper retries). `hop()` now re-spawns `wireproxy` once and waits a second full readiness window **inside the same attempt** — the fresh registration is never wasted on a slow handshake. If both windows fail, the hop still fails cleanly and the best-effort restart brings the tunnel up on the newly registered `/64`.
- New deterministic regression coverage: slow-readiness hop succeeds via respawn (`tests/warp-hop.test.ts`), plus the both-windows-fail clean-failure path. Suite: **41/41**.
- Live verification (this machine, real Cloudflare/WARP): quota `429` → reactive auto-hop → fresh `/64` → **`200` from OpenCode through the WARP tunnel** (10.9 s, no fallback needed); with a spent `/64`, the Kilo fallback still saves the turn (`200` via `kilo-auto/free`).

## [0.9.2] - 2026-11-21

### Added
- **KiloCode free fallback when a WARP `/64` is already spent** — WARP assigns blocks from a shared pool, so a freshly registered `/64` can still return `429 FreeUsageLimitError` (live-verified: one hop landed on a clean block and returned `200`, while earlier hops landed on spent blocks). After the first hop still fails, the proxy now replays the turn on Kilo's keyless free gateway (`kilo-auto/free` by default) instead of waiting out the upstream countdown.
  - The original request body is used (caller tool names, `tools`, `stream`, and message history are preserved); OpenCode-only fields (`prompt_cache_key`, alias bookkeeping) are stripped.
  - The reply keeps the requested model name in both JSON and SSE (`rewriteModelInJson` / `rewriteModelInSseLine`) and carries `x-bansos-fallback: kilo:<model>`.
  - A successful fallback parks OpenCode for 5 minutes: the next turns skip the known-bad `429` + hop and go straight to Kilo, then probe OpenCode again after the TTL.
  - New opt-outs: `BANSOS_KILO_FALLBACK=0` disables the fallback; `BANSOS_KILO_FALLBACK_MODEL` selects another Kilo free router.
  - New pure helpers in `extensions/kilo-fallback.ts` with 4 unit tests; suite: **39/39**.
- **Live end-to-end proof** — real OpenCode `429` → real WARP hop → `200` from OpenCode on a clean `/64` (9.4 s), and a simulated spent-block `429` → Kilo fallback `200` (model rewritten, streaming and non-streaming, second request skips OpenCode via the circuit).
- **Model sweep 2026-11-21** — OpenCode: added `hy4-flash-free` (1M/65K, vision), `longcat-2.5-free` (1M/262K, vision), `tidepool-alpha-free` (1M/131K); dropped `crouton-alpha-free`, `glm-5.3-flash-free`, `inkling-2-small-free` (gone from the zen catalog). `jev-1.13-free` is cataloged at cost 0 but skipped (decision-only output, no tool support). KiloCode: added six keyless chat-verified-200 models — `reflection/beam-free`, `baidu/ernie-5.5-flash-preview:free`, `inclusionai/ling-3.2-flash:free`, `liquid/lfm-3-1.7b:free`, `particle-ai/particle-1:free`, `recursive/flint-v1.0:free` (back, now `:free`); dropped `dots-studio/dots-3-note-preview:free` and `cohere/north-mini-code:free` (gone). The metered `kilo-auto/{balanced,efficient,frontier,small}` routers stay unregistered. Curated totals: **23 models (11 OpenCode + 12 KiloCode)**.

### Changed
- **Circuit-served turns bypass the OpenCode local guards** (review fix) — the cached Kilo-fallback dispatch now runs BEFORE the per-client rate limiter and the cooldown guard: a turn served by Kilo no longer consumes OpenCode rate-limit budget, and an active OpenCode quota cooldown no longer hides a Kilo gateway that is still alive. If the Kilo attempt fails, the request falls through to the normal OpenCode path with the cooldown preserved.
- `/bansos warp off` now wins over in-flight recovery (review fix) — the reactive hop path re-checks the opt-out before starting the hop and again after the (potentially minutes-long) binary install + hop, so a concurrent `/bansos warp off` (or `BANSOS_WARP_AUTO=0`) cannot be resurrected by a request that was already recovering.

### Fixed
- **Fallback park window no longer extends itself** (review fix) — the 5-minute OpenCode fallback park is set only when a model FIRST enters fallback mode; circuit-served successes used to reset the deadline on every turn, which could keep OpenCode from ever being re-probed while traffic flowed.
- **Unbounded SSE line buffer** (review fix) — `pipeUpstreamStream` now bounds the carry buffer for an unterminated SSE line at 512 KiB and destroys the stream (ending the response) instead of truncating, which would have corrupted the event's JSON payload. Kilo-fallback streams reach this path via the model-name rewrite.
- Contract tests updated to the 2026-11-21 catalogs; suite: **39/39**, plus an end-to-end smoke harness run against the real proxy (fallback dispatch, cached circuit without upstream hits, SSE model rewrite, `Retry-After` clamp 63008→240, cooldown-time Kilo service).

## [0.9.1] - 2026-11-20

### Fixed
- **`429 FreeUsageLimitError` no longer fails the turn with `retry-after-ms=63008000`** — OpenCode hard-fails when a provider's `Retry-After` exceeds its `retry.maxDelayMs` (300 000 ms), and OpenCode free-tier 429s carry countdowns to UTC midnight (~17–23 h). The proxy now clamps **every** `Retry-After` it sends downstream (OpenCode lane, Kilo lane, and local cooldown responses) to `MAX_CLIENT_RETRY_AFTER_SEC = 240 s` via `clampRetryAfterSeconds` / `clientRetryAfterHeader`, while the unclamped upstream hint still drives the internal quota cooldown. This turns `Retry failed after 1 attempts: Provider requested 63008000ms wait…` into a normal retryable 429.
- **Reactive WARP `/64` recovery without `/bansos warp on`** — a quota `429` or IP-flag `403` now auto-hops even when WARP was never enabled manually. The hop uses `warpEngine.hop({ force: true })` so the 45 s manual cooldown cannot block recovery, starts the tunnel from cold, and installs the `wgcf`/`wireproxy` binaries on demand (SHA-256-verified, same as `/bansos warp setup`). After the first successful hop, reactive WARP stays active for the rest of the process without rewriting the state file.
- **One session-rotation retry after a quota 429** — when the hop is unavailable or returns the same `/64`, the proxy still burns the rejected `x-opencode-session` and replays the turn once before surfacing the error.

### Changed
- `/bansos warp off` is now a full opt-out: it also writes `autoHop: false` (clearing the in-memory reactive flag) so automatic recovery stops until `/bansos warp on`. `/bansos warp on` restores `autoHop: true`.
- `BANSOS_WARP_AUTO=0` disables reactive auto-hop; `BANSOS_WARP_AUTO_SETUP=0` disables automatic binary installation. Status bar/menu now show `warp(auto): ON` while reactive WARP is active.
- Tests: new coverage for the downstream `Retry-After` clamp (including the live `63008` / `84111` values) and for cold-start + `force` hop behaviour. Suite: 35/35.

## [0.9.0] - 2026-11-18

### Added
- **Userspace Cloudflare WARP `/64` outbound hop engine (`extensions/warp-hop.ts`)** (adapted from [openhop](https://openhop.cfd/source/) & 9router [#5727](https://github.com/decolua/9router/pull/5727)): optional zero-account, no-root egress rotation for OpenCode free-tier quota (`429 FreeUsageLimitError`) and IP-block (`403 abusive traffic`) walls in both **pi** and **OMP**.
  - `/bansos warp setup` downloads official `ViRb3/wgcf` and `windtf/wireproxy` releases into `<agentStateDir>/bansos-warp/bin/` (`~/.pi/agent/` or `~/.omp/agent/`), verifies SHA-256 against release `checksums.txt`, and unpacks `.tar.gz` in pure Node/Bun with zero external dependencies.
  - `normalizeWireguardProfile` splits `wgcf`'s comma-joined `Address`/`DNS` lines for `wireproxy` compatibility and pins the tunnel interface to dedicated **IPv6 `/64`** (`Address`, `DNS`, `AllowedIPs`) — avoiding WARP's shared `/24` IPv4 CGNAT pool even on IPv4-only host networks, while keeping host browser/system traffic untouched.
  - `openProxyTlsTunnel` + `tlsCustomFetch` tunnel HTTPS over `127.0.0.1:42901` (`HTTP CONNECT`) and negotiate TLS explicitly with `OPENCODE_CIPHER_LIST`, preserving OpenCode's required BoringSSL JA4 fingerprint (`5b57614c22b0`) through the proxy.
  - Automatic `/64` hop + session burn & transparent request retry (up to `maxHops = 2` per turn, 45 s cooldown between hops, `wgcf-account.toml.bak` rollback on registration failure) when `/bansos warp on` is active; manual rotation anytime via `/bansos warp hop`. Also supports custom proxy URLs via `BANSOS_OPENCODE_PROXY`.
- **Bypass all 5 OpenCode client-fingerprint gates** (9router [#5725](https://github.com/decolua/9router/pull/5725) / [#5690](https://github.com/decolua/9router/issues/5690)):
  - **Gate 1 (per-client session isolation)**: `openCodeSessions` now isolates `ses_…` pools per downstream client (`User-Agent` + auth digest, or native `x-opencode-session`) with value-matched eviction (`burnOpenCodeSession`) so multiple apps sharing one proxy port no longer exhaust a single session pool.
  - **Gates 3 & 5 (Claude Code & Codex pair gates)**: added `ReportFindings` (paired with `ScheduleWakeup`/`DeferredToolPlaceholder`) and `exec_command` (paired with `write_stdin`) to `GATED_TOOL_NAME_RE` (`run_command*` wire aliases).
  - **Gate 4 (name+schema fingerprints)**: added `GATED_NAME_SCHEMA_RULES` concealing `Edit`/`edit` (`old_string`/`new_string` → `file_edit`) and case-sensitive `Read` (`file_path` → `file_read`).
- **Transient `429 overloaded` classification & auto-retry** (9router [#5583](https://github.com/decolua/9router/pull/5583)): `classifyUpstreamError` now distinguishes `429 "The inference service is overloaded"` (`"overload"`) from real quota 429s. Transient overload responses are retried automatically in-place (up to 8 attempts, `800 → 4000 ms` abortable backoff) without burning the session or locking the model into a 90 s–15 min quota cooldown.

### Fixed
- **Non-`_pi` tool-alias restoration & multi-turn history rewriting**: `pipeUpstreamStream` and non-stream responses previously matched only `/([A-Za-z0-9_-]+)_pi\b/g`, leaving `run_command`/`run_command_2` aliases un-restored on tool calls. `buildAliasRestorer` now restores all wire aliases (`*_pi`, `run_command*`, `file_edit*`, `file_read*`) longest-first across arbitrary SSE byte splits, and `aliasChatHistoryToolCalls` / `aliasResponsesHistoryItems` rewrite prior-turn `tool_calls` and `function_call` items back to their wire aliases on follow-up turns.
- **Node ESM + Bun dual-runtime test & module resolution**: explicit `.ts` relative specifiers in `extensions/index.ts` and a shared `tests/_transpile.ts` helper (`module.stripTypeScriptTypes` with `Bun.Transpiler` fallback) let the entire 33-test suite run natively under both `npm test` (`node --test`) and `bun test` (`omp`).

## [0.8.1] - 2026-11-07

### Fixed
- **TLS ClientHello JA4 cipher-list gate (`429 FreeUsageLimitError` on Node.js)**: OpenCode's edge fingerprints the TLS ClientHello JA4 cipher-list hash (`5b57614c22b0`, BoringSSL/Bun order — see 9router `opencodeTlsClient.js` and [#5297](https://github.com/decolua/9router/pull/5297)). In 0.8.0, the direct OpenCode path (`https.request`) sent Node's default OpenSSL cipher list, which the edge rejected on every request with a fake `429 FreeUsageLimitError` even on a clean IP, while `opencodeDirectFetch` passed an `undici@8` `Agent` incompatible with Node 22's built-in `fetch` (`UND_ERR_INVALID_ARG: invalid onRequestStart method`). Direct OpenCode requests now pass `ciphers: OPENCODE_CIPHER_LIST` and `agent: false` to Node's built-in `https.request` (matching the BoringSSL JA4 cipher hash with zero external dependencies; `undici` removed from `package.json`).
- **`prompt_cache_key` placement**: moved `prompt_cache_key` out of `opencodeHeaders()` and into `transformOpencodeBody()` as a JSON body field on the chat completions path.
- **Session rotation + synthetic `Retry-After` guard on OpenCode 429s** (9router [#5297](https://github.com/decolua/9router/pull/5297)): OpenCode attaches a synthetic `Retry-After` counting down to `00:00 UTC` (~16–22 h) on every `FreeUsageLimitError`, including minute-long congestion waves and single burned sessions. `noteUpstreamResponse` now immediately rotates `openCodeSession` on a 429 and ignores multi-hour (`> 300 s`) hints for OpenCode so a single transient 429 cools down for 90 s instead of wedging the model for the rest of the day.

### Added
- **Model sweep 2026-11-07** (all 11 OpenCode models live-verified HTTP 200 from Node.js): added `iceman-free` (262K ctx / 131K out, reasoning) and `inkling-2-small-free` (1M ctx / 131K out, vision + reasoning). Dropped `pulse-alpha-free` (removed from `/zen/v1/models`, answers `400 Model is unavailable`). Updated context/output limits from live `/zen/v1/models` metadata for `beam-free` (1M/131K), `crouton-alpha-free` (1M/270K, vision), and `flint-40b-free` (262K/65K). KiloCode's new `liquid/lfm-3-1.7b:free` probed 429 on shared pool and stays excluded. Catalog: 18 → 19 (11 OpenCode + 8 KiloCode).

## [0.8.0] - 2026-11-06

### Added
- **v3 wire fingerprint** (9router [#5381](https://github.com/decolua/9router/pull/5381), live-verified 200): the ~Nov 1 gate turn rejects the old client shape with `429 FreeUsageLimitError`. Free-tier requests must now carry the v2 CLI dev wire: UA `opencode/dev/0.0.0-dev-202610272228/opencode` (auto-tracked from npm releases, env override unchanged), `x-opencode-client: opencode` (was `desktop`), a per-request `x-opencode-request: msg_<id>` (required again after the v2 gate rejected it), all four session headers (`x-opencode-session`, `x-opencode-session-id`, `x-session-affinity`, `X-Session-Id`), and `prompt_cache_key` bound to the session.
- **`terminal` tool-name gate** (9router [#5328](https://github.com/decolua/9router/pull/5328)): upstream textually scans `tools[]` and 429s any declared tool name containing the substring `terminal` (case-insensitive). Both the chat and responses lanes now alias such declarations to `run_command`/`run_command_2`/… on the wire (existing collision aliases keep `*_pi`), with responses mapped back on the reply path as before.
- **Fresh TLS connection per direct OpenCode request**: keep-alive socket reuse (undici pool) let one flagged `(ip, session)` pair poison every request riding that connection into a 429 cascade. Direct OpenCode calls now opt out of the connection pool via a dedicated undici `Agent` (new runtime dependency); relay lanes are untouched.

### Changed
- **`Retry-After` cap raised to one UTC quota day (24 h)**: OpenCode's daily 429s now carry real ~22 h countdowns to UTC midnight (9router [#5297](https://github.com/decolua/9router/pull/5297)/[#5368](https://github.com/decolua/9router/pull/5368)); the old 1 h cap made the client hammer a spent bucket for the rest of the day.
- **Model sweep 2026-11-06** (live catalogs + probes): OpenCode added `crouton-alpha-free` and `pulse-alpha-free` (catalog-listed; chat-verify pending — probe egress quota-held to UTC midnight; core models confirmed alive via a community gateway reading the same upstream, independently by 9router PR #5381). KiloCode shed most of its free list — dropped `recursive/flint-v1.0:free`, `xingchen-agi/xing4.0-29b-a4b:free`, `nvidia/nemotron-3-super-120b-a12b:free`, `nvidia/nemotron-3.5-content-safety:free` and `poolside/laguna-s-2.1:free`; all 8 survivors chat-verified 200. Catalog: 21 → 18 (10 OpenCode + 8 KiloCode).
- Tests: new `tests/opencode-wire.test.ts` covers the v3 headers (UA dev-wire shape + env override, four session headers, per-request id minting, cache-key binding, project-id shape) and the `terminal` aliasing on both lanes; catalog suite asserts the 2026-11-06 lists; cooldown suite asserts the 24 h hint cap. Suite: 25/25.

## [0.7.2] - 2026-10-26

### Added
- **`<env>` fingerprint marker** (9router [#5222](https://github.com/decolua/9router/pull/5222), live-bisected): the free-tier gate requires the CLI's `<env>` environment block in the system content — a foreign prompt without it answers `429 FreeUsageLimitError` regardless of headers/UA/session, i.e. it masquerades as a quota error. pi-bansos now appends the block to the effective system prompt on both the chat and responses lanes; a prompt already carrying `<env>` passes through untouched. Canonical Linux `shell` wording stays (upstream also accepts the platform variants, 9router #5157).
- **Session freshness**: upstream decodes the `ses_` timestamp and 429s sessions older than ~30 days (-34d → 200, -100d → 429, same PR). A long-lived pi/OMP process now re-mints its session weekly (`SESSION_MAX_AGE_MS = 7d`), keeping prompt-cache affinity inside the window.
- **Model sweep 2026-10-26** (live catalogs + probes): OpenCode catalog dropped `minimax-m3.1-flash-free`, `nemotron-3-ultra-free`, `longcat-2.5-preview-free`, `cat-jam-free`; added `flint-40b-free` (catalog-listed, not yet chat-verified — probe IP quota-held). KiloCode added `recursive/flint-v1.0:free` (chat 200, 262K text-only); dropped `minimax/minimax-m3.1-flash:free` (404) and `thinkingmachines/inkling-small:free` (404). `liquid/lfm-2.5-2.6b:free` and `poolside/laguna-xs-2.1:free` are back in the catalog but still 429 on probe — stay dropped. Catalog: 25 → 21 (8 OpenCode + 13 KiloCode).

### Changed
- `deepseek-v4.1-flash-free` context window 200K → 320K (measured ~330k reject ceiling, 9router [#5179](https://github.com/decolua/9router/pull/5179)).
- Tests: catalog suite asserts the 2026-10-26 lists; new `tests/opencode-env.test.ts` covers `<env>` injection (append/unshift/block-array/responses/passthrough). Suite: 20/20.

## [0.7.1] - 2026-10-23

### Added
- **Upstream 429/403 triage with reactive cooldowns** (`extensions/upstream-health.ts`): upstream refusals are now classified from their bodies instead of streamed to the session as opaque failures. `429 FreeUsageLimitError` / "Rate limit exceeded" = quota → per-model cooldown (90 s base, ×2 escalation, 15 min cap, server `Retry-After` honored and capped at 1 h); `403 "abusive traffic from this IP address"` = egress IP flagged → whole-upstream cooldown (5 min base, escalating) that fails fast with a switch-egress hint while no relay is active; `403 FreeTierError` "within OpenCode" = shape gate → surfaced as-is with an error log (deterministic — every retry fails identically, so no cooldown). Requests during a cooldown fail fast (429/503 + `Retry-After`) with the reason spelled out, instead of replaying the same refusal to the upstream. Previously a direct-mode 429 was piped straight through with no backoff and no distinction between "model out of quota" and "this IP is flagged".
- Research basis: OpenCode's free limits are dynamic, deliberately unpublished, and metered per account/workspace/network ([#55816](https://github.com/anomalyco/opencode/issues/55816), [#56719](https://github.com/anomalyco/opencode/issues/56719) — shared/CGNAT IPs get flagged because of other users); error-axis taxonomy live-verified by the community ([opencode-unlimited-proxy docs](https://github.com/ebouther/opencode-unlimited-proxy/blob/main/docs/free-tier-gates.md), [9router #4983](https://github.com/decolua/9router/issues/4983)). Live smoke on 2026-10-23: real `429 FreeUsageLimitError` (upstream `Retry-After: 45918`) → next request fail-fasted locally with the cooldown reason and `retry-after: 3600`, zero upstream hits.

### Changed
- Local-guard 429s now carry a `Retry-After` header and `retry_after_secs` in the body so clients back off to the real reset instead of polling.
- Quota cooldowns are recorded only from direct-egress answers: a 429 that survived relay rolling arrived via the direct fallback, and a healthy relay may hold its own per-IP budget. The egress IP-flag fail-fast is skipped while a relay is active (the relay is a different egress; `relayFetch` runs its own failover).
- 2xx answers clear both the model's quota cooldown and the egress flag (`recordSuccess`).
- Tests: `tests/upstream-health.test.ts` (classification from real captured bodies, `Retry-After` parsing incl. HTTP-date + clamp, per-model isolation, escalation, egress-wins-over-quota, success reset). Suite: 15/15.

## [0.7.0] - 2026-10-20

### Added
- **Cloudflare Workers relay deploy** ([#13](https://github.com/mannnrachman/pi-bansos/issues/13)): `/bansos deploy` now offers Cloudflare (recommended) alongside Vercel. Free plan, no credit card; 100 K requests/day covers a heavy agentic day 20–50×. One command resolves the account, uploads a module worker, enables workers.dev routing, and activates the relay; a post-upload failure deletes the script so no worker with an embedded secret lingers. Deploy design adapted from [trefeon/pi-freeflow](https://github.com/trefeon/pi-freeflow) (MIT).
- **Hardened relay worker**: per-deployment random 32-byte secret (`x-relay-auth`, constant-time compare, `401` without match), method + 32 MB payload guards, private/loopback-host and embedded-credential checks, hop-by-hop header stripping, and a strict two-upstream allowlist (`opencode.ai`, `api.kilo.ai`). Relay secrets are stored per relay in the state file and sent automatically.
- **403-aware relay failover**: a 403 through a relay now cools that relay down (90 s base, escalating) and rolls to the next candidate, matching OpenCode's new IP-level block (403 *"abusive traffic from this IP address"* — distinct from a fingerprint `FreeTierError`). Previously 403 was treated as a terminal client error.

### Changed
- **Model sweep 2026-10-20** (live probe, full fingerprint, of every registered id): OpenCode deprecated muse-spark-1.3/1.2, space-bunny and ll-alpha (`410`); step-5-preview and ling-3.0/3.1 are upstream-unavailable (`400`). Added catalog-listed `beam-free` and `minimax-m3.1-flash-free` (named by space-bunny's deprecation notice as its replacement) — not yet chat-verified because the probe IP hit the new IP-level block; the fingerprint itself passes. KiloCode added `minimax/minimax-m3.1-flash:free` and `xingchen-agi/xing4.0-29b-a4b:free` (both chat 200); removed `stealth/glyph-cluster` and `stealth/cat-jam` (401 sign-in required), `poolside/laguna-xs-2.1:free` (consistent 429) and `liquid/lfm-2.5-2.6b:free` (consistent 504). Catalog: 32 → 25 (11 OpenCode + 14 KiloCode).
- Catalog regression tests now assert the live 2026-10-20 free lists and that every dropped id stays dropped.

## [0.6.4] - 2026-10-16

### Added
- Eight chat-verified free models: OpenCode DeepSeek V4.1 Flash, GLM 5.3 Flash, Cat Jam, LL Alpha, and Nemotron 3.5 Super VL; Kilo Nemotron 3.5 Super VL, Glyph Cluster, and Cat Jam.
- Live checks through pi with tools disabled and with `read` enabled; catalog regression tests cover registration, upstream routing, paid-model exclusion, and Muse's unchanged Responses API.
- Model limits and input modalities follow the provider catalogs. Glyph Cluster may return transient 503 errors; Kilo stealth/NVIDIA free endpoints may retain prompts or use them for training.

## [0.6.3] - 2026-10-16

### Fixed
- npm installable release of the [0.6.2] SSE framing fix ([#12](https://github.com/mannnrachman/pi-bansos/issues/12)). Identical code. The `0.6.2` upload was accepted by the registry but never finalized (stage-locked / `409` on republish), so `0.6.3` is the version users should install. Git history keeps the original `0.6.2` fix commit; there is no separate code delta for `0.6.3`.

## [0.6.2] - 2026-10-16

### Fixed
- Preserve SSE line terminators and empty event separators when restoring tool aliases, fixing malformed event JSON with default tools ([#12](https://github.com/mannnrachman/pi-bansos/issues/12)).
- Decode UTF-8 incrementally with a per-stream `StringDecoder` so characters split across network chunks remain intact, including the final decoder flush.

### Tests
- Added chunk-boundary regression tests covering LF, CRLF, Unicode, empty separator lines, an unterminated final line, and no-alias passthrough. Each alias fixture runs as one chunk, at every two-chunk byte split, and in one-byte chunks.

### Note
- This version never became installable on npm (registry staging lock). Use **`0.6.3`**.

## [0.6.1] - 2026-10-15

### Fixed
- Republish of 0.6.0 — identical code. The 0.6.0 upload was accepted by npm (HTTP 202) but never finalized on the registry (stuck in staging >25 min, then permanently stage-locked), so it never became installable. No code changes: the v2-gate port ships here.

## [0.6.0] - 2026-10-15

### Fixed
- **OpenCode free-tier 403 wave #2 (v2 gate, 2026-10-14)**: upstream moved the free tier off `/zen/v1` — every free request there now 403s (`FreeTierError`), matching 9router PR #4842. Live-bisected the new gate and ported the extension to it:
  - Endpoint: inbound `/v1/*` is rewritten to `/inference/v1/*`; muse-class (Responses) models route to `/inference/v1/responses`. `/zen/v1/models` still answers and remains the catalog source.
  - Headers: `x-opencode-session-id` must now accompany `x-opencode-session` (both, equal); `x-opencode-request` is **rejected** and no longer sent on the inference surface.
  - Tools: the gate now requires opencode's own `read` + `shell` with exact descriptions and parameters schemas (embedded verbatim from `packages/core/src/tool/plugin/{read,shell}.ts`); stub descriptions fail. Caller tools whose names collide with real opencode tools (`bash`, `glob`, `grep`, `edit`, `write`, …) are aliased `*_pi` on the wire and restored in the response (stream + non-stream).
  - `tool_choice` is no longer force-set to `"none"`.
- Verified live: 7/9 OpenCode chat models 200 through the proxy with colliding caller tools, both muse models 200 on the responses surface, real `pi -p` end-to-end OK. `ling-3.1/3.0-flash-fin-free` remain upstream-side unavailable (400 "Model is unavailable", not gate).

## [0.5.1] - 2026-10-13

### Fixed
- README model tables synced to the actual 0.5.0 catalog (24 models: 11 OpenCode + 13 KiloCode) — the published 0.5.0 README still showed the old 29-model tables.

## [0.5.0] - 2026-10-13

### Fixed
- **OpenCode free-tier 403 wave (gate 1.19.0)**: upstream now validates the embedded timestamp inside the `ses_`/`msg_` ID prefixes (root cause per 9router PRs #4782/#4786/#4787 — non-OpenCode clients sending SHA-256-derived or static prefixes get classified as non-OpenCode traffic). Our generation was already structurally correct; it is now a **verified bit-exact port** of `Identifier.create()` (`packages/schema/src/identifier.ts` @ 1.19.0): sessions = `Identifier.descending` (`~(ts*4096+counter)`), messages = `Identifier.ascending` (`ts*4096+1`), prefix = low 48 bits as 12-hex. Verified bitwise-equal to upstream across 500 timestamp samples; live e2e: 6/6 OpenCode models 200 through the proxy (ling-3.1/step-5 remain upstream-flaky, unrelated).
- Gate fingerprint elements confirmed still required and present: UA tracking the live release (now `1.19.0`), 40-hex project id, `bash`+`read` tool pair, `x-opencode-client: desktop`, streaming payloads.

## [0.4.15] - 2026-10-09

Session log: full catalog sweep of both gateways (live `/models` diff + per-model inference verification through the proxy), then 5 drops and 1 addition.

### Added
- OpenCode `step-5-preview-free` — new in the live catalog, chat 200 via the proxy (62–67 reasoning tokens per reply, SSE pass-through clean). Upstream is flaky: intermittent 502 "Endpoint is unavailable" between healthy calls, so expect occasional retries.

### Removed
- Kilo `stepfun/step-3.7-flash:free`, `inclusionai/ling-3.0-flash-sante:free`, `qwen/qwen3.8-27b:free`, `apodex/apodex-1.1-mini:free` — gone from the live gateway catalog (exact-id 404 / "model does not exist").
- OpenCode `fledge-alpha-free`, `mimo-v2.5-free` — still in the upstream catalog but inference-rejected ("Model not supported"); dead weight, dropped.

### Rejected after live testing (2026-10-09)
- OpenCode `exo-free` (410 deprecated), `jev-1.13-free` (ModelProtocolUnsupported).
- Kilo transient 429s (`poolside/laguna-*`, `thinkingmachines/inkling-small`) and Nvidia 5xx/ResourceExhausted spikes are rate-limit noise, not model death — all stay registered.

## [0.4.14] - 2026-10-05

Session log: catalog sweep 2026-10-05 (4 new models, 1 dead), zen free-tier gate root-caused and fingerprint hardened, and relay failover added.

### Added
- OpenCode `ling-3.1-flash-free`, `fledge-alpha-free`, `longcat-2.5-preview-free` — catalog IN, chat 200 via the proxy (specs conservative: upstream publishes none).
- Kilo `apodex/apodex-1.1-mini:free` — reasoning-first research/forecasting mini (262K ctx / 236K out, text-only, `reasoning` field verified live).
- **Live UA tracking**: the gate `User-Agent` version now follows the live `opencode-ai` npm release (background refresh at startup, disk cache, `BANSOS_OPENCODE_UA` env override, pinned `1.18.31` fallback) — a stricter gate can no longer strand users on a stale version.
- **Relay failover with escalating cooldown**: a relay that answers 429/408/5xx or drops the socket now cools down (429 → 90 s base, transport → 30 s, ×2 per consecutive failure, cap 15 min) and the request rolls to the next healthy relay, falling back to direct when the pool is exhausted. Previously a rate-limited relay surfaced its 429 straight to the session and a dead relay only fell back direct on a fetch *throw*. Client-error 4xx (except 429/408) return as-is: they are the payload's fault, not the relay's. Verified end-to-end with a simulated 429 relay rolling over to a pass-through relay. (A `spread` round-robin mode was prototyped and dropped: Vercel relays share one NAT egress pool, so extra relays add no per-IP diversity — failover alone is the real fix.)

### Changed — free-tier fingerprint hardened
- Fingerprint tool set expanded to the full sextet `{bash, glob, grep, read, edit, write}` (bisect showed `bash`+`read` is the minimum the gate requires).
- Injected decoy tools now set `tool_choice: "none"` on the chat wire: the model can no longer burn a reply calling tools that don't exist downstream. Caller-declared tools are unaffected — pi sends its own list, which marks them present and skips injection.
- `x-opencode-project` now sends a 40-char hex project id (was `"global"`) plus `x-session-affinity`, `b3`, and `traceparent` distributed-tracing headers — the shape real opencode clients emit.

### Fixed
- **Root-caused the OpenCode free-tier 403 gate**: beyond the UA/session fingerprint, the payload must carry the `bash` + `read` tool pair. Our fingerprint always satisfies it — `ling-3.1-flash-free` initially looked 403-gated but passes with the standard payload; it is now registered.

### Removed
- Kilo `inclusionai/ling-3.0-flash-fin:free` — gone from the live catalog (replaced by the OpenCode-side `ling-3.0-flash-fin-free`, which stays).

### Rejected after live testing (2026-10-05)
- OpenCode `jev-1.13-free` (500 upstream), `deepseek-v4-flash-free` (400 Model is unavailable).

## [0.4.13] - 2026-09-28

Everything from the Sept-28 working session: issues #5/#6/#7 (PRs #8/#9), the KiloCode 401 fix, catalog sync, per-host state files, and this README/CHANGELOG cleanup.

### Added — issue #5: instant startup via model-catalog caching

- **Model catalog caching (#5)** — startup registers models from the last-known catalog (`bansos-models.json` in the host's agent dir) **without waiting on upstream**, then refreshes in the background; a failed refresh keeps the previous catalog (a flaky connection no longer degrades startup). First run with no cache still fetches once from both upstreams.
- **`/bansos refresh-models`** — forces a catalog re-fetch; warns when it fails so you know the list may be stale.
- OpenCode `space-bunny-free` (stealth free model: reasoning, 1M context, 524K max output, text+image). Catalog IN; inference 200.
- Kilo `qwen/qwen3.8-27b:free` (reasoning, 262K context, text+image).

### Added — issue #7 via PR #9: status bar & silent startup

- **`/bansos hide` / `/bansos show`** (and a menu item) toggle the `bansos` TUI status-bar entry. Saved as `statusBar` in the relay state file; default shown.
- `/bansos status` also reports the proxy address or bind error and the number of models found at startup.
- Startup failures (no models found, proxy bind failure) no longer print on stderr; the status bar shows `bansos: proxy down` / `bansos: no models` and `/bansos status` has the detail. `BANSOS_DEBUG=1` prints them again.
- Each `/bansos` change re-reads the state file when it saves, applies only that change, and writes atomically (temp file + rename), so it no longer overwrites settings another running pi/OMP process changed in the meantime with its stale copy. Saving creates the agent dir if missing; a failed save is reported and the change is not applied.

### Fixed — issue #6 via PR #8: proxy port & listener hygiene

- **`MaxListenersExceededWarning: 11 listening listeners added to [Server]`** — the port bump registered a new `listening` callback per busy port; it now scans with one `listening`/`error` handler pair.
- **One proxy port per session** — every session start (OMP runs task subagents in-process) bound its own proxy, and a subagent's shutdown closed it. Sessions bound to the same loaded extension now share one proxy; it is `unref`'d and lives until the process exits, except that pi's `/reload` (which re-imports the extension) closes it first so the reloaded copy can bind again instead of leaking a port.
- **Requests sent to the wrong port when 18080 was taken** — the provider was first registered at `BANSOS_PORT` and re-registered at the bumped port on session start, but OMP keeps the session's already-resolved model URL, so chat requests kept going to the taken port (usually another process's proxy, or nothing). The proxy now binds at load and the provider is registered with the real port.

### Fixed — KiloCode 401 `INVALID_TOKEN`

- Requests no longer send the stale `Authorization: Bearer kilo-free` header; the free gateway is keyless and now rejects placeholder tokens with 401. Both the catalog fetch and chat proxying were affected — every Kilo model failed health-check and chat until this was dropped. Verified live after the fix: catalog 200, `north-mini-code:free` chat 200 via pi.

### Changed — per-host state files (pi vs OMP)

- Relay state **and** the new catalog cache now resolve per host: pi → `~/.pi/agent/`, OMP → `~/.omp/agent/`, detected from the extension's real install path with a process-name basename fallback for symlinked installs (OMP npm plugins are often symlinks into a repo checkout, so realpath alone misroutes to pi). Previously both were hardcoded to `~/.pi/agent/` — OMP users couldn't find their relay state. Each host now keeps its own files; deleting one leaves the other untouched.

### Removed — dead Kilo models

- Kilo `minimax/minimax-m3:free`, `minimax/minimax-m2.7:free`, `thinkingmachines/inkling:free` — gone from the live catalog. `openrouter/free` stays but is now **pinned**: absent from `/models` since 2026-09-28, yet chat completions still serve it (200), so catalog filtering alone would drop a working model.

### Docs

- README restructured with a clear header hierarchy (Contents, Features, Models, Install, Update, Usage → Commands/Environment variables, Relay → deploy, Data files, Notes, Uninstall, License). Model tables now state the real facts: **26 total (9 OpenCode + 17 Kilo)**, `space-bunny-free` and `qwen/qwen3.8-27b:free` in, three dead Kilo models out, `openrouter/free` pinning explained, and a new **Data files** section documents per-host state paths.

## [0.4.12] - 2026-09-22

### Fixed
- Startup chatter no longer prints on stderr during `pi` or `pi -p` (health checks, registered-model list, listen, relay status, shutdown). Failures still print. Set `BANSOS_DEBUG=1` for relay and rate-limit warnings.

## [0.4.11] - 2026-09-22

### Added
- OpenCode `mimo-v2.6-flash-free` (chat, vision). Catalog IN; inference ping 200. Specs from models.dev (200K / 32K).
- README **Update** section: pi `pi update npm:pi-bansos` / `--extensions`; OMP npm plugins via `omp install pi-bansos --force` (marketplace `plugin upgrade` does not apply).

## [0.4.10] - 2026-09-18

### Fixed
- **OpenCode free models 403 `FreeTierError`** — Zen now fingerprints the official client. Proxy sends `User-Agent: opencode/1.18.31`, canonical `ses_`/`msg_` ids, `Bearer public`, injects tool quartet `{bash, glob, grep, read}`, forces `stream: true`, and for Muse Responses sets `store: false` + strips prior reasoning items

## [0.4.9] - 2026-09-07

### Added
- OpenCode `muse-spark-1.3-contributor-free` (Responses API) and `ling-3.0-flash-fin-free` (chat). Verified against live Zen catalog + inference ping.
- KiloCode `inclusionai/ling-3.0-flash-sante:free` and `inclusionai/ling-3.0-flash-fin:free`.

### Removed
- OpenCode `hy3-free` and `laguna-s-2.1-free` — catalog OUT, inference 401 `Model is not supported`.
- KiloCode `tencent/hy3:free` (404 unavailable) and `meituan/longcat-2.0-free` (paid only).

## [0.4.8] - 2026-08-27

### Fixed
- **`omp install` hangs after "Installed"** — proxy HTTP server no longer starts in the extension factory (which runs during install / `--list-models`). Bind is deferred to `session_start`; `session_shutdown` still closes it. Catalog health-check + `registerProvider` stay in the factory.

### Added
- 5 new KiloCode free models: `minimax/minimax-m3:free`, `minimax/minimax-m2.7:free`, `thinkingmachines/inkling:free`, `thinkingmachines/inkling-small:free`, `meituan/longcat-2.0-free`. Catalog now 26 models (7 OpenCode + 19 KiloCode).

### Changed
- Updated KiloCode model specs to match live catalog (Dots3-Note max output 460K, Nemotron 3 Super max output 236K, LongCat 2.0 context 1M).
- Added vision (image input) flags for `stepfun/step-3.7-flash:free`, `dots-studio/dots-3-note-preview:free`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`, `openrouter/free`, `nvidia/nemotron-3.5-content-safety:free`, `minimax/minimax-m3:free`, `thinkingmachines/inkling:free`, `thinkingmachines/inkling-small:free`.
- Enabled reasoning for `stepfun/step-3.7-flash:free`, `poolside/laguna-xs-2.1:free`, `liquid/lfm-2.5-2.6b:free`.
- Renamed `Step 3.7 Flash Free` → `Step 3.7 Flash Free`, `Liquid LFM 2.5 2.6B Free` label updated.

### Removed
- OpenCode `x-preview-f-free` (Ox Alpha Free) — dropped from live catalog.

## [0.4.7] - 2026-08-21

### Added
- Verified free models from OpenCode Zen and KiloCode Gateway for a 22-model catalog.
- Muse Spark 1.2 Contributor Free with OpenAI Responses API support.
- KiloCode Dots3-Note Preview Free.

### Changed
- Show OpenCode/KiloCode labels in the shared `bansos` provider.
- Separate OpenCode and KiloCode local rate-limit buckets.
- Document Muse's API difference and manual verification steps.

### Removed
- OpenCode DeepSeek V4 Flash, North Mini Code, and Ling 3.0 Flash after direct inference failures.

## [0.4.6] - 2026-08-14

### Added
- 5 new KiloCode free models: `nvidia/nemotron-3.5-lightning:free`, `nvidia/nemotron-3.5-content-safety:free`, `tencent/hy3:free`, `liquid/lfm-2.5-2.6b:free`, `poolside/laguna-s-2.1:free` (specs verified against the live KiloCode API).

### Removed
- `poolside/laguna-m.1:free` — no longer exists in the KiloCode API.

## [0.4.5] - 2026-08-14

### Changed
- Removed the retired MiMo upstream and ignored local Pi subagent artifacts.
- Added OpenCode CLI fingerprint headers for more reliable free-model requests.
- Kept relay state outside the package directory so npm updates preserve it.

## [0.4.4] - 2026-08-05

### Fixed
- **Vercel relay deploy fails with "Function Runtimes must have a valid version"** — vercel.json no longer declares a `functions.runtime`; relay worker runs on `runtime: "edge"`. Deployment now succeeds instead of ERRORing in build
- **Vercel relay rejects large `max_tokens`** — requests with `max_tokens > 131072` through the relay returned 400 "Upstream request failed" (Vercel response size/duration limits). Added `RELAY_MAX_TOKENS` clamp at the relay layer: only activated when relay is enabled, direct mode stays unconstrained, and model config (`KNOWN_MODELS`, e.g. `deepseek-v4-flash-free` at 384000) remains accurate

### Changed
- Relay worker runtime: `nodejs` → `edge`
- vercel.json: removed `functions` block (only `rewrites` remains)

## [0.4.3] - 2026-08-04

### Fixed
- **Proxy crash on upstream disconnect** — `proxy.on("error")` now guards `headersSent` before writing 502 response. Previously, upstream dropping connection mid-stream (rate limit, ECONNRESET, timeout) caused `ERR_HTTP_HEADERS_SENT` and terminated the entire Pi process (#1, thanks @totnormal)
