/**
 * Relay pool: persisted relay config, health-ordered failover transport, and
 * one-command Vercel/Cloudflare Worker deployment.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
	UPSTREAM_OPENCODE,
	agentStateDir,
	defaultTransport,
	log,
	type Transport,
} from "./core.ts";

// ── Relay egress (vercel/cloudflare worker, x-relay-target pattern) ──────────
// When enabled, redirect upstream calls to a relay URL and inject
// x-relay-target / x-relay-path headers. Body untouched →
// SSE streaming passes through unchanged. Toggle live via /bansos command.
// No built-in default relay — a published package must not bake in any one
// user's personal relay URL. Bring your own via /bansos deploy or /bansos url.
export const DEFAULT_RELAY_URL = "";
// State lives OUTSIDE the package dir so npm updates don't wipe it.
// Path follows the host that loaded the extension: pi → ~/.pi/agent/,
// OMP → ~/.omp/agent/. Two-layer detection because OMP installs are often
// symlinks to a repo (Node resolves those to the real path):
//   1. the extension's own install path, when it clearly sits under .pi/.omp
//   2. an explicit host marker (process title / argv of the running CLI)
// Otherwise (repo checkout, dev) fall back to ~/.pi/agent/.
function resolveRelayStatePath(): string {
	try {
		return path.join(
			agentStateDir(),
			"pi-bansos-relay-state.json",
		);
	} catch {
		// homedir() unavailable — fallback to package root (dev mode)
		return path.join(
			path.dirname(fileURLToPath(import.meta.url)),
			"..",
			".relay-state.json",
		);
	}
}
export const RELAY_STATE_FILE = resolveRelayStatePath();

export type KnownRelay = {
	url: string;
	label?: string;
	addedAt?: string;
	/** Shared secret for hardened workers (x-relay-auth). Empty = legacy relay. */
	auth?: string;
};
// TUI status-bar entry for the relay/proxy state; display preference only.
export type StatusBar = "shown" | "hidden";
export type WarpConfig = {
	enabled: boolean;
	proxyUrl?: string;
	autoHop?: boolean;
	maxHops?: number;
	/** Rotate the /64 ahead of the free quota instead of after a 429 (default: on). */
	proactive?: boolean;
};
export type RelayState = {
	enabled: boolean;
	url: string;
	relays: KnownRelay[];
	statusBar: StatusBar;
	warp?: WarpConfig;
};
export function loadRelayState(): RelayState {
	try {
		// The file carries Cloudflare relay auth secrets; keep it owner-only even
		// if an older version created it with the default umask.
		if (fs.existsSync(RELAY_STATE_FILE)) {
			try {
				fs.chmodSync(RELAY_STATE_FILE, 0o600);
			} catch {}
		}
		const s = JSON.parse(fs.readFileSync(RELAY_STATE_FILE, "utf8"));
		const relays: KnownRelay[] = Array.isArray(s?.relays) ? s.relays : [];
		const rawWarp =
			s?.warp && typeof s.warp === "object" && !Array.isArray(s.warp)
				? (s.warp as Record<string, unknown>)
				: null;
		const warp: WarpConfig | undefined = rawWarp
			? {
					enabled: Boolean(rawWarp.enabled),
					...(typeof rawWarp.proxyUrl === "string" && rawWarp.proxyUrl.trim()
						? { proxyUrl: rawWarp.proxyUrl.trim() }
						: {}),
					autoHop: rawWarp.autoHop !== false,
					proactive: rawWarp.proactive !== false,
					...(typeof rawWarp.maxHops === "number" && rawWarp.maxHops > 0
						? { maxHops: Math.floor(rawWarp.maxHops) }
						: {}),
				}
			: undefined;
		return {
			enabled: Boolean(s?.enabled),
			url: typeof s?.url === "string" ? s.url.trim() : "",
			relays,
			statusBar: s?.statusBar === "hidden" ? "hidden" : "shown",
			...(warp ? { warp } : {}),
		};
	} catch {
		return { enabled: false, url: "", relays: [], statusBar: "shown" };
	}
}
export type SaveResult = { ok: true } | { ok: false; error: string };
export function saveRelayState(s: RelayState): SaveResult {
	// Other processes re-read this file on every change: write a temp file
	// and rename so they never see a half-written one. The temp file is
	// created exclusively with 0600 so a concurrent writer's file (or a
	// guessed name) can never inherit wider permissions.
	const tmp = `${RELAY_STATE_FILE}.${process.pid}.tmp`;
	try {
		fs.mkdirSync(path.dirname(RELAY_STATE_FILE), { recursive: true });
		fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600, flag: "wx" });
		fs.renameSync(tmp, RELAY_STATE_FILE);
		return { ok: true };
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		log("warn", "could not persist relay state", { error: String(e) });
		return { ok: false, error: String(e) };
	}
}
// dedupe-add a relay to the known list (auth: shared secret for hardened workers)
export function ensureRelay(s: RelayState, url: string, label?: string, auth?: string): void {
	if (!url) return;
	const existing = s.relays.find((r) => r.url === url);
	if (existing) {
		if (auth) existing.auth = auth;
		return;
	}
	s.relays.push({
		url,
		label,
		addedAt: new Date().toISOString(),
		...(auth ? { auth } : {}),
	});
}
export function removeRelay(s: RelayState, url: string): void {
	s.relays = s.relays.filter((r) => r.url !== url);
}
export function resolveRelayState(): RelayState {
	const s = loadRelayState();
	// migrate legacy {enabled,url}: seed the known list with default + active url
	if (!s.relays.length) {
		ensureRelay(s, DEFAULT_RELAY_URL, "default relay");
		if (s.url && s.url !== DEFAULT_RELAY_URL) ensureRelay(s, s.url, "previous");
	}
	if (!s.url) s.url = DEFAULT_RELAY_URL;
	return s;
}
let relayState: RelayState = resolveRelayState();
let relayHits = 0;
export function getRelayState(): RelayState {
	return relayState;
}
export function setRelayState(next: RelayState): void {
	relayState = next;
}
export function getRelayHits(): number {
	return relayHits;
}
export function noteRelayHit(): void {
	relayHits++;
}
/** Which egress produced a relayFetch Response: absent = direct. */
export const responseVia = new WeakMap<Response, string>();

