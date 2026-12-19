/**
 * Local OpenAI-compatible proxy: request whitelisting, the OpenCode v3 lane
 * (relay → WARP → direct → Kilo fallback), and the Kilo free lane.
 */
import http from "node:http";
import { Readable } from "node:stream";
import {
	BANSOS_DEBUG,
	HOST,
	KILO_CHAT_URL,
	PORT,
	RELAY_MAX_TOKENS,
	UPSTREAM_OPENCODE,
	checkRateLimit,
	defaultTransport,
	log,
	type Transport,
} from "./core.ts";
import {
	buildKiloFallbackBody,
	DEFAULT_KILO_FALLBACK_MODEL,
	rewriteModelInJson,
	rewriteModelInSseLine,
} from "./kilo-fallback.ts";
import { noteDiscoveredDeath } from "./discovery.ts";
import { getAliveCatalog, KILO_MODEL_IDS, KILO_MODELS } from "./models.ts";
import { getRelayState, relayFetch, responseVia } from "./relay.ts";
import { buildAliasRestorer, pipeUpstreamStream } from "./stream.ts";
import {
	clampRetryAfterSeconds,
	classifyUpstreamError,
	clientRetryAfterHeader,
} from "./upstream-health.ts";
import { noteUpstreamResponse, upstreamHealth } from "./health.ts";
import {
	WARP_AUTO_RECOVERY,
	ensureWarpBinariesForAutoHop,
	hopAndTrack,
	isWarpAutoActivated,
	noteWarpHit,
	proactiveTurnOpening,
	setWarpAutoActivated,
	warpEngine,
	warpRecoveryAvailable,
} from "./warp-runtime.ts";
import {
	burnOpenCodeSession,
	clientSessionKey,
	currentOpenCodeSession,
	opencodeHeaders,
	transformOpencodeBody,
} from "./wire.ts";
import { DEFAULT_MAX_HOPS } from "./warp-hop.ts";

// ── Whitelists ─────────────────────────────────────────────────────
const ALLOWED_PATH_PATTERN = /^\/v1\/[a-zA-Z0-9/_.,\-?&=]*$/;
const PATH_TRAVERSAL_PATTERN = /\.\./;
const ALLOWED_METHODS = new Set(["GET", "POST", "OPTIONS", "HEAD"]);
const STRIP_HEADERS = new Set([
	"authorization",
	"host",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
	"x-client-ip",
	"x-originate-ip",
	"cookie",
	"set-cookie",
	"proxy-connection",
	"proxy-authorization",
]);

// ── KiloCode free fallback ─────────────────────────────────────────
// OpenCode's daily free bucket is metered per /64, and many WARP /64 blocks
// are already spent by other users, so a hop can land on another 429. Kilo's
// keyless free gateway has its own quota: once the WARP hop fails, replay the
// turn there instead of surfacing a ~10 h Retry-After. Disable with
// BANSOS_KILO_FALLBACK=0; pick another router with
// BANSOS_KILO_FALLBACK_MODEL=<id>.
const KILO_FALLBACK_ENABLED = process.env.BANSOS_KILO_FALLBACK !== "0";
const KILO_FALLBACK_MODEL =
	process.env.BANSOS_KILO_FALLBACK_MODEL?.trim() ||
	DEFAULT_KILO_FALLBACK_MODEL;
// The caller's model may carry a 100K+ output cap that the router rejects.
const KILO_FALLBACK_MAX_TOKENS =
	KILO_MODELS.find((m) => m.id === KILO_FALLBACK_MODEL)?.maxTokens ?? 32_768;
const OPENCODE_FALLBACK_TTL_MS = 5 * 60_000;
const opencodeFallbackUntil = new Map<string, number>();

