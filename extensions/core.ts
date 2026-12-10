/**
 * Shared runtime primitives: state paths, logging, upstream endpoints,
 * the BoringSSL-cipher fetch, and the local flood guard.
 */
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tlsCustomFetch } from "./warp-hop.ts";
import type { Upstream } from "./models.ts";

export const UPSTREAM_OPENCODE = "https://opencode.ai";
export const KILO_CHAT_URL =
	"https://api.kilo.ai/api/gateway/chat/completions";
export const PORT = Number(process.env.BANSOS_PORT) || 18080;
export const HOST = "127.0.0.1";
export const API = "https://opencode.ai/zen/v1"; // models catalog only — chat moved to /inference/v1

export const BANSOS_DEBUG = process.env.BANSOS_DEBUG === "1";

// State lives next to the agent install when the extension is loaded from
// either agent's package dir:
//   1. the realpath of this module inside `~/.pi/agent/` or `~/.omp/agent/`
//   2. an explicit host marker (process title / argv of the running CLI)
// Otherwise (repo checkout, dev) fall back to ~/.pi/agent/.
export function agentStateDir(): string {
	const home = homedir();
	const piDir = path.join(home, ".pi", "agent");
	const ompDir = path.join(home, ".omp", "agent");
	try {
		const self = fileURLToPath(import.meta.url);
		// realpath resolves symlinks inside the tree (e.g. OMP plugin symlinks)
		const real = fs.realpathSync(self);
		if (real.startsWith(`${piDir}${path.sep}`)) return piDir;
		if (real.startsWith(`${ompDir}${path.sep}`)) return ompDir;
	} catch {}
	const cmd = `${process.argv.join(" ")} ${process.title}`.toLowerCase();
	const basenames = process.argv
		.map((a) => path.basename(a).replace(/\.(js|mjs|cjs|ts)$/i, ""))
		.concat(process.title.replace(/\.(js|mjs|cjs|ts)$/i, ""));
	if (basenames.includes("omp")) return ompDir;
	return piDir;
}

export type LogLevel = "info" | "warn" | "error" | "audit";

export function log(
	level: LogLevel,
	message: string,
	meta?: Record<string, unknown>,
) {
	if (!BANSOS_DEBUG && level !== "error") return;
	const ts = new Date().toISOString();
	const metaStr = meta ? ` ${JSON.stringify(meta)}` : "";
	const line = `[bansos] [${ts}] [${level.toUpperCase()}] ${message}${metaStr}`;
	// Always stderr: omp RPC multiplexes JSON on stdout; console.log breaks the frame parser.
	console.error(line);
}

export const OPENCODE_CIPHER_LIST = [
	"TLS_AES_128_GCM_SHA256",
	"TLS_AES_256_GCM_SHA384",
	"TLS_CHACHA20_POLY1305_SHA256",
	"ECDHE-ECDSA-AES128-GCM-SHA256",
	"ECDHE-RSA-AES128-GCM-SHA256",
	"ECDHE-ECDSA-AES256-GCM-SHA384",
	"ECDHE-RSA-AES256-GCM-SHA384",
	"ECDHE-ECDSA-CHACHA20-POLY1305",
	"ECDHE-RSA-CHACHA20-POLY1305",
	"ECDHE-ECDSA-AES128-SHA",
	"ECDHE-RSA-AES128-SHA",
	"ECDHE-ECDSA-AES256-SHA",
	"ECDHE-RSA-AES256-SHA",
	"AES128-GCM-SHA256",
	"AES256-GCM-SHA384",
	"AES128-SHA",
	"AES256-SHA",
].join(":");

export function opencodeDirectFetch(
	url: string,
	opts: RequestInit,
	proxyUrl?: string,
): Promise<Response> {
	return tlsCustomFetch(url, opts, {
		proxyUrl,
		ciphers: OPENCODE_CIPHER_LIST,
	});
}

export type Transport = {
	fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	opencodeFetch: (
		url: string,
		opts: RequestInit,
		proxyUrl?: string,
	) => Promise<Response>;
};

export const defaultTransport: Transport = {
	fetch: (input, init) => fetch(input, init),
	opencodeFetch: opencodeDirectFetch,
};

// ponytail: Vercel relay rejects requests that ask for very large max_tokens
// (response body / duration limits). Clamp at relay layer so direct mode stays
// unconstrained and model config stays accurate.
export const RELAY_MAX_TOKENS = 131_072;

// Kilo documents 200 free requests/hour/IP. OpenCode owns its own daily quota;
// local limits only stop one Pi process from flooding either upstream.
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX: Record<Upstream, number> = {
	opencode: 200, // public free quota: requests per UTC day/IP
	kilo: 200, // documented gateway quota: requests per one-hour window/IP
};

function rateLimitResetAt(upstream: Upstream, now: number): number {
	if (upstream === "kilo") return now + 60 * 60_000;
	const nextUtcDay = new Date(now);
	nextUtcDay.setUTCHours(24, 0, 0, 0);
	return nextUtcDay.getTime();
}

function rateLimitKey(upstream: Upstream, ip: string, now: number): string {
	if (upstream === "kilo") return `${upstream}:${ip}`;
	return `${upstream}:${new Date(now).toISOString().slice(0, 10)}:${ip}`;
}

export function checkRateLimit(
	ip: string,
	upstream: Upstream,
): { ok: true } | { ok: false; retryAfterSec: number } {
	const now = Date.now();
	const key = rateLimitKey(upstream, ip, now);
	const entry = rateLimitMap.get(key);
	if (!entry || entry.resetAt <= now) {
		rateLimitMap.set(key, {
			count: 1,
			resetAt: rateLimitResetAt(upstream, now),
		});
		return { ok: true };
	}
	if (entry.count >= RATE_LIMIT_MAX[upstream]) {
		return {
			ok: false,
			retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
		};
	}
	entry.count++;
	return { ok: true };
}