// ── Relay pool health & failover ───────
// A relay that 429s is out of quota for now. Vercel relays share one NAT
// egress pool, so extra relays do NOT add IP diversity — the value here is
// failover (roll to another relay / direct) and not hammering a dead one.
type RelayHealth = { consecutiveFailures: number; cooldownUntil: number };
const relayHealth = new Map<string, RelayHealth>();
// A relay that does not even return headers within this window is dead for
// this attempt; the body phase after headers is not bounded by it (only the
// caller's signal applies there).
export const RELAY_HEADER_TIMEOUT_MS = 60_000;
function markRelaySuccess(url: string): void {
	relayHealth.delete(url);
}
function markRelayFailure(url: string, status?: number, rid?: string): void {
	const prev = relayHealth.get(url) ?? { consecutiveFailures: 0, cooldownUntil: 0 };
	const consecutive = prev.consecutiveFailures + 1;
	// 429 = quota hit: give it a real rest (90s base). 403 = egress IP flagged
	// by the upstream IP gate: same rest. Transport errors / 5xx are usually
	// transient: 30s. Escalate ×2 per consecutive failure so a dead relay
	// stops being re-hammered (cap 15 min).
	const base = status === 429 || status === 403 ? 90_000 : 30_000;
	const cooldownMs = Math.min(base * 2 ** (consecutive - 1), 15 * 60_000);
	relayHealth.set(url, {
		consecutiveFailures: consecutive,
		cooldownUntil: Date.now() + cooldownMs,
	});
	log("warn", "relay cooling down", { url, status: status ?? 0, cooldownMs, ...(rid ? { rid } : {}) });
}
function relayHealthy(url: string): boolean {
	const h = relayHealth.get(url);
	return !h || h.cooldownUntil <= Date.now();
}
/** Active relay first, then other healthy relays. Cooling relays are skipped:
 *  re-trying a relay that just refused wastes a whole turn before direct. */
function orderedRelayCandidates(): string[] {
	const state = getRelayState();
	const urls = state.relays.map((r) => r.url).filter(Boolean);
	const ordered = urls.filter(relayHealthy);
	if (state.url) {
		const i = ordered.indexOf(state.url);
		if (i > 0) {
			ordered.splice(i, 1);
			ordered.unshift(state.url);
		}
	}
	return ordered;
}