// ── Helpers ────────────────────────────────────────────────────────
function getClientIP(req: http.IncomingMessage): string {
	const addr = req.socket.remoteAddress;
	if (!addr) return "unknown";
	return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

function validatePath(rawUrl: string): URL | null {
	const cleaned = rawUrl.replace(/^\/+/, "");
	if (!ALLOWED_PATH_PATTERN.test(`/${cleaned}`)) return null;
	if (PATH_TRAVERSAL_PATTERN.test(cleaned)) return null;
	try {
		const decoded = decodeURIComponent(cleaned);
		if (decoded !== cleaned && !ALLOWED_PATH_PATTERN.test(`/${decoded}`))
			return null;
	} catch {
		return null;
	}
	try {
		return new URL(cleaned, `${UPSTREAM_OPENCODE}/`);
	} catch {
		return null;
	}
}

function sanitizeHeaders(
	incoming: http.IncomingHttpHeaders,
	targetHost: string,
	clientKey = "default",
): Record<string, string> {
	const sanitized: Record<string, string> = {};
	for (const [key, value] of Object.entries(incoming)) {
		const lower = key.toLowerCase();
		if (STRIP_HEADERS.has(lower) || lower.startsWith(":")) continue;
		if (typeof value === "string") sanitized[lower] = value;
		else if (Array.isArray(value)) sanitized[lower] = value.join(", ");
	}
	sanitized.host = targetHost;
	Object.assign(sanitized, opencodeHeaders(clientKey));
	sanitized["accept-encoding"] = "identity";
	sanitized.connection = "close";
	return sanitized;
}

// ponytail: shared stream pipe — upstream abort/timeout must end response,
// not become an uncaught exception that crashes pi.
// When `aliases` is set (caller tools renamed for the v2/v3 gates), SSE lines
// and JSON payloads are scanned for EVERY wire alias (`*_pi`, `run_command*`,
// `file_edit*`, `file_read*`) and restored to the caller's original names.

/**
 * Replay an OpenCode turn on Kilo's keyless free gateway. Used when
 * OpenCode's daily free bucket is exhausted across every egress (WARP hop
 * included). Writes the response itself and reports whether the client was
 * served. The original request bytes are used, so caller tool names are not
 * the OpenCode aliases and need no restoring.
 */
async function serveKiloFallback(
	res: http.ServerResponse,
	rawBody: Buffer,
	requestedModel: string,
	clientIP: string,
	signal: AbortSignal,
	transport: Transport,
): Promise<KiloFallbackResult> {
	if (!KILO_FALLBACK_ENABLED) return { ok: false, error: "disabled" };
	if (res.headersSent) return { ok: false, error: "response already started" };
	// A Kilo 429/403 recorded by an earlier turn must not be re-hammered on
	// every parked request; the cooldown lifts with the gateway's own window.
	// It describes the DIRECT egress only: with an eligible relay configured,
	// the replay goes out through the worker's different IP, so let it try —
	// if the relay also refuses, the request falls back below with the
	// cooldown preserved.
	const kiloCooldown = upstreamHealth.cooldown("kilo", KILO_FALLBACK_MODEL);
	const relayEligible =
		getRelayState().enabled && getRelayState().url !== "";
	if (kiloCooldown && !relayEligible) {
		return {
			ok: false,
			error: `kilo ${kiloCooldown.kind} cooldown (${Math.max(1, Math.ceil((kiloCooldown.until - Date.now()) / 1000))}s)`,
		};
	}
	const body = buildKiloFallbackBody(
		rawBody,
		KILO_FALLBACK_MODEL,
		KILO_FALLBACK_MAX_TOKENS,
	);
	if (!body) {
		return { ok: false, error: "request body is not a JSON object" };
	}
	const limit = checkRateLimit(clientIP, "kilo");
	if (!limit.ok) {
		return {
			ok: false,
			error: `kilo rate limit (${limit.retryAfterSec}s)`,
		};
	}
	const isStream = body.stream === true;
	let response: Response;
	try {
		response = await relayFetch(
			KILO_CHAT_URL,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal,
			},
			transport,
		);
	} catch (e) {
		return { ok: false, error: String(e).slice(0, 200) };
	}
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		noteUpstreamResponse(
			"kilo",
			KILO_FALLBACK_MODEL,
			response.status,
			text,
			response.headers.get("retry-after"),
			responseVia.get(response) ?? "direct",
		);
		log("warn", "kilo fallback refused the turn", {
			status: response.status,
			model: KILO_FALLBACK_MODEL,
			body: text.slice(0, 160),
		});
		return { ok: false, error: `kilo HTTP ${response.status}` };
	}
	upstreamHealth.recordSuccess("kilo", KILO_FALLBACK_MODEL);
	const headers: Record<string, string> = {
		"content-type":
			response.headers.get("content-type") ||
			(isStream ? "text/event-stream" : "application/json"),
		"cache-control": "no-cache",
		"x-accel-buffering": "no",
		"x-content-type-options": "nosniff",
		"x-bansos-fallback": `kilo:${KILO_FALLBACK_MODEL}`,
	};
	if (isStream && response.body) {
		res.writeHead(response.status, headers);
		pipeUpstreamStream(
			Readable.fromWeb(
				response.body as unknown as import("stream/web").ReadableStream,
			),
			res,
			undefined,
			(line) => rewriteModelInSseLine(line, requestedModel),
		);
		return { ok: true };
	}
	let text: string;
	try {
		text = await response.text();
	} catch (e) {
		// A client disconnect aborts the upstream read too: report through the
		// normal result path instead of throwing past the request handler.
		return { ok: false, error: String(e).slice(0, 200) };
	}
	const out = rewriteModelInJson(text, requestedModel);
	res.writeHead(response.status, headers);
	res.end(out);
	return { ok: true };
}

// ── Start local proxy ──────────────────────────────────────────────
export type ProxyOptions = { port?: number; transport?: Transport };