// Catalog served at GET /v1/models — ONLY the alive free models we register.
// Set after health checks. Prevents paid/other upstream models from leaking
// through the proxy's /v1/models (opencode returns 60 models incl. 54 paid).
// BANSOS_DEBUG for the gated relay debug log (mirrors core.ts).
const BANSOS_DEBUG = process.env.BANSOS_DEBUG === "1";

/** Read a response body to text with a byte-silence deadline: the timer
 *  resets on every chunk, so slow-but-arriving bodies complete while a
 *  wedged leg (headers sent, body never finishes) is cancelled instead of
 *  hanging the caller forever. Caller abort also cancels the read. */
export async function readResponseTextBounded(
	res: Response,
	opts: { stallMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
	const stallMs = opts.stallMs ?? 120_000;
	const reader = res.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder();
	let out = "";
	let timer: NodeJS.Timeout | undefined;
	const onAbort = () => {
		void reader.cancel(opts.signal?.reason).catch(() => undefined);
	};
	opts.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		if (opts.signal?.aborted) {
			await reader.cancel(opts.signal.reason).catch(() => undefined);
			throw opts.signal.reason ?? new Error("aborted");
		}
		for (;;) {
			const { promise: stallPromise, resolve: resolveStall } =
				Promise.withResolvers<"stall">();
			timer = setTimeout(() => resolveStall("stall"), stallMs);
			timer.unref?.();
			const winner = await Promise.race([
				reader.read().then((v) => ({ kind: "chunk" as const, v })),
				stallPromise.then(() => ({ kind: "stall" as const })),
			]);
			clearTimeout(timer);
			if (winner.kind === "stall") {
				const err = new Error(`response stall: no bytes for ${stallMs}ms`);
				await reader.cancel(err).catch(() => undefined);
				throw err;
			}
			if (winner.v.done) break;
			out += decoder.decode(winner.v.value, { stream: true });
		}
		out += decoder.decode();
		if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
		return out;
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
}

/**
 * Signal for discarded-response reads: the caller's disconnect signal plus
 * a hard total deadline. Total, not per-chunk stall — a body trickling
 * bytes forever still cannot block relay failover, and expiry cancels the
 * underlying reader. Never applied to successful streams returned to the
 * caller (those keep only the disconnect signal, no total deadline).
 */
export function rejectedReadSignal(signal?: AbortSignal, ms = 2_000): AbortSignal {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Cancel a discarded relay response body outright (never read/buffer it):
 *  an unfinished or trickling body cannot block failover, and the socket is
 *  released by destroying the stream. The cancel itself is raced against a
 *  short timeout so a stuck cancel cannot block either. */
export async function discardRejectedBody(res: Response, signal?: AbortSignal): Promise<void> {
	const body = res.body;
	if (!body) return;
	const reason = signal?.aborted
		? signal.reason
		: new Error("discarding rejected relay response");
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			body.cancel(reason).catch(() => undefined),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, 2_000);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** True for the worker's bare auth reject `{"error":"unauthorized"}` — the
 *  hardened worker's own 401, distinct from structured upstream 401 bodies.
 *  Reads a clone so the original response stays streamable to the caller. */
async function isWorkerUnauthorized(res: Response, signal?: AbortSignal): Promise<boolean> {
	try {
		// Hard total deadline (not just stall): the worker's reject body is
		// tiny and instant, so a wedged/trickling clone must not block
		// failover — expiry cancels the clone read.
		const text = await readResponseTextBounded(res.clone(), {
			stallMs: 2_000,
			signal: rejectedReadSignal(signal),
		});
		return (JSON.parse(text) as { error?: unknown })?.error === "unauthorized";
	} catch (e) {
		// Caller disconnect is not a verdict: propagate so failover stops
		// instead of returning/rolling with a dead response. A total-deadline
		// expiry (caller signal still live) just means "not the worker reject".
		if (signal?.aborted) throw e;
		return false;
	}
}

/** Raw `https.request` straight to the worker. The omp host wraps the global
 *  fetch and drops `x-relay-auth`, so the hardened worker answered a bare 401
 *  on every relayed call; this bypass keeps the credential header intact and
 *  streams the response with backpressure (`Readable.toWeb`). */
function relayHttpsFetch(urlStr: string, opts: RequestInit): Promise<Response> {
	const { promise, resolve, reject } = Promise.withResolvers<Response>();
	const u = new URL(urlStr);
	const flat: Record<string, string> = {};
	const h = opts.headers as
		| { forEach?: (cb: (v: string, k: string) => void) => void }
		| Record<string, string>
		| undefined;
	if (h && typeof h.forEach === "function")
		h.forEach((v: string, k: string) => (flat[k.toLowerCase()] = v));
	else if (h)
		for (const [k, v] of Object.entries(h)) flat[k.toLowerCase()] = String(v);
	// Host must name the connection target: callers stamp the active relay's
	// host into the shared headers, so a failover attempt would otherwise
	// send relay #1's Host to relay #2 (Cloudflare rejects the mismatch).
	flat.host = u.host;
	const lib = u.protocol === "http:" ? http : https;
	const req = lib.request(
		{
			protocol: u.protocol,
			hostname: u.hostname,
			port: u.port || undefined,
			path: `${u.pathname}${u.search}`,
			method: opts.method || "GET",
			headers: flat,
		},
		(res) => {
			clearTimeout(headerTimer);
			const status = res.statusCode ?? 502;
			if (BANSOS_DEBUG) {
				try {
					fs.appendFileSync(
						"/tmp/bansos-relay-debug.log",
						JSON.stringify({
							ts: new Date().toISOString(),
							host: u.host,
							status,
							rid: flat["x-request-id"],
							authSha: flat["x-relay-auth"]
								? createHash("sha256").update(flat["x-relay-auth"]).digest("hex").slice(0, 12)
								: "-",
							tgt: flat["x-relay-target"],
							pth: flat["x-relay-path"],
							hostH: flat["host"],
							clen: flat["content-length"],
							bodyLen: (opts.body as Buffer | undefined)?.length,
						}) + "\n",
					);
				} catch {}
			}
			const resHeaders: Record<string, string> = {};
			for (const [k, v] of Object.entries(res.headers)) {
				if (k === "connection" || k === "keep-alive" || k === "transfer-encoding" || k === "content-length") continue;
				resHeaders[k] = Array.isArray(v) ? v.join(", ") : String(v);
			}
			if (status === 204 || status === 205 || status === 304) {
				res.resume();
				resolve(new Response(null, { status, headers: resHeaders }));
				return;
			}
			resolve(new Response(Readable.toWeb(res), { status, headers: resHeaders }));
		},
	);
	const headerTimer = setTimeout(() => {
		req.destroy(new Error(`relay header timeout after ${RELAY_HEADER_TIMEOUT_MS}ms`));
	}, RELAY_HEADER_TIMEOUT_MS);
	headerTimer.unref?.();
	req.on("error", (e) => { clearTimeout(headerTimer); reject(e); });
	const sig = opts.signal as AbortSignal | undefined;
	if (sig) {
		if (sig.aborted) req.destroy(new Error("aborted"));
		else sig.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
	}
	const body = opts.body as Buffer | Uint8Array | string | undefined;
	if (body !== undefined && body !== null && body !== "") req.write(body as never);
	req.end();
	return promise;
}

export async function relayFetch(
	url: string,
	opts: RequestInit = {},
	transport: Transport = defaultTransport,
): Promise<Response> {
	const isOpencode = url.startsWith(UPSTREAM_OPENCODE);
	const state = getRelayState();
	const directOpts = (): RequestInit => ({
		...opts,
		signal: opts.signal
			? AbortSignal.any([opts.signal, AbortSignal.timeout(300_000)])
			: AbortSignal.timeout(300_000),
	});
	if (!state.enabled)
		return isOpencode
			? transport.opencodeFetch(url, directOpts())
			: transport.fetch(url, directOpts());
	const candidates = orderedRelayCandidates();
	if (candidates.length === 0)
		return isOpencode
			? transport.opencodeFetch(url, directOpts())
			: transport.fetch(url, directOpts());
	// Per-attempt header deadline lives inside relayHttpsFetch (disarmed at
	// headers), so attempts use the caller's signal as-is: client disconnect
	// only, never a whole-request timeout that would kill a long generation
	// mid-body. Direct fallbacks re-add the 300s bound via directOpts().
	const u = new URL(url);
	const rid = randomBytes(8).toString("hex");
	let lastError: unknown = null;
	for (const [attempt, relay] of candidates.entries()) {
		try {
			noteRelayHit();
			const sendViaRelay = async (auth?: string): Promise<Response> => {
				const headers = new Headers(opts.headers);
				headers.set("x-relay-target", `${u.protocol}//${u.host}`);
				headers.set("x-relay-path", `${u.pathname}${u.search}`);
				headers.set("x-request-id", rid);
				if (auth) headers.set("x-relay-auth", auth);
				const r = await relayHttpsFetch(relay, { ...opts, headers });
				responseVia.set(r, relay);
				return r;
			};
			const relayAuth = state.relays.find((r) => r.url === relay)?.auth;
			let res = await sendViaRelay(relayAuth);
			let worker401 = res.status === 401 && (await isWorkerUnauthorized(res, opts.signal));
			if (worker401) {
				// Bare worker 401 = our stored secret is stale. Secrets rotate
				// when another process redeploys the worker; this process keeps
				// the snapshot it loaded at boot. Reload state from disk and
				// retry once with the fresh secret instead of surfacing a
				// credential error for a local bookkeeping lag.
				await discardRejectedBody(res, opts.signal);
				const fresh = resolveRelayState();
				const freshAuth = fresh.relays.find((r) => r.url === relay)?.auth;
				if (freshAuth && freshAuth !== relayAuth) {
					res = await sendViaRelay(freshAuth);
					worker401 = res.status === 401 && (await isWorkerUnauthorized(res, opts.signal));
				}
				if (worker401) {
					// Still rejected with the on-disk secret: bad/stale relay.
					// Cool it down and roll/fall back like other relay faults.
					markRelayFailure(relay, res.status, rid);
					await discardRejectedBody(res, opts.signal);
					lastError = new Error(`relay ${relay} → HTTP 401 (worker auth, attempt ${attempt + 1}, rid ${rid})`);
					continue;
				}
			}
			// 401 from a hardened worker = auth mismatch; distinct from the
			// upstream's own 401 (which reaches us as a 401 relay RESPONSE
			// body passthrough — but a bare 401 from the worker itself means
			// our stored secret is wrong/absent). Treat like a client error:
			// rolling won't fix the payload, surface it.
			if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408 && res.status !== 403)) {
				// Success, or a client error that is OUR payload's fault (400/
				// 401/404…) — rolling to another relay would replay the same
				// failure. 4xx-except-429/408/403 returns as-is. (Worker 401s
				// are handled above and never reach here.)
				markRelaySuccess(relay);
				return res;
			}
			// 429/408/403/5xx: this egress IP is limited/flagged or the relay
			// is unhealthy — cool it down and roll to the next candidate.
			markRelayFailure(relay, res.status, rid);
			// Cancel the discarded body so the socket is released before retrying.
			await discardRejectedBody(res, opts.signal);
			lastError = new Error(`relay ${relay} → HTTP ${res.status} (attempt ${attempt + 1}, rid ${rid})`);
		} catch (e) {
			// A client disconnect must stop the roll, not replay it on every
			// remaining relay with an already-aborted signal.
			if (opts.signal?.aborted) throw e;
			markRelayFailure(relay, undefined, rid);
			lastError = e;
		}
	}
	if (opts.signal?.aborted) {
		throw opts.signal.reason ?? new Error("aborted");
	}
	log("warn", "all relays failed, falling back to direct", {
		url,
		rid,
		error: String(lastError),
	});
	return isOpencode
		? transport.opencodeFetch(url, directOpts())
		: transport.fetch(url, directOpts());
}

// ── Deploy a fresh Vercel relay ──────────────────────────────────────────────
// Token is used in-memory only and NEVER persisted. Resulting URL is saved to
// the relay state and activated. Worker uses the x-relay-target/x-relay-path
// pattern — a standard edge worker fetch pass-through.
const VERCEL_API = "https://api.vercel.com";
const VERCEL_RELAY_WORKER = `// Only the 2 upstreams pi-bansos talks to. Anything else = open proxy abuse.
const ALLOWED_TARGETS = ["https://opencode.ai", "https://api.kilo.ai"];
export const config = { runtime: "edge" };
export default async function handler(req) {
  const target = req.headers.get("x-relay-target");
  const relayPath = req.headers.get("x-relay-path") || "/";
  if (!target) return new Response(JSON.stringify({ error: "Missing x-relay-target header" }), { status: 400, headers: { "content-type": "application/json" } });
  const cleanTarget = target.replace(/\\/$/, "");
  if (!ALLOWED_TARGETS.includes(cleanTarget)) return new Response(JSON.stringify({ error: "Forbidden target" }), { status: 403, headers: { "content-type": "application/json" } });
  if (!relayPath.startsWith("/")) return new Response(JSON.stringify({ error: "Bad path" }), { status: 400, headers: { "content-type": "application/json" } });
  const targetUrl = cleanTarget + relayPath;
  const headers = new Headers(req.headers);
  headers.delete("x-relay-target"); headers.delete("x-relay-path"); headers.delete("host");
  const response = await fetch(targetUrl, { method: req.method, headers, body: req.method !== "GET" && req.method !== "HEAD" ? req.body : undefined, duplex: "half" });
  return new Response(response.body, { status: response.status, headers: response.headers });
}`;