export function startProxy(
	options: ProxyOptions = {},
): Promise<ProxyHandle> {
	const basePort = options.port ?? PORT;
	const transport = options.transport ?? defaultTransport;

	const server = http.createServer((req, res) => {
		const clientIP = getClientIP(req);
		const relayState = getRelayState();

		if (!ALLOWED_METHODS.has(req.method ?? "")) {
			res.writeHead(405, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "method not allowed" }));
			return;
		}

		if (req.method === "OPTIONS") {
			res.writeHead(204, {
				"access-control-allow-origin": "*",
				"access-control-allow-methods": "GET, POST, OPTIONS",
				"access-control-max-age": "86400",
			});
			res.end();
			return;
		}

		// Serve ONLY our registered free models. Never forward /v1/models to
		// upstream (that would leak ~54 paid models into the picker).
		if (
			req.method === "GET" &&
			(req.url === "/v1/models" || req.url === "/v1/models/")
		) {
			const body = JSON.stringify({
				object: "list",
				data: getAliveCatalog().map((m) => ({
					id: m.id,
					object: "model",
					created: 0,
					owned_by: m.source === "kilo" ? "kilocode" : "opencode",
				})),
			});
			res.writeHead(200, {
				"content-type": "application/json",
				"content-length": Buffer.byteLength(body),
			});
			res.end(body);
			return;
		}

		const target = validatePath(req.url ?? "/");
		if (!target) {
			res.writeHead(403, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "forbidden" }));
			return;
		}

		// Read body to detect model for routing
		const bodyChunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => bodyChunks.push(chunk));
		req.on("end", async () => {
			const bodyStr = Buffer.concat(bodyChunks).toString();
			let isKilo = false;
			let parsedBody: Record<string, unknown> | null = null;

			try {
				parsedBody = JSON.parse(bodyStr);
				if (typeof parsedBody?.model === "string") {
					// A discovered Kilo row is not in the curated id set; its
					// registered source decides the lane instead (the host resolved
					// the id from our own /v1/models list).
					isKilo =
						KILO_MODEL_IDS.has(parsedBody.model) ||
						getAliveCatalog().some(
							(m) => m.id === parsedBody?.model && m.source === "kilo",
						);
				}
			} catch {}

			const upstream: Upstream = isKilo ? "kilo" : "opencode";
			const model =
				typeof parsedBody?.model === "string" ? parsedBody.model : "";
			// OpenCode lane prelude — hoisted above the local rate limiter and
			// cooldown guard so a circuit-served Kilo turn consumes neither an
			// OpenCode rate-limit slot nor a fail-fast cooldown response.
			const clientKey = clientSessionKey(req.headers);
			const rawFallbackBody = bodyChunks.length
				? Buffer.concat(bodyChunks)
				: Buffer.alloc(0);
			let museResponses = false;
			let toolAliases: Record<string, string> | undefined;
			if (parsedBody && upstream === "opencode") {
				museResponses = transformOpencodeBody(
					parsedBody,
					clientKey,
				).responsesPath;
				if (parsedBody.__bansosToolAliases) {
					toolAliases = parsedBody.__bansosToolAliases as Record<
						string,
						string
					>;
					delete parsedBody.__bansosToolAliases;
				}
			}
			const reqAbort = new AbortController();
			const onClientDisconnect = () => {
				if (!res.writableEnded) reqAbort.abort(new Error("client disconnected"));
			};
			res.once("close", onClientDisconnect);
			const fallbackKey = `${upstream}:${model}`;
			let kiloFallbackTried = false;
			const tryKiloFallbackOnce = async (): Promise<boolean> => {
				if (
					!KILO_FALLBACK_ENABLED ||
					museResponses ||
					kiloFallbackTried ||
					reqAbort.signal.aborted
				) {
					return false;
				}
				kiloFallbackTried = true;
				const fb = await serveKiloFallback(
					res,
					rawFallbackBody,
					model,
					clientIP,
					AbortSignal.any([
						reqAbort.signal,
						AbortSignal.timeout(300_000),
					]),
					transport,
				);
				if (fb.ok) {
					// Park OpenCode only when FIRST entering fallback mode for
					// this key: circuit-served successes must not push the probe
					// deadline out indefinitely, or OpenCode is never re-tested
					// while traffic keeps flowing.
					if (!opencodeFallbackUntil.has(fallbackKey))
						opencodeFallbackUntil.set(
							fallbackKey,
							Date.now() + OPENCODE_FALLBACK_TTL_MS,
						);
					log("info", "kilo fallback served after opencode quota 429", {
						model,
						fallback: KILO_FALLBACK_MODEL,
					});
					return true;
				}
				log("warn", "kilo fallback failed", {
					model,
					error: fb.error,
				});
				return false;
			};
			// Serve requests whose model is parked on Kilo, or whose model
			// carries an active OpenCode quota cooldown, BEFORE the local rate
			// limiter and cooldown guard: Kilo's keyless gateway has its own
			// quota (checked inside serveKiloFallback), so a Kilo turn must not
			// burn OpenCode rate-limit budget, and a recorded OpenCode cooldown
			// must not hide a Kilo that is still alive. If Kilo also refuses,
			// fall through to the normal OpenCode path — the cooldown stays.
			if (
				upstream === "opencode" &&
				KILO_FALLBACK_ENABLED &&
				!museResponses &&
				!res.headersSent &&
				((opencodeFallbackUntil.get(fallbackKey) ?? 0) > Date.now() ||
					upstreamHealth.cooldown(upstream, model)?.kind === "quota")
			) {
				if (await tryKiloFallbackOnce()) return;
				opencodeFallbackUntil.delete(fallbackKey);
			}
			const limit = checkRateLimit(clientIP, upstream);
			if (!limit.ok) {
				// OpenCode aborts its retry loop when a provider asks for more
				// than retry.maxDelayMs (300 s), so never leak a daily hint.
				const clientWait = clampRetryAfterSeconds(limit.retryAfterSec);
				log("warn", "rate limit exceeded", { ip: clientIP, upstream });
				res.writeHead(429, {
					"content-type": "application/json",
					"retry-after": String(clientWait),
				});
				res.end(
					JSON.stringify({
						error: `${upstream} rate limit exceeded`,
						retry_after_secs: clientWait,
					}),
				);
				return;
			}
			// Reactive upstream cooldowns: fail fast with a precise reason
			// instead of replaying the same refusal to the upstream. An
			// egress IP flag is skipped while a relay is active — the relay
			// is a different egress and may still be clean (relayFetch runs
			// its own failover). Quota cooldowns are per model, so other
			// models keep flowing.
			const cooldown = upstreamHealth.cooldown(upstream, model);
			const relayActive = relayState.enabled && relayState.url !== "";
			// A fresh WARP /64 has its own quota, so a local quota cooldown must
			// not fail-fast when reactive recovery can rotate the egress.
			const warpActive =
				upstream === "opencode" &&
				(Boolean(relayState.warp?.enabled) ||
					isWarpAutoActivated() ||
					Boolean(process.env.BANSOS_OPENCODE_PROXY?.trim()) ||
					((cooldown?.kind === "quota" ||
						cooldown?.kind === "ip-flagged") &&
						warpRecoveryAvailable()));
			if (
				cooldown &&
				!warpActive &&
				!(cooldown.kind === "ip-flagged" && relayActive)
			) {
				const realWait = Math.max(
					1,
					Math.ceil((cooldown.until - Date.now()) / 1000),
				);
				// Never send a >300 s hint: OpenCode's retry loop treats it as a
				// hard failure ("exceeds retry.maxDelayMs") instead of retrying.
				const wait = clampRetryAfterSeconds(realWait);
				const message =
					cooldown.kind === "quota"
						? `${model || upstream}: upstream free-quota cooldown (429); retry in ${realWait}s (or enable /bansos warp on)`
						: `${upstream}: this network's IP is flagged by the upstream (403); ${relayActive ? `retry in ${realWait}s` : `switch egress via /bansos warp on or /bansos deploy, or retry in ${realWait}s`}`;
				res.writeHead(cooldown.kind === "quota" ? 429 : 503, {
					"content-type": "application/json",
					"retry-after": String(wait),
				});
				res.end(
					JSON.stringify({ error: message, retry_after_secs: wait }),
				);
				return;
			}

			try {
				if (isKilo && parsedBody) {
					// KiloCode gateway routing (free models are keyless)
					const isStream = parsedBody.stream === true;
					const response = await relayFetch(
						KILO_CHAT_URL,
						{
							method: "POST",
							headers: {
								"Content-Type": "application/json",
							},
							body: JSON.stringify(parsedBody),
							signal: AbortSignal.any([
								reqAbort.signal,
								AbortSignal.timeout(300_000),
							]),
						},
						transport,
					);
					if (
						response.status === 401 ||
						response.status === 404 ||
						response.status === 410 ||
						response.status === 429 ||
						response.status === 403
					) {
						const text = await response.text().catch(() => "");
						noteUpstreamResponse(
							upstream,
							model,
							response.status,
							text,
							response.headers.get("retry-after"),
							responseVia.get(response) ?? "direct",
						);
						// 401/404/410 are death verdicts for a discovered row: add it
						// to the retired ledger so it is not rediscovered. A curated
						// row is left to the next sweep.
						noteDiscoveredDeath(model, response.status, text);
						const errHeaders: Record<string, string> = {
							"content-type":
								response.headers.get("content-type") || "application/json",
						};
						const ra = clientRetryAfterHeader(
							response.headers.get("retry-after"),
						);
						if (ra) errHeaders["retry-after"] = ra;
						res.writeHead(response.status, errHeaders);
						res.end(text);
						return;
					}
					if (response.ok) upstreamHealth.recordSuccess(upstream, model);
					if (isStream && response.body) {
						const ct =
							response.headers.get("content-type") || "text/event-stream";
						res.writeHead(response.status, {
							"content-type": ct,
							"cache-control": "no-cache",
							"x-accel-buffering": "no",
						});
						pipeUpstreamStream(
							Readable.fromWeb(
								response.body as unknown as import("stream/web").ReadableStream,
							),
							res,
						);
					} else {
						const data = await response.text();
						const ct =
							response.headers.get("content-type") || "application/json";
						res.writeHead(response.status, { "content-type": ct });
						res.end(data);
					}
				} else {
					// OpenCode routing — apply free-tier fingerprint, transient 429
					// overload retries (#5583), and optional WARP /64 auto-hop (#5727).
					// clientKey, rawFallbackBody, museResponses/toolAliases, reqAbort,
					// and the Kilo fallback circuit live above the rate limiter so
					// circuit-served turns skip the OpenCode guards entirely.
					const serializeOpencodeBody = (forRelay: boolean): Buffer => {
						if (!parsedBody) return rawFallbackBody;
						if (!museResponses) {
							parsedBody.prompt_cache_key = currentOpenCodeSession(clientKey);
						}
						if (forRelay) {
							const mt =
								parsedBody.max_tokens ??
								parsedBody.maxTokens ??
								parsedBody.max_output_tokens;
							if (typeof mt === "number" && mt > RELAY_MAX_TOKENS) {
								const copy: Record<string, unknown> = { ...parsedBody };
								if ("max_output_tokens" in copy)
									copy.max_output_tokens = RELAY_MAX_TOKENS;
								else copy.max_tokens = RELAY_MAX_TOKENS;
								log(
									"info",
									`clamped max_tokens ${mt} → ${RELAY_MAX_TOKENS} for relay`,
								);
								return Buffer.from(JSON.stringify(copy));
							}
						}
						return Buffer.from(JSON.stringify(parsedBody));
					};

					const inbound = req.url ?? "/";
					const upstreamPath = museResponses
						? "/inference/v1/responses"
						: inbound.startsWith("/v1/")
							? `/inference/v1${inbound.slice(3)}`
							: inbound;
					const fullUrl = `${UPSTREAM_OPENCODE}${upstreamPath}`;

					const abortableSleep = (ms: number): Promise<void> =>
						new Promise((resolveSleep) => {
							if (reqAbort.signal.aborted) {
								resolveSleep();
								return;
							}
							const onAbort = () => {
								clearTimeout(timer);
								resolveSleep();
							};
							const timer = setTimeout(() => {
								reqAbort.signal.removeEventListener("abort", onAbort);
								resolveSleep();
							}, ms);
							reqAbort.signal.addEventListener("abort", onAbort, { once: true });
						});

					const OPENCODE_OVERLOAD_MAX_RETRIES = 7; // 8 total attempts (~20s)
					const OPENCODE_OVERLOAD_BASE_MS = 800;
					const OPENCODE_OVERLOAD_MAX_MS = 4_000;
					let overloadRetries = 0;
					let warpHopsUsed = 0;
					let sessionRotationsUsed = 0;
					const envProxy = process.env.BANSOS_OPENCODE_PROXY?.trim() || "";
					const warpCfg = relayState.warp;
					const maxHops = warpCfg?.maxHops ?? DEFAULT_MAX_HOPS;

					// Proactive /64 rotation: spend a fresh egress before the free
					// quota runs out instead of discovering the wall with a 429.
					await proactiveTurnOpening(clientKey, model);

					while (!reqAbort.signal.aborted) {
						const signal = AbortSignal.any([
							reqAbort.signal,
							AbortSignal.timeout(300_000),
						]);
						const sentSession = currentOpenCodeSession(clientKey);
						let response: Response | null = null;
						let via = "direct";
						// The egress this attempt leaves from: a concurrent proactive
						// rotation may switch the tunnel mid-flight, so quota
						// attribution must use the block captured at dispatch time.
						let warpDispatchIp: string | null = null;

						// 1) WARP / explicit HTTP CONNECT proxy lane (JA4 ciphers preserved).
						// Reactive WARP stays active for the rest of this process after
						// the first successful 429/403 recovery, even if the user never
						// ran `/bansos warp on`.
						const wantWarp = Boolean(
							warpCfg?.enabled || isWarpAutoActivated() || envProxy,
						);
						if (wantWarp) {
							const customProxy = envProxy || warpCfg?.proxyUrl || "";
							const ready = customProxy
								? true
								: await warpEngine.ensureStarted();
							if (ready) {
								const activeProxy = customProxy || warpEngine.proxyUrl;
								// A custom CONNECT proxy is a different egress: a wall
								// there says nothing about the WARP /64.
								warpDispatchIp = customProxy
									? null
									: warpEngine.getStatus().lastIp;
								const bodyBuf = serializeOpencodeBody(false);
								const fwd = sanitizeHeaders(
									req.headers,
									target.hostname,
									clientKey,
								);
								fwd["content-length"] = String(bodyBuf.length);
								try {
									noteWarpHit();
									response = await transport.opencodeFetch(
										fullUrl,
										{
											method: req.method || "POST",
											headers: fwd,
											body: bodyBuf.length ? bodyBuf : undefined,
											signal,
										},
										activeProxy,
									);
									via = "warp";
								} catch (e) {
									if (reqAbort.signal.aborted) return;
									log("warn", "opencode WARP proxy failed, falling back", {
										proxy: activeProxy,
										error: String(e),
									});
								}
							} else {
								log(
									"warn",
									"WARP enabled but tunnel unavailable, falling back",
									{ error: warpEngine.getStatus().lastError },
								);
							}
						}

						// 2) Cloud relay lane (Cloudflare Workers / Vercel).
						if (!response && relayState.enabled && relayState.url) {
							const bodyBuf = serializeOpencodeBody(true);
							const relayHeaders = sanitizeHeaders(
								req.headers,
								new URL(relayState.url).host,
								clientKey,
							);
							relayHeaders["content-length"] = String(bodyBuf.length);
							try {
								response = await relayFetch(
									fullUrl,
									{
										method: req.method || "POST",
										headers: relayHeaders,
										body: bodyBuf.length ? bodyBuf : undefined,
										signal,
									},
									transport,
								);
								via = responseVia.get(response) ?? "direct";
							} catch (e) {
								if (reqAbort.signal.aborted) return;
								log("warn", "opencode relay failed, falling back to direct", {
									error: String(e),
								});
							}
						}

						// 3) Direct HTTPS lane (BoringSSL JA4 cipher list + fresh socket).
						if (!response) {
							const bodyBuf = serializeOpencodeBody(false);
							const fwd = sanitizeHeaders(
								req.headers,
								target.hostname,
								clientKey,
							);
							fwd["content-length"] = String(bodyBuf.length);
							response = await transport.opencodeFetch(fullUrl, {
								method: req.method || "POST",
								headers: fwd,
								body: bodyBuf.length ? bodyBuf : undefined,
								signal,
							});
							via = "direct";
						}

						// 401/404/410 also land here for a discovered row that the
						// listing still carries but the lane refuses (Kilo answers
						// 401 INVALID_TOKEN for a gone id): retire it instead of
						// surfacing the same refusal on every turn.
						if (
							response.status === 401 ||
							response.status === 404 ||
							response.status === 410
						) {
							const text = await response.text().catch(() => "");
							noteDiscoveredDeath(model, response.status, text);
							if (res.headersSent) return;
							const errHeaders: Record<string, string> = {
								"content-type":
									response.headers.get("content-type") || "application/json",
								"cache-control": "no-cache",
								"x-accel-buffering": "no",
								"x-content-type-options": "nosniff",
							};
							res.writeHead(response.status, errHeaders);
							res.end(text);
							return;
						}

						if (response.status === 429 || response.status === 403) {
							const text = await response.text().catch(() => "");
							const kind = classifyUpstreamError(response.status, text);
							// A quota wall served through the WARP tunnel spends the
							// /64 this attempt left from: record it BEFORE any
							// recovery decision, independent of whether the hop
							// succeeds. A direct-route refusal says nothing about
							// the block and is not recorded.
							if (kind === "quota" && via === "warp" && warpDispatchIp)
								warpEngine.markBurnt(warpDispatchIp);

							// 9router #5583: retry transient free-lane overload 429s in place.
							if (
								kind === "overload" &&
								overloadRetries < OPENCODE_OVERLOAD_MAX_RETRIES &&
								!reqAbort.signal.aborted
							) {
								overloadRetries++;
								const delayMs = Math.min(
									OPENCODE_OVERLOAD_BASE_MS * overloadRetries,
									OPENCODE_OVERLOAD_MAX_MS,
								);
								log("info", "retrying transient opencode overload (429)", {
									model,
									via,
									attempt: overloadRetries + 1,
									delayMs,
								});
								await abortableSleep(delayMs);
								if (reqAbort.signal.aborted) return;
								continue;
							}

							// openhop / 9router #5727: auto-hop to a fresh WARP /64 on
							// quota/IP wall. This is now reactive: it does not require
							// `/bansos warp on` first, and it starts/installs the WARP
							// runtime on demand. `force` bypasses the manual-hop
							// cooldown; hopInternal still verifies the /64 actually
							// changed before we replay the turn.
							const canManagedHop =
								WARP_AUTO_RECOVERY &&
								warpCfg?.autoHop !== false &&
								!envProxy &&
								!warpCfg?.proxyUrl &&
								warpHopsUsed < maxHops &&
								!reqAbort.signal.aborted;
							// A second quota 429 means the fresh /64 did not clear the
							// bucket — OpenCode's daily free quota is shared across
							// egresses. Try Kilo before burning another hop.
							if (kind === "quota" && warpHopsUsed >= 1) {
								if (await tryKiloFallbackOnce()) return;
							}
							if (
								(kind === "quota" || kind === "ip-flagged") &&
								canManagedHop
							) {
								// `/bansos warp off` (autoHop: false) or BANSOS_WARP_AUTO=0
								// landing mid-flight must not be resurrected by an
								// in-flight recovery: the opt-out is re-checked before
								// the hop and again before re-activating reactive mode,
								// each time against the CURRENT persisted state rather
								// than the dispatch-time snapshot.
								const warpOptedOut =
									!WARP_AUTO_RECOVERY ||
									getRelayState().warp?.autoHop === false;
								if (warpOptedOut) {
									log("info", "WARP auto-recovery opted out mid-flight; skipping hop", {
										model,
										status: response.status,
										kind,
									});
								} else {
									warpHopsUsed++;
									log("info", "opencode limit hit — rotating WARP /64", {
										model,
										status: response.status,
										kind,
										hop: warpHopsUsed,
										maxHops,
									});
									const runtimeReady = await ensureWarpBinariesForAutoHop();
									if (runtimeReady && !reqAbort.signal.aborted) {
										// The spent /64 was already recorded above from
										// the dispatch-time egress, so no later hop may
										// land on it.
										const hopRes = await hopAndTrack({ force: true });
										if (
											hopRes.ok &&
											!hopRes.samePrefix &&
											!reqAbort.signal.aborted
										) {
											// The binary install + hop can take minutes;
											// `/bansos warp off` may have landed meanwhile.
											if (
												!(
													!WARP_AUTO_RECOVERY ||
													getRelayState().warp?.autoHop === false
												)
											)
												setWarpAutoActivated(true);
											burnOpenCodeSession(clientKey, sentSession);
											continue;
										}
										log("warn", "automatic WARP hop did not yield a fresh /64", {
											model,
											status: response.status,
											kind,
											hop: warpHopsUsed,
											error: hopRes.error,
											samePrefix: hopRes.samePrefix,
										});
									} else if (!runtimeReady) {
										log(
											"warn",
											"automatic WARP hop unavailable (binaries missing)",
											{ model, status: response.status, kind },
										);
									}
								}
							}

							// Hop unavailable or failed: Kilo is the last cheap recovery
							// before the session rotation and the final 429.
							if (kind === "quota") {
								if (await tryKiloFallbackOnce()) return;
							}

							// A FreeUsageLimitError can also be tied to the session,
							// not only the egress. Rotate once before surfacing the
							// failure so a single burned session does not fail the turn.
							if (
								kind === "quota" &&
								sessionRotationsUsed < 1 &&
								!reqAbort.signal.aborted
							) {
								sessionRotationsUsed++;
								const rotated = burnOpenCodeSession(clientKey, sentSession);
								if (rotated !== sentSession) {
									log("info", "rotating opencode session after quota 429", {
										model,
										via,
										attempt: sessionRotationsUsed,
									});
									await abortableSleep(500);
									if (reqAbort.signal.aborted) return;
									continue;
								}
							}

							noteUpstreamResponse(
								"opencode",
								model,
								response.status,
								text,
								response.headers.get("retry-after"),
								via,
								clientKey,
								sentSession,
							);
							if (res.headersSent) return;
							const errHeaders: Record<string, string> = {
								"content-type":
									response.headers.get("content-type") || "application/json",
								"cache-control": "no-cache",
								"x-accel-buffering": "no",
								"x-content-type-options": "nosniff",
							};
							// OpenCode's retry loop hard-fails on a provider wait
							// above retry.maxDelayMs (300 s). Upstream free-tier 429s
							// carry ~17–23 h countdowns, so clamp what we send back;
							// the real hint still feeds the internal cooldown.
							const ra = clientRetryAfterHeader(
								response.headers.get("retry-after"),
							);
							if (ra) errHeaders["retry-after"] = ra;
							res.writeHead(response.status, errHeaders);
							res.end(text);
							return;
						}

						if (response.ok) {
							upstreamHealth.recordSuccess("opencode", model);
						}
						const outHeaders: Record<string, string> = {
							"content-type":
								response.headers.get("content-type") || "application/json",
							"cache-control":
								response.headers.get("cache-control") || "no-cache",
							"x-accel-buffering": "no",
							"x-content-type-options": "nosniff",
						};
						const xReqId = response.headers.get("x-request-id");
						if (xReqId) outHeaders["x-request-id"] = xReqId;

						if (response.body) {
							res.writeHead(response.status, outHeaders);
							pipeUpstreamStream(
								Readable.fromWeb(
									response.body as unknown as import("stream/web").ReadableStream,
								),
								res,
								toolAliases,
							);
						} else {
							let data: string;
							try {
								data = await response.text();
							} catch (e) {
								// A disconnect aborts the body read: the handler's own
								// cleanup ends the response, so just surface the reason.
								log("warn", "upstream body read failed", { error: String(e) });
								return;
							}
							const restorer = buildAliasRestorer(toolAliases);
							if (restorer) data = restorer(data);
							res.writeHead(response.status, outHeaders);
							res.end(data);
						}
						return;
					}
				}
			} catch (err) {
				log("error", "proxy error", { error: String(err) });
				if (!res.headersSent)
					res.writeHead(502, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "internal error" }));
			}
		});
	});

	// ponytail: auto-bump to next free port so multiple pi processes on one
	// machine don't fight over 18080. cap at 20 to avoid infinite scan.
	// One listening/error handler pair covers the whole scan: listen(port, cb)
	// per attempt stacks a `listening` listener for every busy port
	// (MaxListenersExceededWarning once 11 ports are taken).
	const { promise, resolve, reject } = Promise.withResolvers<ProxyHandle>();
	let port = basePort;
	let attempt = 0;
	const onError = (err: NodeJS.ErrnoException) => {
		if (err.code === "EADDRINUSE" && attempt < 20) {
			attempt++;
			log("info", `port ${port} taken — trying ${port + 1}`);
			port++;
			server.listen(port, HOST);
			return;
		}
		server.off("listening", onListening);
		server.off("error", onError);
		// Startup failure: kept off stderr (it lands in the TUI); recorded in
		// proxyState and shown by the status bar and `/bansos status`.
		if (BANSOS_DEBUG)
			log("error", "server error", { code: err.code, message: err.message });
		reject(err);
	};
	const onListening = () => {
		server.off("error", onError);
		// Post-bind errors must not become an uncaught 'error' that kills pi.
		server.on("error", (err: NodeJS.ErrnoException) =>
			log("error", "server error", { code: err.code, message: err.message }),
		);
		// Lives until process exit (or pi's /reload, see session_shutdown);
		// unref'd so it never keeps a finished CLI (`pi -p`, `omp install`) alive.
		server.unref();
		const addr = server.address();
		resolve({
			server,
			port: addr && typeof addr === "object" ? addr.port : port,
		});
	};
	server.on("error", onError);
	server.once("listening", onListening);
	server.listen(port, HOST);
	return promise;
}