export async function deployVercelRelay(
	token: string,
	name: string,
	onProgress?: (msg: string) => void,
): Promise<string> {
	const auth = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
	};
	// 1. create deployment (3 inline files, no git repo)
	onProgress?.("Uploading relay to Vercel…");
	const dep = await fetch(`${VERCEL_API}/v13/deployments`, {
		method: "POST",
		headers: auth,
		body: JSON.stringify({
			name,
			files: [
				{ file: "api/relay.js", data: VERCEL_RELAY_WORKER },
				{
					file: "package.json",
					data: JSON.stringify({ name, version: "1.0.0" }),
				},
				{
					file: "vercel.json",
					data: JSON.stringify({
						rewrites: [{ source: "/(.*)", destination: "/api/relay" }],
					}),
				},
			],
			projectSettings: { framework: null },
			target: "production",
		}),
	});
	if (!dep.ok) {
		const e = await dep
			.json()
			.catch(() => ({}) as { error?: { message?: string } });
		throw new Error(
			e?.error?.message || `Vercel deploy failed (HTTP ${dep.status})`,
		);
	}
	const depJson = await dep.json();
	const depId = depJson.id || depJson.uid;
	const projectId = depJson.projectId || name;
	// 2. make the deployment public (disable SSO protection)
	await fetch(`${VERCEL_API}/v9/projects/${projectId}`, {
		method: "PATCH",
		headers: auth,
		body: JSON.stringify({ ssoProtection: null }),
	});
	// 3. poll until READY (3s interval, 120s timeout)
	onProgress?.("Waiting for deployment to go live…");
	const deadline = Date.now() + 120_000;
	while (Date.now() < deadline) {
		const s = await fetch(`${VERCEL_API}/v13/deployments/${depId}`, {
			headers: { Authorization: `Bearer ${token}` },
		});
		const j = await s.json();
		if (j.readyState === "READY") return `https://${j.url}`;
		if (j.readyState === "ERROR" || j.readyState === "CANCELED")
			throw new Error(`Deployment failed: ${j.readyState}`);
		await new Promise((r) => setTimeout(r, 3000));
	}
	throw new Error("Deployment timed out (120s)");
}

// ── Deploy a fresh Cloudflare Workers relay ─────────────────────────────────
// Token is used in-memory only and NEVER persisted. Deploy flow (accounts →
// PUT module worker → enable workers.dev routing → read account subdomain →
// assemble URL; delete the script on any post-upload failure so no worker
// with an embedded secret lingers). Deploy design adapted from
// trefeon/pi-freeflow (MIT) — https://github.com/trefeon/pi-freeflow
const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

/** Worker script names: [a-z0-9-] (also [a-z0-9_], max 58 chars). */
function cloudflareScriptName(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 58);
	return slug || `bansos-relay-${Date.now().toString(36)}`;
}

/** Hardened relay core: per-deploy 32-byte secret (x-relay-auth, constant-time
 * compare), method/payload guards, private-host + embedded-credential checks,
 * and an allowlist of exactly the two upstreams pi-bansos talks to. */
function buildCloudflareRelayWorker(relayAuth: string): string {
	return `// pi-bansos relay (cloudflare). Allowlist only — anything else is abuse.
const ALLOWED_TARGETS = ["https://opencode.ai", "https://api.kilo.ai"];
const RELAY_AUTH = ${JSON.stringify(relayAuth)};
const DENY_HEADERS = ["host", "connection", "content-length", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "transfer-encoding", "te", "trailer", "upgrade", "x-relay-target", "x-relay-path"];
function timingSafeEqualStr(a, b) {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
const json = (error, status) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
export default {
  async fetch(request) {
    if (!["GET", "POST", "HEAD", "OPTIONS"].includes(request.method)) return json("Method Not Allowed", 405);
    if (Number(request.headers.get("content-length") || 0) > 32 * 1024 * 1024) return json("Payload Too Large", 413);
    if (!RELAY_AUTH || !timingSafeEqualStr(request.headers.get("x-relay-auth") || "", RELAY_AUTH)) return json("unauthorized", 401);
    const target = request.headers.get("x-relay-target");
    if (!target) return json("Missing x-relay-target header", 400);
    let targetUrl;
    try { targetUrl = new URL(target); } catch { return json("invalid x-relay-target", 400); }
    if (targetUrl.protocol !== "https:") return json("forbidden x-relay-target protocol", 403);
    if (targetUrl.username || targetUrl.password) return json("forbidden x-relay-target (embedded credentials)", 403);
    const host = targetUrl.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".internal."))
      return json("forbidden x-relay-target (private/loopback host)", 403);
    if (host.includes(":") && (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")))
      return json("forbidden x-relay-target (private/loopback host)", 403);
    const v4 = host.match(/^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/);
    if (v4) {
      const [a, b] = [Number(v4[1]), Number(v4[2])];
      if (a === 0 || a === 10 || a === 127) return json("forbidden x-relay-target (private/loopback host)", 403);
      if (a === 169 && b === 254) return json("forbidden x-relay-target (private/loopback host)", 403);
      if (a === 192 && b === 168) return json("forbidden x-relay-target (private/loopback host)", 403);
      if (a === 172 && b >= 16 && b <= 31) return json("forbidden x-relay-target (private/loopback host)", 403);
      if (a === 100 && b >= 64 && b <= 127) return json("forbidden x-relay-target (private/loopback host)", 403);
    }
    const cleanTarget = target.replace(/\\/$/, "");
    if (!ALLOWED_TARGETS.includes(cleanTarget)) return json("Forbidden target", 403);
    const relayPath = request.headers.get("x-relay-path") || "/";
    if (typeof relayPath !== "string" || relayPath.includes("@") || relayPath.includes("\\\\") || !relayPath.startsWith("/"))
      return json("forbidden x-relay-path", 403);
    let finalUrl;
    try { finalUrl = new URL(relayPath, targetUrl); } catch { return json("forbidden x-relay-path", 403); }
    if (finalUrl.hostname !== targetUrl.hostname || finalUrl.protocol !== targetUrl.protocol || finalUrl.port !== targetUrl.port || finalUrl.username || finalUrl.password)
      return json("forbidden x-relay-path (host mismatch)", 403);
    const headers = new Headers(request.headers);
    for (const h of DENY_HEADERS) headers.delete(h);
    headers.delete("x-relay-auth");
    try {
      const init = { method: request.method, headers };
      if (request.method !== "GET" && request.method !== "HEAD") { init.body = request.body; init.duplex = "half"; }
      const response = await fetch(finalUrl.toString(), init);
      return new Response(response.body, { status: response.status, headers: response.headers });
    } catch (error) {
      return json(String(error), 502);
    }
  },
};`;
}