// ── Shared proxy ───────────────────────────────────────────────────
// One loopback proxy per loaded module, shared by every session the factory
// is bound to. Hosts such as omp run task subagents in-process and call the
// factory + session_start for each of them, so a per-session server leaks a
// port per subagent and a subagent's session_shutdown would close the proxy
// its parent still uses. Module scope (not globalThis) because the request
// handler reads this module's relayState/aliveCatalog. The server ends with
// the process (unref'd above).
type ProxyHandle = { server: http.Server; port: number };
export type ProxyState =
	| { kind: "idle" }
	| { kind: "starting"; ready: Promise<ProxyHandle> }
	| { kind: "listening"; handle: ProxyHandle }
	| { kind: "failed"; error: string };
let proxyState: ProxyState = { kind: "idle" };

export function getProxyState(): ProxyState {
	return proxyState;
}

export function releaseSharedProxy(): void {
	const released = proxyState;
	proxyState = { kind: "idle" };
	const close = (handle: ProxyHandle) => {
		handle.server.closeIdleConnections?.();
		handle.server.close();
	};
	switch (released.kind) {
		case "listening":
			close(released.handle);
			break;
		case "starting":
			released.ready.then(close, () => undefined);
			break;
		case "idle":
		case "failed":
			break;
	}
}

export function sharedProxy(): Promise<ProxyHandle> {
	switch (proxyState.kind) {
		case "listening":
			return Promise.resolve(proxyState.handle);
		case "starting":
			return proxyState.ready;
		case "idle":
		case "failed": {
			// A failed bind is retried by the next session.
			const ready = startProxy();
			proxyState = { kind: "starting", ready };
			// Only settle the bind this state still points at: a pi /reload may
			// have released it meanwhile.
			ready.then(
				(handle) => {
					if (proxyState.kind === "starting" && proxyState.ready === ready)
						proxyState = { kind: "listening", handle };
				},
				(err: unknown) => {
					if (proxyState.kind === "starting" && proxyState.ready === ready)
						proxyState = {
							kind: "failed",
							error: err instanceof Error ? err.message : String(err),
						};
				},
			);
			return ready;
		}
	}
}

export function describeProxy(state: ProxyState): string {
	switch (state.kind) {
		case "idle":
			return "proxy: not started";
		case "starting":
			return "proxy: starting";
		case "listening":
			return `proxy: ${HOST}:${state.handle.port}`;
		case "failed":
			return `proxy: bind failed (${state.error})`;
	}
}