async function cloudflareError(action: string, res: Response): Promise<Error> {
	const j = (await res
		.json()
		.catch(() => ({}))) as {
		errors?: Array<{ message?: string; code?: number }>;
	};
	const detail =
		j.errors
			?.map((e) => e.message)
			.filter(Boolean)
			.join("; ") || `HTTP ${res.status}`;
	if (res.status === 401 || res.status === 403)
		return new Error(
			`Cloudflare authentication failed while trying to ${action}: ${detail}. Check that your API token is valid and has Workers permissions.`,
		);
	if (res.status === 429)
		return new Error(
			`Cloudflare plan or usage limit hit while trying to ${action}: ${detail}. Check your Workers plan limits.`,
		);
	return new Error(`Failed to ${action} (HTTP ${res.status}): ${detail}`);
}

export async function deployCloudflareRelay(
	token: string,
	name: string,
	onProgress?: (msg: string) => void,
): Promise<{ url: string; auth: string }> {
	const auth = { Authorization: `Bearer ${token}` };
	const scriptName = cloudflareScriptName(name);

	// 1. resolve the account scoped to this token
	onProgress?.("Resolving Cloudflare account…");
	const accRes = await fetch(`${CLOUDFLARE_API}/accounts`, { headers: auth });
	if (!accRes.ok) throw await cloudflareError("resolve Cloudflare account", accRes);
	const accJson = (await accRes.json()) as { result?: Array<{ id?: string }> };
	const accountId = accJson.result?.[0]?.id;
	if (!accountId) throw new Error("No Cloudflare account is accessible with this API token");

	// 2. upload the module worker (multipart: main module + metadata).
	// Private by default: mint a per-deployment secret embedded in the worker.
	// The client must send it back as x-relay-auth on every relayed request.
	onProgress?.("Uploading relay worker to Cloudflare…");
	const relayAuth = randomBytes(32).toString("hex");
	const formData = new FormData();
	// `File` carries the part filename in both Bun and Node ≥ 18; Bun drops
	// the third FormData.append argument of a Blob, which made Cloudflare
	// reject the upload with 10021 "No such module: index.js".
	formData.append(
		"index.js",
		new File([buildCloudflareRelayWorker(relayAuth)], "index.js", {
			type: "application/javascript+module",
		}),
	);
	formData.append(
		"metadata",
		new File(
			[
				JSON.stringify({
					main_module: "index.js",
					compatibility_date: "2024-03-20",
					observability: { enabled: true },
				}),
			],
			"metadata.json",
			{ type: "application/json" },
		),
	);
	const uploadRes = await fetch(
		`${CLOUDFLARE_API}/accounts/${accountId}/workers/scripts/${scriptName}`,
		{ method: "PUT", headers: auth, body: formData },
	);
	if (!uploadRes.ok) throw await cloudflareError("upload Worker to Cloudflare", uploadRes);

	// 3. enable workers.dev routing (non-fatal — some accounts pre-enable it)
	try {
		await fetch(
			`${CLOUDFLARE_API}/accounts/${accountId}/workers/scripts/${scriptName}/subdomain`,
			{
				method: "POST",
				headers: { ...auth, "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: true }),
			},
		);
	} catch {}

	// 4. read the account-level workers.dev subdomain to assemble the public
	// URL. The script is already uploaded, so any failure below deletes it —
	// otherwise an unreachable worker (with its embedded secret) lingers.
	onProgress?.("Reading workers.dev routing…");
	const deleteScript = () =>
		fetch(
			`${CLOUDFLARE_API}/accounts/${accountId}/workers/scripts/${scriptName}`,
			{ method: "DELETE", headers: auth },
		).catch(() => undefined);
	let subRes: Response;
	try {
		subRes = await fetch(`${CLOUDFLARE_API}/accounts/${accountId}/workers/subdomain`, {
			headers: auth,
		});
	} catch (e) {
		await deleteScript();
		throw e;
	}
	if (!subRes.ok) {
		const err = await cloudflareError("retrieve workers.dev subdomain", subRes);
		await deleteScript();
		throw err;
	}
	const subJson = (await subRes.json()) as { result?: { subdomain?: string } };
	const subdomain = subJson.result?.subdomain;
	if (!subdomain) {
		await deleteScript();
		throw new Error(
			"Worker deployed but workers.dev subdomain is unavailable. Enable a workers.dev subdomain for your account in the Cloudflare dashboard.",
		);
	}
	onProgress?.("Relay live — you're behind Cloudflare's egress now");
	return { url: `https://${scriptName}.${subdomain}.workers.dev`, auth: relayAuth };
}

