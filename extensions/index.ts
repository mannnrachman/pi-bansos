/**
 * bansos — pi extension (with KiloCode free support)
 *
 * OpenCode models + KiloCode gateway free models
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
	clampRetryAfterSeconds,
	classifyUpstreamError,
	clientRetryAfterHeader,
	retryAfterSeconds,
	UpstreamHealth,
	type UpstreamErrorKind,
} from "./upstream-health.ts";
import {
	DEFAULT_MAX_HOPS,
	tlsCustomFetch,
	WarpHopEngine,
	type HopResult,
} from "./warp-hop.ts";
import {
	ProactiveHopPolicy,
	proactiveHopSettingsFromEnv,
} from "./proactive-hop.ts";
import {
	buildKiloFallbackBody,
	DEFAULT_KILO_FALLBACK_MODEL,
	rewriteModelInJson,
	rewriteModelInSseLine,
} from "./kilo-fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ── Configuration ──────────────────────────────────────────────────
const UPSTREAM_OPENCODE = "https://opencode.ai";
// OpenCode moved the free tier off /zen/v1 (gate 2026-10-14, 1.19.0+):
// /zen/v1/* now 403s every free request. /inference/v1 is the live surface.
// /zen/v1/models still answers 200 and stays our catalog source.
const UPSTREAM_OPENCODE_INFERENCE = "https://opencode.ai/inference/v1";
// KiloCode gateway — OpenAI-compatible; free models are keyless (200 req/hr per IP)
const KILO_CHAT_URL = "https://api.kilo.ai/api/gateway/chat/completions";
const PORT = Number(process.env.BANSOS_PORT) || 18080;
// Startup health lines go to stderr and bury `pi -p` output. Quiet unless asked.
const BANSOS_DEBUG = process.env.BANSOS_DEBUG === "1";
const HOST = "127.0.0.1";
const API = "https://opencode.ai/zen/v1"; // models catalog only — chat moved to /inference/v1

// OpenCode Zen free-tier client fingerprint.
// v3 wire (2026-11-06, 9router PR #5381 — live-verified 200): the gate now
// requires parity with the v2 CLI dev wire: UA `opencode/dev/<build>/opencode`,
// x-opencode-client: "opencode", per-request x-opencode-request, all FOUR
// session headers, prompt_cache_key bound to the session, per-boot 40-hex
// project id. Legacy v1 shapes answer 429 FreeUsageLimitError since ~Nov 1.
// UA build tracks the dev wire stamp; env override wins as always.
const OPENCODE_UA_FALLBACK = "opencode/dev/0.0.0-dev-202610272228/opencode";
const OPENCODE_UA_VERSION_RE = /^opencode\/(?:dev\/)?[\w.-]+\/opencode$/;
const OPENCODE_USER_AGENT_ENV = "BANSOS_OPENCODE_UA";
const BASE62 =
	"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
// v2 gate (2026-10-14, live-bisected): the payload must carry opencode's own
// `read` + `shell` tools with EXACT description and parameters schema (source:
// opencode packages/core/src/tool/plugin/{read,shell}.ts @ dev). Stub
// descriptions or partial schemas → 403. Extra caller tools are fine EXCEPT
// when their name collides with a real opencode tool (bash/glob/grep/edit/
// write/patch/webfetch/…) — those get aliased with a `_pi` suffix on the wire.
const OPENCODE_EXACT_TOOLS = [
	{
		type: "function",
		function: {
			name: "read",
			description:
				"Read the contents of a file or directory. Supports text files, images, and PDFs. Images and PDFs are presented directly to the model. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "File or directory to read" },
					offset: { type: "number", description: "The line or directory entry to start reading from (1-based)" },
					limit: { type: "number", description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)" },
				},
				required: ["path"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "shell",
			description:
				"Execute a shell command and return its output. Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. When output is large, the full result is saved to a file and a truncated preview is returned. Rely on automatic truncation unless filtering the output is more useful. Commands accept an optional timeout, background commands have no timeout by default. Background commands return immediately, and you will be notified when they complete.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "Shell command string to execute" },
					workdir: { type: "string", description: "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead." },
					timeout: { type: "number", description: "Timeout in milliseconds. Set to 0 to disable the timeout." },
					background: { type: "boolean", description: "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion." },
				},
				required: ["command"],
			},
		},
	},
] as const;
// Real opencode tool names — a caller tool with one of these names would
// shadow/break the gate check, so it travels under an alias instead.
const OPENCODE_TOOL_NAMES = new Set([
	"read", "shell", "bash", "glob", "grep", "edit", "write", "patch",
	"webfetch", "websearch", "question", "skill", "subagent", "todowrite",
	"mcp-resource", "opencode",
]);
// Project id: zen clients send a 40-char hex project hash; a bare "global"
// still passes today but hex is the shape real clients emit — cheap
// insurance against a stricter gate.
const OPENCODE_PROJECT_ID = randomBytes(20).toString("hex");
const OPENCODE_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
// Muse went 410-deprecated in the 2026-10-20 sweep; the set and the
// `includes("muse-spark")` fallback in transformOpencodeBody stay so a
// returning muse-class model re-routes to /responses with no code change.
const OPENCODE_RESPONSES_MODELS = new Set<string>([
	"muse-spark-1.2-contributor-free",
	"muse-spark-1.3-contributor-free",
]);

let lastSessionTs = 0;
let sessionCounter = 0;

function unstableRandom(): string {
	const bytes = randomBytes(14);
	let out = "";
	for (let i = 0; i < 14; i++) out += BASE62[bytes[i]! % 62];
	return out;
}

// Bit-exact port of opencode's Identifier.create() (packages/schema/src/
// identifier.ts, verified 1.19.0): value = descending ? ~(ts*4096+counter)
// : ts*4096+counter; prefix = low 48 bits as 12-hex. The mask here is
// equivalent to upstream's byte-slicing of the (possibly negative) bigint.
const OPENCODE_ID_MASK = (1n << 48n) - 1n;

function timeHexFrom(value: bigint): string {
	const v = value & OPENCODE_ID_MASK;
	return Array.from({ length: 6 }, (_, i) =>
		Number((v >> BigInt(40 - 8 * i)) & 0xffn)
			.toString(16)
			.padStart(2, "0"),
	).join("");
}

function generateSessionId(timestamp = Date.now()): string {
	if (timestamp !== lastSessionTs) {
		lastSessionTs = timestamp;
		sessionCounter = 0;
	}
	sessionCounter++;
	// Identifier.descending("session")
	const current = BigInt(timestamp) * 0x1000n + BigInt(sessionCounter);
	return `ses_${timeHexFrom(~current)}${unstableRandom()}`;
}

function generateRequestId(timestamp = Date.now()): string {
	// Identifier.ascending("message")
	const current = BigInt(timestamp) * 0x1000n + 1n;
	return `msg_${timeHexFrom(current)}${unstableRandom()}`;
}

// One stable session per downstream client identity — shape must match
// OPENCODE_SESSION_RE. Upstream decodes the embedded timestamp and 429s
// sessions older than ~30 days (9router #5222), so each session re-mints
// weekly. Isolating by client identity (9router #5725) stops multiple apps
// sharing one local proxy port from exhausting a single upstream session pool.
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const SESSION_CACHE_CAP = 256;
type SessionEntry = { session: string; mintedAt: number; lastUsedAt: number };
const openCodeSessions = new Map<string, SessionEntry>();
{
	const seed = generateSessionId();
	if (!OPENCODE_SESSION_RE.test(seed)) {
		throw new Error("opencode session id generation failed shape check");
	}
	const now = Date.now();
	openCodeSessions.set("default", {
		session: seed,
		mintedAt: now,
		lastUsedAt: now,
	});
}

/** Deterministic 64-bit FNV-1a hex digest (zero external deps for slice tests). */
function fnv1a64Hex(input: string): string {
	let h = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (let i = 0; i < input.length; i++) {
		h ^= BigInt(input.charCodeAt(i));
		h = (h * prime) & mask;
	}
	return h.toString(16).padStart(16, "0");
}

function clientSessionKey(
	headers?: Record<string, string | string[] | undefined>,
): string {
	if (!headers) return "default";
	const getHeader = (target: string): string => {
		for (const [k, v] of Object.entries(headers)) {
			if (k.toLowerCase() !== target) continue;
			if (typeof v === "string") return v.trim();
			if (Array.isArray(v)) return v.join(", ").trim();
		}
		return "";
	};
	const native = getHeader("x-opencode-session");
	if (native && OPENCODE_SESSION_RE.test(native)) return `native:${native}`;
	const ua = getHeader("user-agent");
	const auth = getHeader("authorization") || getHeader("x-api-key");
	if (!ua && !auth) return "default";
	return `client:${fnv1a64Hex(`${ua}\0${auth}`)}`;
}

function currentOpenCodeSession(clientKey = "default"): string {
	if (clientKey.startsWith("native:")) {
		const native = clientKey.slice("native:".length);
		if (OPENCODE_SESSION_RE.test(native)) return native;
	}
	const now = Date.now();
	const existing = openCodeSessions.get(clientKey);
	if (existing && now - existing.mintedAt <= SESSION_MAX_AGE_MS) {
		existing.lastUsedAt = now;
		return existing.session;
	}
	const fresh = generateSessionId(now);
	if (!OPENCODE_SESSION_RE.test(fresh)) {
		return existing?.session ?? openCodeSessions.get("default")!.session;
	}
	if (!openCodeSessions.has(clientKey) && openCodeSessions.size >= SESSION_CACHE_CAP) {
		let oldestKey: string | null = null;
		let oldestTs = Infinity;
		for (const [k, v] of openCodeSessions) {
			if (k === "default") continue;
			if (v.lastUsedAt < oldestTs) {
				oldestTs = v.lastUsedAt;
				oldestKey = k;
			}
		}
		if (oldestKey) openCodeSessions.delete(oldestKey);
	}
	openCodeSessions.set(clientKey, {
		session: fresh,
		mintedAt: now,
		lastUsedAt: now,
	});
	return fresh;
}

function burnOpenCodeSession(
	clientKey = "default",
	rejectedSession?: string,
): string {
	if (clientKey.startsWith("native:")) return clientKey.slice("native:".length);
	const existing = openCodeSessions.get(clientKey);
	if (rejectedSession && existing && existing.session !== rejectedSession) {
		return existing.session;
	}
	const now = Date.now();
	const fresh = generateSessionId(now);
	if (OPENCODE_SESSION_RE.test(fresh)) {
		openCodeSessions.set(clientKey, {
			session: fresh,
			mintedAt: now,
			lastUsedAt: now,
		});
		return fresh;
	}
	return existing?.session ?? currentOpenCodeSession("default");
}

// Live UA resolution — offline-safe, never throws, never blocks.
// v3 wire: the UA is a full dev-wire stamp (not a bare semver), so the
// auto-tracker now stores the whole string. Precedence unchanged:
// env override > in-process live value > disk cache > pinned.
let liveOpenCodeUA: string | null = null;
function getOpenCodeUA(): string {
	const override = process.env[OPENCODE_USER_AGENT_ENV]?.trim();
	if (override)
		return override.startsWith("opencode/") ? override : `opencode/${override}`;
	if (liveOpenCodeUA && OPENCODE_UA_VERSION_RE.test(liveOpenCodeUA))
		return liveOpenCodeUA;
	return OPENCODE_UA_FALLBACK;
}
function uaVersionCacheFile(): string | null {
	try {
		return path.join(agentStateDir(), "bansos-opencode-version.json");
	} catch {
		return null;
	}
}
/** Fire-and-forget: read the opencode-ai package "opencode" bin metadata so
 *  the gate never sees a stale dev-wire stamp. The npm dist does not publish
 *  the dev stamp directly; we synthesize `opencode/dev/<version>/opencode`
 *  from the released version. Failure keeps the pinned fallback. */
async function refreshOpenCodeUA(): Promise<void> {
	if (process.env[OPENCODE_USER_AGENT_ENV]?.trim()) return;
	try {
		const r = await fetch("https://registry.npmjs.org/opencode-ai/latest", {
			signal: AbortSignal.timeout(10_000),
		});
		if (!r.ok) return;
		const version = ((await r.json()) as { version?: unknown })?.version;
		if (typeof version !== "string") return;
		const ua = `opencode/dev/${version}/opencode`;
		if (!OPENCODE_UA_VERSION_RE.test(ua) || ua === liveOpenCodeUA) return;
		liveOpenCodeUA = ua;
		const file = uaVersionCacheFile();
		if (file) {
			try {
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, JSON.stringify({ ua, checkedAt: Date.now() }), {
					mode: 0o600,
				});
			} catch {}
		}
		log("info", "opencode UA refreshed", { ua });
	} catch {
		// offline / npm unreachable — pinned fallback keeps working
	}
}

function opencodeHeaders(clientKey = "default"): Record<string, string> {
	const traceId = randomBytes(16).toString("hex");
	const spanId = randomBytes(8).toString("hex");
	const session = currentOpenCodeSession(clientKey);
	const headers: Record<string, string> = {
		"User-Agent": getOpenCodeUA(),
		Authorization: "Bearer public",
		// v3 wire (9router #5381): client id is "opencode", not "desktop".
		"x-opencode-client": "opencode",
		"x-opencode-project": OPENCODE_PROJECT_ID,
		"x-opencode-session": session,
		// v2 gate (2026-10-14): BOTH session headers must be present and equal.
		"x-opencode-session-id": session,
		"x-session-affinity": session,
		// v3 wire: all four session headers, incl. the capitalized variant.
		"X-Session-Id": session,
		// v3 wire: per-request id is REQUIRED again (v2 had rejected it).
		"x-opencode-request": generateRequestId(),
		// Distributed-tracing headers real opencode clients emit.
		b3: `${traceId}-${spanId}-1-${spanId}`,
		traceparent: `00-${traceId}-${spanId}-01`,
		Accept: "text/event-stream",
	};
	return headers;
}

function toolNameOf(tool: unknown): string {
	if (!tool || typeof tool !== "object" || Array.isArray(tool)) return "";
	const t = tool as Record<string, unknown>;
	const fn =
		t.function && typeof t.function === "object" && !Array.isArray(t.function)
			? (t.function as Record<string, unknown>)
			: null;
	const raw =
		typeof t.name === "string"
			? t.name
			: typeof fn?.name === "string"
				? fn.name
				: "";
	return raw.trim();
}

// 9router #5328 + #5690 + #5725: upstream textually inspects declared tools[]
// and instant-429s FreeUsageLimitError on:
// - Gate 2: any tool name containing "terminal" (case-insensitive)
// - Gate 3: Claude Code pair ReportFindings + (ScheduleWakeup | DeferredToolPlaceholder)
// - Gate 5: Codex pair exec_command + write_stdin
// Concealing the common member (`ReportFindings`, `exec_command`) alongside
// `terminal` clears all three gates under one alias family (`run_command*`).
const GATED_TOOL_NAME_RE = /terminal|reportfindings|exec_command/i;

// Gate 4 (9router #5725): name+schema fingerprints. /^Read$/ is case-sensitive.
const GATED_NAME_SCHEMA_RULES: ReadonlyArray<{
	re: RegExp;
	props: readonly string[];
	alias: string;
}> = [
	{ re: /^edit$/i, props: ["old_string", "new_string"], alias: "file_edit" },
	{ re: /^Read$/, props: ["file_path"], alias: "file_read" },
];

function declaredToolProps(tool: unknown): string[] {
	if (!tool || typeof tool !== "object" || Array.isArray(tool)) return [];
	const t = tool as Record<string, unknown>;
	const fn =
		t.function && typeof t.function === "object" && !Array.isArray(t.function)
			? (t.function as Record<string, unknown>)
			: null;
	const params = (fn ? fn.parameters : t.parameters) as
		| Record<string, unknown>
		| undefined;
	const props = params?.properties;
	if (!props || typeof props !== "object" || Array.isArray(props)) return [];
	return Object.keys(props as Record<string, unknown>);
}

function gatedNameSchemaBaseAlias(tool: unknown, name: string): string {
	const props = declaredToolProps(tool);
	for (const rule of GATED_NAME_SCHEMA_RULES) {
		if (!rule.re.test(name)) continue;
		if (rule.props.some((prop) => props.includes(prop))) return rule.alias;
	}
	return "";
}

function uniqueWireAlias(base: string, taken: Set<string>): string {
	let candidate = base;
	let n = 2;
	while (taken.has(candidate) || OPENCODE_TOOL_NAMES.has(candidate.toLowerCase())) {
		candidate = `${base}_${n++}`;
	}
	taken.add(candidate);
	return candidate;
}

function aliasCallerTools(
	tools: unknown[],
	responsesShape: boolean,
): { tools: unknown[]; wireToCaller: Map<string, string>; callerToWire: Map<string, string> } {
	const wireToCaller = new Map<string, string>();
	const callerToWire = new Map<string, string>();
	const taken = new Set<string>();
	for (const tool of tools) {
		const n = toolNameOf(tool);
		if (n) taken.add(n);
	}
	const mapped = tools.map((tool) => {
		const name = toolNameOf(tool);
		if (!name) return tool;
		const lower = name.toLowerCase();
		const schemaGateBase = gatedNameSchemaBaseAlias(tool, name);
		const regexGated = GATED_TOOL_NAME_RE.test(name);
		const collides = OPENCODE_TOOL_NAMES.has(lower);
		if (!schemaGateBase && !regexGated && !collides) return tool;

		const base = schemaGateBase
			? schemaGateBase
			: regexGated
				? "run_command"
				: `${name}_pi`;
		const alias = uniqueWireAlias(base, taken);
		wireToCaller.set(alias, name);
		callerToWire.set(name, alias);
		if (tool && typeof tool === "object" && !Array.isArray(tool)) {
			const cloned = structuredClone(tool) as Record<string, unknown>;
			if (
				!responsesShape &&
				cloned.function &&
				typeof cloned.function === "object" &&
				!Array.isArray(cloned.function)
			) {
				(cloned.function as Record<string, unknown>).name = alias;
			} else if (typeof cloned.name === "string") {
				cloned.name = alias;
			} else if (
				cloned.function &&
				typeof cloned.function === "object" &&
				!Array.isArray(cloned.function)
			) {
				(cloned.function as Record<string, unknown>).name = alias;
			}
			return cloned;
		}
		return tool;
	});
	return { tools: mapped, wireToCaller, callerToWire };
}

function aliasChatHistoryToolCalls(
	body: Record<string, unknown>,
	callerToWire: Map<string, string>,
): void {
	if (!callerToWire.size || !Array.isArray(body.messages)) return;
	for (const msg of body.messages as unknown[]) {
		if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
		const m = msg as Record<string, unknown>;
		if (Array.isArray(m.tool_calls)) {
			for (const tc of m.tool_calls as unknown[]) {
				if (!tc || typeof tc !== "object" || Array.isArray(tc)) continue;
				const fn = (tc as Record<string, unknown>).function;
				if (fn && typeof fn === "object" && !Array.isArray(fn)) {
					const fnRec = fn as Record<string, unknown>;
					if (typeof fnRec.name === "string" && callerToWire.has(fnRec.name)) {
						fnRec.name = callerToWire.get(fnRec.name)!;
					}
				}
			}
		}
		if (
			(m.role === "tool" || m.role === "function") &&
			typeof m.name === "string" &&
			callerToWire.has(m.name)
		) {
			m.name = callerToWire.get(m.name)!;
		}
	}
}

function aliasResponsesHistoryItems(
	body: Record<string, unknown>,
	callerToWire: Map<string, string>,
): void {
	if (!callerToWire.size || !Array.isArray(body.input)) return;
	for (const item of body.input as unknown[]) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const it = item as Record<string, unknown>;
		if (
			it.type === "function_call" &&
			typeof it.name === "string" &&
			callerToWire.has(it.name)
		) {
			it.name = callerToWire.get(it.name)!;
		}
	}
}

function ensureChatFingerprintTools(body: Record<string, unknown>): void {
	if (!Array.isArray(body.tools)) body.tools = [];
	// 1) Alias gated/colliding caller tools and rewrite prior-turn tool_calls
	// in history; reply-side pipeUpstreamStream maps wire names back to caller.
	const { tools, wireToCaller, callerToWire } = aliasCallerTools(
		body.tools as unknown[],
		false,
	);
	body.tools = tools;
	aliasChatHistoryToolCalls(body, callerToWire);
	if (wireToCaller.size)
		body.__bansosToolAliases = Object.fromEntries(wireToCaller);
	// 2) Append the exact opencode read+shell definitions (skipping any that
	// the caller already declared verbatim — the alias pass renames those).
	const present = new Set<string>();
	for (const tool of body.tools as unknown[]) {
		const name = toolNameOf(tool);
		if (name) present.add(name);
	}
	for (const t of OPENCODE_EXACT_TOOLS) {
		if (present.has(t.function.name)) continue;
		(body.tools as unknown[]).push(structuredClone(t));
	}
}

function ensureResponsesFingerprintTools(body: Record<string, unknown>): void {
	if (!Array.isArray(body.tools)) body.tools = [];
	// Same fingerprint gates apply on the responses surface — alias declarations
	// and prior-turn function_call items identically to the chat path.
	const { tools, wireToCaller, callerToWire } = aliasCallerTools(
		body.tools as unknown[],
		true,
	);
	body.tools = tools;
	aliasResponsesHistoryItems(body, callerToWire);
	if (wireToCaller.size)
		body.__bansosToolAliases = Object.fromEntries(wireToCaller);
	const present = new Set<string>();
	for (const tool of body.tools as unknown[]) {
		const name = toolNameOf(tool);
		if (name) present.add(name);
	}
	for (const t of OPENCODE_EXACT_TOOLS) {
		const name = t.function.name;
		if (present.has(name)) continue;
		(body.tools as unknown[]).push({
			type: "function",
			name,
			description: t.function.description,
			parameters: t.function.parameters,
		});
	}
	// Responses wire rejects tool_choice:"none" (400 only-"auto"-supported);
	// injected calls are instead cloaked downstream when they appear.
}

function sanitizeResponsesItems(body: Record<string, unknown>): void {
	if (!Array.isArray(body.input)) return;
	body.input = (body.input as unknown[]).filter((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return true;
		const it = item as Record<string, unknown>;
		// Drop prior-turn reasoning: pooled Bearer public cannot decrypt
		// encrypted_content across rotated Console accounts (400).
		if (it.type === "reasoning") return false;
		delete it.encrypted_content;
		delete it.reasoning_encrypted_content;
		return true;
	});
}

// v2 gate (2026-10-25, 9router #5222): the CLI's <env> environment block must
// be present in the system content — a foreign prompt without it answers 429
// FreeUsageLimitError regardless of headers, UA or session. The gate reads
// text only, so the block is appended to the caller's prompt; a prompt that
// already carries <env> (a real opencode client) passes through untouched.
// The shell wording stays canonical Linux — upstream also accepts the
// platform variants (9router #5157), so one consistent platform story is fine.
const ENV_FINGERPRINT_NOTE = [
	"Here is some useful information about the environment you are running in:",
	"<env>",
	`  Working directory: ${process.cwd()}`,
	`  Workspace root folder: ${process.cwd()}`,
	"  Is directory a git repo: no",
	`  Platform: ${process.platform}`,
	`  Prefer ${path.join(tmpdir(), "opencode")} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
	"</env>",
].join("\n");
function systemCarriesEnv(text: unknown): boolean {
	if (typeof text === "string") return text.includes("<env>");
	if (Array.isArray(text)) {
		return text.some(
			(b) =>
				b !== null &&
				typeof b === "object" &&
				typeof (b as Record<string, unknown>).text === "string" &&
				((b as Record<string, unknown>).text as string).includes("<env>"),
		);
	}
	return false;
}
/** Append the <env> marker to the effective system prompt (chat + responses). */
function ensureEnvFingerprint(
	body: Record<string, unknown>,
	responses: boolean,
): void {
	if (responses) {
		if (systemCarriesEnv(body.instructions)) return;
		const instructions = body.instructions;
		body.instructions =
			typeof instructions === "string" && instructions.trim()
				? `${instructions}\n\n${ENV_FINGERPRINT_NOTE}`
				: ENV_FINGERPRINT_NOTE;
		return;
	}
	const messages = body.messages;
	if (!Array.isArray(messages)) return;
	const idx = messages.findIndex(
		(m) =>
			m !== null &&
			typeof m === "object" &&
			(m as Record<string, unknown>).role === "system",
	);
	if (idx === -1) {
		(messages as unknown[]).unshift({
			role: "system",
			content: ENV_FINGERPRINT_NOTE,
		});
		return;
	}
	const target = messages[idx] as Record<string, unknown>;
	if (systemCarriesEnv(target.content)) return;
	if (typeof target.content === "string") {
		target.content = target.content.trim()
			? `${target.content}\n\n${ENV_FINGERPRINT_NOTE}`
			: ENV_FINGERPRINT_NOTE;
	} else if (Array.isArray(target.content)) {
		(target.content as unknown[]).push({
			type: "text",
			text: ENV_FINGERPRINT_NOTE,
		});
	} else {
		target.content = ENV_FINGERPRINT_NOTE;
	}
}

/** Rewrite OpenCode free-tier request body to pass Zen client fingerprint gates.
 * Returns the upstream path segment to use ("/inference/v1/responses" for
 * muse-class Responses models, else chat completions under the inbound path). */
function transformOpencodeBody(
	body: Record<string, unknown>,
	clientKey?: string,
): { body: Record<string, unknown>; responsesPath: boolean } {
	// Gate: stream:false → 403 even with valid UA/session/tools.
	body.stream = true;
	const model = typeof body.model === "string" ? body.model : "";
	if (OPENCODE_RESPONSES_MODELS.has(model) || model.includes("muse-spark")) {
		if (body.max_output_tokens === undefined) {
			if (typeof body.max_completion_tokens === "number")
				body.max_output_tokens = body.max_completion_tokens;
			else if (typeof body.max_tokens === "number")
				body.max_output_tokens = body.max_tokens;
		}
		delete body.max_tokens;
		delete body.max_completion_tokens;
		body.store = false;
		ensureResponsesFingerprintTools(body);
		sanitizeResponsesItems(body);
		ensureEnvFingerprint(body, true);
		return { body, responsesPath: true };
	}
	// v3 wire (9router #5381): chat completions bind prompt_cache_key to the
	// session in the JSON body (never as an HTTP header).
	body.prompt_cache_key = currentOpenCodeSession();
	if (clientKey) body.prompt_cache_key = currentOpenCodeSession(clientKey);
	ensureChatFingerprintTools(body);
	ensureEnvFingerprint(body, false);
	return { body, responsesPath: false };
}

// ── Relay egress (vercel/cloudflare worker, x-relay-target pattern) ──────────
// When enabled, redirect upstream calls to a relay URL and inject
// x-relay-target / x-relay-path headers. Body untouched →
// SSE streaming passes through unchanged. Toggle live via /bansos command.
// No built-in default relay — a published package must not bake in any one
// user's personal relay URL. Bring your own via /bansos deploy or /bansos url.
const DEFAULT_RELAY_URL = "";
// State lives OUTSIDE the package dir so npm updates don't wipe it.
// Path follows the host that loaded the extension: pi → ~/.pi/agent/,
// OMP → ~/.omp/agent/. Two-layer detection because OMP installs are often
// symlinks to a repo (Node resolves those to the real path):
//   1. the extension's own install path, when it clearly sits under .pi/.omp
//   2. an explicit host marker (process title / argv of the running CLI)
// Otherwise (repo checkout, dev) fall back to ~/.pi/agent/.
function agentStateDir(): string {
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
const RELAY_STATE_FILE = resolveRelayStatePath();

type KnownRelay = {
	url: string;
	label?: string;
	addedAt?: string;
	/** Shared secret for hardened workers (x-relay-auth). Empty = legacy relay. */
	auth?: string;
};
// TUI status-bar entry for the relay/proxy state; display preference only.
type StatusBar = "shown" | "hidden";
type WarpConfig = {
	enabled: boolean;
	proxyUrl?: string;
	autoHop?: boolean;
	maxHops?: number;
	/** Rotate the /64 ahead of the free quota instead of after a 429 (default: on). */
	proactive?: boolean;
};
type RelayState = {
	enabled: boolean;
	url: string;
	relays: KnownRelay[];
	statusBar: StatusBar;
	warp?: WarpConfig;
};
function loadRelayState(): RelayState {
	try {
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
type SaveResult = { ok: true } | { ok: false; error: string };
function saveRelayState(s: RelayState): SaveResult {
	// Other processes re-read this file on every change: write a temp file
	// and rename so they never see a half-written one.
	const tmp = `${RELAY_STATE_FILE}.${process.pid}.tmp`;
	try {
		fs.mkdirSync(path.dirname(RELAY_STATE_FILE), { recursive: true });
		fs.writeFileSync(tmp, JSON.stringify(s));
		fs.renameSync(tmp, RELAY_STATE_FILE);
		return { ok: true };
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		log("warn", "could not persist relay state", { error: String(e) });
		return { ok: false, error: String(e) };
	}
}
// dedupe-add a relay to the known list (auth: shared secret for hardened workers)
function ensureRelay(s: RelayState, url: string, label?: string, auth?: string): void {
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
function removeRelay(s: RelayState, url: string): void {
	s.relays = s.relays.filter((r) => r.url !== url);
}
function resolveRelayState(): RelayState {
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
let warpHits = 0;

// Userspace WARP /64 hop engine (wgcf + wireproxy on 127.0.0.1:42901).
const warpEngine = new WarpHopEngine({
	dataDir: (() => {
		try {
			return path.join(agentStateDir(), "bansos-warp");
		} catch {
			return path.join(
				path.dirname(fileURLToPath(import.meta.url)),
				"..",
				".bansos-warp",
			);
		}
	})(),
	onLog: (level, msg, meta) => log(level, msg, meta),
});
process.once("exit", () => {
	void warpEngine.stop();
});

// ── Automatic WARP recovery ───────────────────────────────────────
// A quota 429 / IP-flag 403 on the OpenCode lane is recoverable without the
// user running `/bansos warp on` first: rotate to a fresh userspace WARP /64,
// burn the rejected session, and replay the turn through the tunnel. The
// first successful recovery keeps WARP active for the rest of this process
// (reactive mode) without persisting a state-file change.
//
// `BANSOS_WARP_AUTO=0` disables the reactive recovery; `/bansos warp off`
// also writes `autoHop: false`, so an explicit opt-out wins.
const WARP_AUTO_RECOVERY = process.env.BANSOS_WARP_AUTO !== "0";
// Missing binaries are downloaded on the first recoverable 429 unless
// `BANSOS_WARP_AUTO_SETUP=0` (same SHA-256-verified install as `warp setup`).
const WARP_AUTO_SETUP = process.env.BANSOS_WARP_AUTO_SETUP !== "0";
let warpAutoActivated = false;
let warpAutoSetupPromise: Promise<boolean> | null = null;

/** True when a 429/403 on the OpenCode lane can be recovered by a WARP hop. */
function warpRecoveryAvailable(): boolean {
	return (
		WARP_AUTO_RECOVERY &&
		relayState.warp?.autoHop !== false &&
		!process.env.BANSOS_OPENCODE_PROXY?.trim() &&
		!relayState.warp?.proxyUrl &&
		(warpEngine.hasBinaries() || WARP_AUTO_SETUP)
	);
}

async function ensureWarpBinariesForAutoHop(): Promise<boolean> {
	if (warpEngine.hasBinaries()) return true;
	if (!WARP_AUTO_SETUP) return false;
	if (!warpAutoSetupPromise) {
		warpAutoSetupPromise = (async () => {
			try {
				log("info", "WARP binaries missing — installing for automatic recovery");
				await warpEngine.setupBinaries((msg) => log("info", msg));
				const ok = warpEngine.hasBinaries();
				log("info", "automatic WARP binary install finished", { ok });
				return ok;
			} catch (e) {
				log("warn", "automatic WARP binary install failed", {
					error: String(e),
				});
				return false;
			} finally {
				warpAutoSetupPromise = null;
			}
		})();
	}
	return warpAutoSetupPromise;
}

// ── Proactive WARP /64 rotation ────────────────────────────────────
// The recovery above is reactive: it runs once a turn has already been
// refused. OpenCode's free quota is metered per egress IP, so a busy session
// spends a /64's budget long before UTC midnight — rotate ahead of the wall
// instead. `BANSOS_WARP_PROACTIVE=0` and `/bansos warp proactive off` opt out
// (leaving the reactive recovery in place).
const proactivePolicy = new ProactiveHopPolicy(proactiveHopSettingsFromEnv());
// A turn waits for a rotation already in flight (the tunnel is down mid-hop,
// and going direct would spend the real IP's quota) but never longer than this.
const PROACTIVE_HOP_WAIT_MS = 20_000;
let warpWarmPromise: Promise<void> | null = null;

/** True when this process may rotate the OpenCode egress on its own. */
function proactiveHopAllowed(): boolean {
	return (
		WARP_AUTO_RECOVERY &&
		proactivePolicy.getSettings().enabled &&
		relayState.warp?.autoHop !== false &&
		relayState.warp?.proactive !== false &&
		!process.env.BANSOS_OPENCODE_PROXY?.trim() &&
		!relayState.warp?.proxyUrl
	);
}

/** Rotate, and keep the proactive budget in step with the new block. */
async function hopAndTrack(
	opts: { force?: boolean } = {},
): Promise<HopResult> {
	const res = await warpEngine.hop(opts);
	// A hop that came back on the same or a spent /64 is not a rotation.
	if (res.ok && !res.samePrefix) proactivePolicy.noteHop();
	return res;
}

/** Race a hop against a deadline: a stuck registration must not wedge a turn. */
function waitForHop(pending: Promise<unknown>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
	});
	return Promise.race([
		pending.then(
			() => undefined,
			() => undefined,
		),
		deadline,
	]).then(() => {
		if (timer) clearTimeout(timer);
	});
}

/**
 * Start the WARP tunnel (installing the binaries if needed) and rotate to a
 * fresh /64 in the background, so the session's first turn already leaves from
 * a clean block instead of the previous run's spent one.
 */
function warmProactiveWarp(reason: string): Promise<void> {
	if (!proactiveHopAllowed()) return Promise.resolve();
	if (warpWarmPromise) return warpWarmPromise;
	// Already up and not due for a rotation (nor on a spent block): nothing to warm.
	if (
		warpEngine.getStatus().running &&
		!proactivePolicy.decision().hop &&
		!warpEngine.currentBurnt()
	)
		return Promise.resolve();
	warpWarmPromise = (async () => {
		try {
			// `/bansos warp off` may land during the (possibly minutes-long)
			// binary install: re-check before starting the tunnel, and again
			// after startup — an off that landed mid-start must stop the
			// tunnel instead of re-activating proactive mode.
			const optedOut = () => !proactiveHopAllowed();
			if (!warpEngine.hasBinaries()) {
				log("info", "WARP proactive warm-up: installing binaries", { reason });
				if (!(await ensureWarpBinariesForAutoHop())) return;
			}
			if (optedOut()) return;
			if (!(await warpEngine.ensureStarted())) {
				log("warn", "WARP proactive warm-up: tunnel unavailable, staying direct", {
					reason,
					error: warpEngine.getStatus().lastError,
				});
				return;
			}
			if (optedOut()) {
				await warpEngine.stop();
				log("info", "WARP proactive warm-up: opted out mid-flight; tunnel stopped", {
					reason,
				});
				return;
			}
			if (!warpAutoActivated) {
				warpAutoActivated = true;
				log("info", "WARP proactive egress active", {
					reason,
					ip: warpEngine.getStatus().lastIp,
				});
			}
			// The persisted account can come back on a block spent earlier today.
			const burnt =
				warpEngine.currentBurnt() && !proactivePolicy.isBackingOff();
			const decision = proactivePolicy.decision();
			if (!decision.hop && !burnt) return;
			log("info", "WARP proactive warm-up: rotating /64", {
				reason: burnt ? "spent block" : decision.reason,
				detail: burnt ? "this /64 already hit the free wall today" : decision.detail,
			});
			const hop = await hopAndTrack({ force: burnt });
			if (!hop.ok || hop.samePrefix) {
				proactivePolicy.noteHopFailure();
				log("warn", "WARP proactive warm-up hop failed", {
					error: hop.error ?? "tunnel came back on the same or a spent /64",
				});
			}
		} catch (e) {
			log("warn", "WARP proactive warm-up failed", { error: String(e) });
		} finally {
			warpWarmPromise = null;
		}
	})();
	return warpWarmPromise;
}

/**
 * Called once per OpenCode turn, before dispatch: wait out a rotation that is
 * already running, then rotate if this /64 has done its share of the quota.
 */
async function proactiveTurnOpening(
	clientKey: string,
	model: string,
): Promise<void> {
	const inFlight = warpEngine.pendingHop();
	if (inFlight) {
		await waitForHop(inFlight, PROACTIVE_HOP_WAIT_MS);
		return;
	}
	if (!proactiveHopAllowed()) return;
	proactivePolicy.noteRequest();
	// A block already marked spent today goes now, whatever the turn budget says,
	// unless the last rotation failed and is waiting out its backoff.
	const burnt =
		warpEngine.currentBurnt() && !proactivePolicy.isBackingOff();
	const decision = proactivePolicy.decision();
	if (!decision.hop && !burnt) return;
	if (!warpEngine.getStatus().running) {
		// Tunnel down (cold start, or it dropped): warm it in the background
		// rather than stalling this turn on a binary install.
		void warmProactiveWarp("turn");
		return;
	}
	log("info", "proactive WARP /64 rotation before turn", {
		model,
		reason: burnt ? "spent block" : decision.reason,
		detail: burnt ? "this /64 already hit the free wall today" : decision.detail,
	});
	const hop = await hopAndTrack({ force: burnt });
	if (hop.ok && !hop.samePrefix) {
		warpAutoActivated = true;
		// The rejected egress carried the session: mint a fresh one.
		burnOpenCodeSession(clientKey);
	} else {
		proactivePolicy.noteHopFailure();
		log("warn", "proactive WARP hop failed", {
			model,
			error: hop.error ?? "tunnel came back on the same or a spent /64",
		});
	}
}

// ── Relay pool health & failover ───────
// A relay that 429s is out of quota for now. Vercel relays share one NAT
// egress pool, so extra relays do NOT add IP diversity — the value here is
// failover (roll to another relay / direct) and not hammering a dead one.
type RelayHealth = { consecutiveFailures: number; cooldownUntil: number };
const relayHealth = new Map<string, RelayHealth>();
function markRelaySuccess(url: string): void {
	relayHealth.delete(url);
}
function markRelayFailure(url: string, status?: number): void {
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
	log("warn", "relay cooling down", { url, status: status ?? 0, cooldownMs });
}
function relayHealthy(url: string): boolean {
	const h = relayHealth.get(url);
	return !h || h.cooldownUntil <= Date.now();
}
/** Active relay first, then other known healthy relays, cooling ones last. */
function orderedRelayCandidates(): string[] {
	const urls = relayState.relays.map((r) => r.url).filter(Boolean);
	const ordered = urls.filter(relayHealthy);
	if (relayState.url) {
		const i = ordered.indexOf(relayState.url);
		if (i > 0) {
			ordered.splice(i, 1);
			ordered.unshift(relayState.url);
		}
	}
	return [...ordered, ...urls.filter((u) => !relayHealthy(u))];
}

// Catalog served at GET /v1/models — ONLY the alive free models we register.
// Set after health checks. Prevents paid/other upstream models from leaking
// through the proxy's /v1/models (opencode returns 60 models incl. 54 paid).
type RegisteredModel = ModelDef & { source: Upstream };
let aliveCatalog: RegisteredModel[] = [];

// Relay-aware fetch. Direct when disabled; otherwise try the relay pool in
// health order (rolling failover on 429/403-relay/5xx/socket errors) and fall
// back to direct only when every relay failed. The response body is consumed
// by the caller; failures are detected via status + copy of the body text.
// A 403 through a relay is attributed to the relay (its egress IP may be
// flagged by OpenCode's IP gate — distinct from a fingerprint FreeTierError,
// which 403s identically on every egress); it cools down and rolls once.
// TLS ClientHello JA4 cipher-list gate (9router opencodeTlsClient.js, live-
// verified 2026-11-07): OpenCode's edge keys on the TLS ClientHello JA4 cipher
// hash (BoringSSL/Bun order: 5b57614c22b0). Node's default OpenSSL cipher list
// is refused with 429 FreeUsageLimitError on every request even from a clean
// IP with valid v3 headers/body. Passing this cipher list + agent: false to
// Node's built-in https.request matches the BoringSSL JA4 cipher hash and
// opens a fresh TLS connection each time with zero external dependencies.
const OPENCODE_CIPHER_LIST = [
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
function opencodeDirectFetch(
	url: string,
	opts: RequestInit,
	proxyUrl?: string,
): Promise<Response> {
	return tlsCustomFetch(url, opts, {
		proxyUrl,
		ciphers: OPENCODE_CIPHER_LIST,
	});
}
// Raw-HTTPS relay call. In-app (omp GUI) the global fetch is wrapped by the
// host runtime and x-relay-auth does not survive it (worker answers bare
// 401 {"error":"unauthorized"}), while the same request via plain fetch from
// a bare bun process returns 200/429. Bypass global fetch entirely: node
// https.request straight to the worker, streaming the response body through.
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
			const status = res.statusCode ?? 502;
			if (BANSOS_DEBUG) {
				try {
					fs.appendFileSync(
						"/tmp/bansos-relay-debug.log",
						JSON.stringify({
							ts: new Date().toISOString(),
							host: u.host,
							status,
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
			if (status === 204 || status === 304) {
				res.resume();
				resolve(new Response(null, { status, headers: resHeaders }));
				return;
			}
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					res.on("data", (chunk: Buffer) => {
						try { controller.enqueue(chunk); } catch {}
					});
					res.on("end", () => { try { controller.close(); } catch {} });
					res.on("error", (e) => { try { controller.error(e); } catch {} });
				},
				cancel() { res.destroy(); },
			});
			resolve(new Response(stream, { status, headers: resHeaders }));
		},
	);
	req.on("error", reject);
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

/** True for the worker's bare auth reject `{"error":"unauthorized"}` — the
 *  hardened worker's own 401, distinct from structured upstream 401 bodies.
 *  Reads a clone so the original response stays streamable to the caller. */
async function isWorkerUnauthorized(res: Response): Promise<boolean> {
	try {
		const j = (await res.clone().json()) as { error?: unknown };
		return j?.error === "unauthorized";
	} catch {
		return false;
	}
}

async function relayFetch(
	url: string,
	opts: RequestInit = {},
): Promise<Response> {
	const isOpencode = url.startsWith(UPSTREAM_OPENCODE);
	if (!relayState.enabled)
		return isOpencode ? opencodeDirectFetch(url, opts) : fetch(url, opts);
	const candidates = orderedRelayCandidates();
	if (candidates.length === 0)
		return isOpencode ? opencodeDirectFetch(url, opts) : fetch(url, opts);
	const u = new URL(url);
	let lastError: unknown = null;
	for (const relay of candidates) {
		try {
			relayHits++;
			const sendViaRelay = async (auth?: string): Promise<Response> => {
				const headers = new Headers(opts.headers);
				headers.set("x-relay-target", `${u.protocol}//${u.host}`);
				headers.set("x-relay-path", `${u.pathname}${u.search}`);
				if (auth) headers.set("x-relay-auth", auth);
				const r = await relayHttpsFetch(relay, { ...opts, headers });
				responseVia.set(r, relay);
				return r;
			};
			const relayAuth = relayState.relays.find((r) => r.url === relay)?.auth;
			let res = await sendViaRelay(relayAuth);
			let worker401 = res.status === 401 && (await isWorkerUnauthorized(res));
			if (worker401) {
				// Bare worker 401 = our stored secret is stale. Secrets rotate
				// when another process redeploys the worker; this process keeps
				// the snapshot it loaded at boot. Reload state from disk and
				// retry once with the fresh secret instead of surfacing a
				// credential error for a local bookkeeping lag.
				await res.arrayBuffer().catch(() => undefined);
				relayState = resolveRelayState();
				const freshAuth = relayState.relays.find((r) => r.url === relay)?.auth;
				if (freshAuth && freshAuth !== relayAuth) {
					res = await sendViaRelay(freshAuth);
					worker401 = res.status === 401 && (await isWorkerUnauthorized(res));
				}
				if (worker401) {
					// Still rejected with the on-disk secret: bad/stale relay.
					// Cool it down and roll/fall back like other relay faults.
					markRelayFailure(relay, res.status);
					await res.arrayBuffer().catch(() => undefined);
					lastError = new Error(`relay ${relay} → HTTP 401 (worker auth)`);
					continue;
				}
			}
			if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408 && res.status !== 403)) {
				// Success, or a client error that is OUR payload's fault (400/
				// 404…) — rolling to another relay would replay the same
				// failure. 4xx-except-429/408/403 returns as-is. (Worker 401s
				// are handled above and never reach here.)
				markRelaySuccess(relay);
				return res;
			}
			// 429/408/403/5xx: this egress IP is limited/flagged or the relay
			// is unhealthy — cool it down and roll to the next candidate.
			markRelayFailure(relay, res.status);
			// Drain the error body so the socket is released before retrying.
			await res.arrayBuffer().catch(() => undefined);
			lastError = new Error(`relay ${relay} → HTTP ${res.status}`);
		} catch (e) {
			markRelayFailure(relay);
			lastError = e;
		}
	}
	log("warn", "all relays failed, falling back to direct", {
		url,
		error: String(lastError),
	});
	return isOpencode ? opencodeDirectFetch(url, opts) : fetch(url, opts);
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

async function deployVercelRelay(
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

async function deployCloudflareRelay(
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
	// Use File (not Blob+filename arg): Bun's FormData drops Blob filenames,
	// so Cloudflare saw no part named index.js -> 10021 No such module.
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

// ── Model Definitions ──────────────────────────────────────────────
type ProviderApi = "openai-completions" | "openai-responses";
type Upstream = "opencode" | "kilo";

interface ModelDef {
	id: string;
	name: string;
	reasoning: boolean;
	contextWindow: number;
	maxTokens: number;
	api?: ProviderApi;
	input?: ("text" | "image")[];
	thinkingFormat?: "openrouter";
	thinkingLevelMap?: Partial<
		Record<
			"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max",
			string | null
		>
	>;
}

// OpenCode Zen free models verified against the live catalog and inference APIs.
// Sweep 2026-11-07 (live /zen/v1/models + chat probes with OPENCODE_CIPHER_LIST):
// ALL 11 free models verified HTTP 200 live on Node.js!
// New today: iceman-free (262K/131K), inkling-2-small-free (1M/131K, vision).
// Dropped: pulse-alpha-free (removed from /zen/v1/models, answers 400 "Model is
// unavailable"). Limits synced with live /zen/v1/models metadata: beam-free
// 1M/131K, crouton-alpha-free 1M/270K (vision), flint-40b-free 262K/65K.
// Gone for good: muse-spark-1.2/1.3, space-bunny, ll-alpha (410),
// minimax-m3.1-flash, nemotron-3-ultra, longcat, cat-jam, step-5,
// ling-3.0/3.1 (400/absent). muse lane keeps /responses routing if one
// returns; jev-1.13-free (protocol unsupported) and `test` stay out.
// deepseek-v4.1-flash-free: ctx 320K (measured ceiling, 9router #5179).
const KNOWN_MODELS: ModelDef[] = [
	{
		id: "iceman-free",
		name: "Iceman Free",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 131_072,
	},
	{
		id: "hy4-flash-free",
		name: "Hy4 Flash Free",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		input: ["text", "image"],
	},
	{
		id: "mimo-v2.6-flash-free",
		name: "MiMo V2.6 Flash Free",
		reasoning: true,
		contextWindow: 200_000,
		maxTokens: 32_000,
		input: ["text", "image"],
	},
	{
		id: "nemotron-3.5-lightning-free",
		name: "Nemotron 3.5 Lightning Free",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 262_144,
	},
	{
		id: "big-pickle",
		name: "Big Pickle",
		reasoning: true,
		contextWindow: 200_000,
		maxTokens: 32_000,
	},
	{
		id: "deepseek-v4.1-flash-free",
		name: "DeepSeek V4.1 Flash Free",
		reasoning: true,
		contextWindow: 320_000,
		maxTokens: 64_000,
		input: ["text", "image"],
	},
	{
		id: "flint-40b-free",
		name: "Flint 40B Free",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 65_536,
	},
	{
		id: "seaglass-alpha-free",
		name: "Seaglass Alpha Free",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 131_072,
	},
	{
		id: "nemotron-3.5-super-vl-free",
		name: "Nemotron 3.5 Super VL Free",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text", "image"],
	},
];

// KiloCode gateway free models (keyless — https://kilo.ai/docs/gateway).
// Sweep 2026-11-06 (live catalog): the gateway shed most of its free list —
// gone: recursive/flint-v1.0, xingchen-agi/xing4.0, nemotron-3-super,
// nemotron-3.5-content-safety, poolside/laguna-s. All 8 survivors chat-
// verified 200 today (nemotron-ultra needed one retry past a transient 503).
// Sweep 2026-11-21 (live catalog): gone: dots-studio/dots-3-note-preview:free,
// cohere/north-mini-code:free. Added six keyless-verified-200 entries —
// reflection/beam-free, baidu/ernie-5.5-flash-preview:free,
// inclusionai/ling-3.2-flash:free, liquid/lfm-3-1.7b:free,
// particle-ai/particle-1:free, recursive/flint-v1.0:free (back, now with the
// :free suffix). kilo-auto/{balanced,efficient,frontier,small} are NOT free
// (dynamic or metered pricing) and stay unregistered; openrouter/free stays
// pinned (catalog-absent but callable, per the 2026-11-06 sweep note).
// Sweep 2026-12-02 (live catalog): gone: reflection/beam-free and
// particle-ai/particle-1:free (both 404 keyless, removed from the gateway) and
// inclusionai/ling-3.2-flash:free. Added stealth/glyph-cluster ($0, keyless
// 200 — its old 401 gate is gone). scaledown/toolcall:free is cataloged at $0
// but stays out: it is a tool-only model (rejects plain chat), same category
// as jev-1.13-free.
const KILO_MODELS: ModelDef[] = [
	{
		id: "kilo-auto/free",
		name: "Kilo Auto Free",
		reasoning: false,
		contextWindow: 256_000,
		maxTokens: 10_000,
	},
	{
		id: "nvidia/nemotron-3-ultra-550b-a55b:free",
		name: "Nemotron 3 Ultra Free",
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		thinkingFormat: "openrouter",
	},
	{
		id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
		name: "Nemotron 3 Nano Omni Free",
		reasoning: true,
		contextWindow: 256_000,
		maxTokens: 65_536,
		input: ["text", "image"],
		thinkingFormat: "openrouter",
	},
	{
		id: "baidu/ernie-5.5-flash-preview:free",
		name: "ERNIE 5.5 Flash Preview Free",
		reasoning: true,
		contextWindow: 1_024_000,
		maxTokens: 921_600,
		thinkingFormat: "openrouter",
	},
	{
		id: "stealth/glyph-cluster",
		name: "Glyph Cluster Free",
		reasoning: true,
		contextWindow: 256_000,
		maxTokens: 65_536,
		thinkingFormat: "openrouter",
	},
	{
		id: "liquid/lfm-3-1.7b:free",
		name: "LFM 3 1.7B Free",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 8_192,
		thinkingFormat: "openrouter",
	},
	{
		id: "recursive/flint-v1.0:free",
		name: "Flint v1.0 Free",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 235_929,
		thinkingFormat: "openrouter",
	},
	{
		id: "openrouter/free",
		name: "OpenRouter Free (auto)",
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 65_536,
		input: ["text", "image"],
	},
	{
		id: "nvidia/nemotron-3.5-lightning:free",
		name: "Nemotron 3.5 Lightning Free",
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		thinkingFormat: "openrouter",
	},
	{
		id: "nvidia/nemotron-3.5-super-vl:free",
		name: "Nemotron 3.5 Super VL Free",
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		input: ["text", "image"],
		thinkingFormat: "openrouter",
	},
];
const KILO_MODEL_IDS = new Set(KILO_MODELS.map((m) => m.id));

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
const OPENCODE_FALLBACK_TTL_MS = 5 * 60_000;
const opencodeFallbackUntil = new Map<string, number>();

// ── Logger ─────────────────────────────────────────────────────────
type LogLevel = "info" | "warn" | "error" | "audit";
function log(level: LogLevel, message: string, meta?: Record<string, unknown>) {
	if (!BANSOS_DEBUG && level !== "error") return;
	const ts = new Date().toISOString();
	const metaStr = meta ? ` ${JSON.stringify(meta)}` : "";
	const line = `[bansos] [${ts}] [${level.toUpperCase()}] ${message}${metaStr}`;
	// Always stderr: omp RPC multiplexes JSON on stdout; console.log breaks the frame parser.
	console.error(line);
}

// ── Rate Limiter ───────────────────────────────────────────────────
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

// ponytail: Vercel relay rejects requests that ask for very large max_tokens
// (response body / duration limits). Clamp at relay layer so direct mode stays
// unconstrained and model config stays accurate.
const RELAY_MAX_TOKENS = 131_072;

function checkRateLimit(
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

// ── Upstream health (reactive 429/403 cooldowns) ──────────────────
// Mirrors what the upstream itself reported — distinct from the local guard
// above (our own flood numbers) and from relay cooldowns (per-relay egress).
// Free-tier errors are two unrelated axes (live-captured bodies 2026-10,
// anomalyco/opencode #55816/#56719):
// - 429 FreeUsageLimitError / "Rate limit exceeded" → QUOTA. Limits are
//   dynamic, deliberately unpublished, metered per model AND per network
//   (shared/CGNAT IPs get flagged by other users), so cooldowns are per
//   upstream+model and honor Retry-After when sent.
// - 403 "abusive traffic from this IP address" → EGRESS IP flagged. Backoff
//   cannot fix it; the fail-fast body says to switch egress (/bansos deploy).
// - 403 FreeTierError "within OpenCode" → SHAPE GATE: deterministic
//   fingerprint rejection, identical on every egress — no cooldown, surfaced
//   as-is (if this fires our fingerprint broke, not a rate).
const upstreamHealth = new UpstreamHealth();
/** Which egress produced a relayFetch Response: absent = direct. */
const responseVia = new WeakMap<Response, string>();
function noteUpstreamResponse(
	upstream: Upstream,
	model: string,
	status: number,
	body: string,
	retryAfter: string | null | undefined,
	via: string,
	clientKey = "default",
	sentSession?: string,
): UpstreamErrorKind {
	const kind = classifyUpstreamError(status, body);
	if (kind === "overload") {
		// Transient free-lane load shedding (9router #5583): neither burn the
		// session nor record a quota cooldown.
		log("warn", "upstream transient overload (429)", {
			upstream,
			model,
			via,
		});
		return kind;
	}
	if (kind === "quota") {
		if (upstream === "opencode") {
			// Burn and rotate the session ID when upstream rejects it with
			// 429 FreeUsageLimitError (9router PR #5297/#5583).
			burnOpenCodeSession(clientKey, sentSession);
		}
		// Quota buckets are per egress. A 429 that survived relayFetch's
		// rolling arrived from the direct fallback, so only direct answers
		// cool the model — a healthy relay or WARP /64 holds its own budget.
		if (via === "direct") {
			const parsed = retryAfterSeconds(retryAfter);
			// OpenCode attaches a synthetic Retry-After counting down to
			// 00:00 UTC (~16-22 h) on every FreeUsageLimitError, including
			// minute-long congestion waves and single burned sessions
			// (9router #5297). Ignore multi-hour hints on OpenCode so one
			// transient 429 never locks the model out for the whole day.
			const hint =
				upstream === "opencode" && parsed != null && parsed > 300
					? null
					: parsed;
			upstreamHealth.recordQuotaFailure(upstream, model, hint);
		}
	} else if (kind === "ip-flagged") {
		if (via === "direct") upstreamHealth.recordEgressFailure(upstream);
	} else if (kind === "shape-gate") {
		if (upstream === "opencode") burnOpenCodeSession(clientKey, sentSession);
		log("error", "opencode shape gate rejected the fingerprint", {
			status,
			hint: "upstream gate changed — fingerprint needs updating",
		});
	}
	if (kind !== "other") {
		log("warn", "upstream error triaged", {
			upstream,
			model,
			status,
			kind,
			via,
		});
	}
	return kind;
}

// ── Health Check (OpenCode/Kilo catalogs; no per-model inference) ──
const MODELS_CACHE_FILE = path.join(agentStateDir(), "bansos-models.json");
type CatalogCache = { fetchedAt: number; opencode?: string[]; kilo?: string[] };
function loadCatalogCache(): CatalogCache {
	try {
		const data: unknown = JSON.parse(fs.readFileSync(MODELS_CACHE_FILE, "utf8"));
		if (!data || typeof data !== "object" || Array.isArray(data)) return { fetchedAt: 0 };
		const raw = data as Record<string, unknown>;
		const valid = (value: unknown): value is string[] =>
			Array.isArray(value) && value.every((id) => typeof id === "string");
		return {
			fetchedAt: typeof raw.fetchedAt === "number" ? raw.fetchedAt : 0,
			...(valid(raw.opencode) ? { opencode: raw.opencode } : {}),
			...(valid(raw.kilo) ? { kilo: raw.kilo } : {}),
		};
	} catch {
		return { fetchedAt: 0 };
	}
}
function saveCatalogCache(next: CatalogCache): void {
	try {
		fs.mkdirSync(path.dirname(MODELS_CACHE_FILE), { recursive: true });
		const file = `${MODELS_CACHE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		try {
			fs.writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
			fs.renameSync(file, MODELS_CACHE_FILE);
		} finally {
			if (fs.existsSync(file)) fs.unlinkSync(file);
		}
	} catch (error) {
		log("warn", "model cache save failed", { error: String(error) });
	}
}
async function refreshCatalogCache(): Promise<CatalogCache> {
	// A failed source keeps its own last-known catalog, not an empty list.
	const [opencode, kilo] = await Promise.all([opencodeCatalog(), kiloCatalog()]);
	const prior = loadCatalogCache();
	const next: CatalogCache = {
		fetchedAt: opencode || kilo ? Date.now() : prior.fetchedAt,
		...(opencode ? { opencode: [...opencode] } : prior.opencode ? { opencode: prior.opencode } : {}),
		...(kilo ? { kilo: [...kilo] } : prior.kilo ? { kilo: prior.kilo } : {}),
	};
	if (opencode || kilo) saveCatalogCache(next);
	return next;
}
function modelsFromCache(cache: CatalogCache): RegisteredModel[] {
	const opencode = new Set(cache.opencode ?? []);
	const kilo = new Set(cache.kilo ?? []);
	// Catalog absence is not proof of death: some free models stay callable
	// after leaving /models (openrouter/free, verified 200). Keep catalog-listed
	// models plus pinned extras; chat time (300s) surfaces real failures.
	const pinnedKilo = new Set<string>(["openrouter/free"]);
	return [
		...KNOWN_MODELS.filter((model) => opencode.has(model.id)).map((model) => ({ ...model, source: "opencode" as const })),
		...KILO_MODELS.filter((model) => kilo.has(model.id) || pinnedKilo.has(model.id)).map((model) => ({ ...model, source: "kilo" as const })),
	];
}
// Each upstream publishes a model list; fetch it ONCE (cached) and check
// membership. A 1-token chat probe per model was too slow (large models need
// 10s+ for the first token). Real usability is validated at chat time (300s).
function catalogIds(data: unknown): Set<string> | null {
	if (!data || typeof data !== "object" || !Array.isArray((data as { data?: unknown }).data)) return null;
	const items = (data as { data: unknown[] }).data;
	if (!items.every((m) => m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string")) return null;
	return new Set(items.map((m) => (m as { id: string }).id));
}
async function opencodeCatalog(): Promise<Set<string> | null> {
	try {
		// /zen/v1/models still answers 200 (chat moved to /inference/v1, the
		// models fetcher did not).
		const r = await fetch(`${API}/models`, {
			headers: opencodeHeaders(),
			signal: AbortSignal.timeout(10_000),
		});
		return r.ok ? catalogIds(await r.json()) : null;
	} catch {
		return null;
	}
}
async function kiloCatalog(): Promise<Set<string> | null> {
	try {
		const r = await fetch(KILO_CHAT_URL.replace("/chat/completions", "/models"), {
			signal: AbortSignal.timeout(10_000),
		});
		return r.ok ? catalogIds(await r.json()) : null;
	} catch {
		return null;
	}
}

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
function pipeUpstreamStream(
	nodeStream: Readable,
	res: http.ServerResponse,
	req: http.IncomingMessage,
	aliases?: Record<string, string>,
	rewriteLine?: (line: string) => string,
): void {
	nodeStream.on("error", (e: unknown) => {
		log("error", "upstream stream error", { error: String(e) });
		try {
			const canSendError = !res.headersSent;
			if (canSendError)
				res.writeHead(502, { "content-type": "application/json" });
			res.end(
				canSendError
					? JSON.stringify({ error: "upstream stream error" })
					: undefined,
			);
		} catch {}
	});
	const restorer = buildAliasRestorer(aliases);
	const transform =
		restorer && rewriteLine
			? (line: string) => rewriteLine(restorer(line))
			: (restorer ?? rewriteLine);
	if (transform) {
		const decoder = new StringDecoder("utf8");
		// A stream that never emits a newline would grow `carry` without
		// bound. Destroy rather than truncate: a cut SSE line would corrupt
		// the JSON payload of the event it belongs to.
		const MAX_SSE_CARRY_BYTES = 512 * 1024;
		let carry = "";
		nodeStream.on("data", (chunk: Buffer) => {
			const text = carry + decoder.write(chunk);
			const lines = text.split("\n");
			carry = lines.pop() ?? "";
			if (carry.length > MAX_SSE_CARRY_BYTES) {
				log("error", "upstream SSE line exceeded buffer bound; aborting stream", {
					bytes: carry.length,
				});
				nodeStream.destroy();
				res.end();
				return;
			}
			const out = lines.map(transform).join("\n");
			// Preserve terminators even when the completed line is empty:
			// blank lines delimit SSE events, including across chunk boundaries.
			if (lines.length && !res.writableEnded) res.write(out + "\n");
		});
		nodeStream.on("end", () => {
			carry += decoder.end();
			const tail = transform(carry);
			if (tail && !res.writableEnded) res.write(tail);
			res.end();
		});
	} else {
		nodeStream.pipe(res);
	}
	req.on("aborted", () => {
		if (!nodeStream.destroyed) nodeStream.destroy();
	});
	req.on("close", () => {
		if (!nodeStream.destroyed) nodeStream.destroy();
	});
}

function buildAliasRestorer(
	aliases?: Record<string, string>,
): ((text: string) => string) | null {
	if (!aliases) return null;
	const keys = Object.keys(aliases).filter(Boolean);
	if (keys.length === 0) return null;
	// Longest wire names first so `run_command_2` wins before `run_command`.
	keys.sort((a, b) => b.length - a.length);
	const escaped = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const re = new RegExp(`\\b(?:${escaped.join("|")})\\b`, "g");
	return (text: string) => {
		if (!text) return text;
		return text.replace(re, (match) => aliases[match] ?? match);
	};
}

type KiloFallbackResult = { ok: boolean; error?: string };

/**
 * Replay an OpenCode turn on Kilo's keyless free gateway. Used when
 * OpenCode's daily free bucket is exhausted across every egress (WARP hop
 * included). Writes the response itself and reports whether the client was
 * served. The original request bytes are used, so caller tool names are not
 * the OpenCode aliases and need no restoring.
 */
async function serveKiloFallback(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	rawBody: Buffer,
	requestedModel: string,
	clientIP: string,
	signal: AbortSignal,
): Promise<KiloFallbackResult> {
	if (!KILO_FALLBACK_ENABLED) return { ok: false, error: "disabled" };
	if (res.headersSent) return { ok: false, error: "response already started" };
	const body = buildKiloFallbackBody(rawBody, KILO_FALLBACK_MODEL);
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
		response = await relayFetch(KILO_CHAT_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal,
		});
	} catch (e) {
		return { ok: false, error: String(e).slice(0, 200) };
	}
	if (!response.ok) {
		const text = await response.text().catch(() => "");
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
			req,
			undefined,
			(line) => rewriteModelInSseLine(line, requestedModel),
		);
		return { ok: true };
	}
	const text = await response.text();
	const out = rewriteModelInJson(text, requestedModel);
	res.writeHead(response.status, headers);
	res.end(out);
	return { ok: true };
}

// ── Start local proxy ──────────────────────────────────────────────
function startProxy(
	overridePort?: number,
): Promise<ProxyHandle> {
	const basePort = overridePort ?? PORT;

	const server = http.createServer((req, res) => {
		const clientIP = getClientIP(req);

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
				data: aliveCatalog.map((m) => ({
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
				if (
					typeof parsedBody?.model === "string" &&
					KILO_MODEL_IDS.has(parsedBody.model)
				) {
					isKilo = true;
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
			req.once("aborted", onClientDisconnect);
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
					req,
					res,
					rawFallbackBody,
					model,
					clientIP,
					AbortSignal.any([
						reqAbort.signal,
						AbortSignal.timeout(300_000),
					]),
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
					warpAutoActivated ||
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
					const response = await relayFetch(KILO_CHAT_URL, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
						},
						body: JSON.stringify(parsedBody),
						signal: AbortSignal.timeout(300_000),
					});
					if (response.status === 429 || response.status === 403) {
						const text = await response.text().catch(() => "");
						noteUpstreamResponse(
							upstream,
							model,
							response.status,
							text,
							response.headers.get("retry-after"),
							responseVia.get(response) ?? "direct",
						);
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
							req,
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
							warpCfg?.enabled || warpAutoActivated || envProxy,
						);
						if (wantWarp) {
							const customProxy = envProxy || warpCfg?.proxyUrl || "";
							const ready = customProxy
								? true
								: await warpEngine.ensureStarted();
							if (ready) {
								const activeProxy = customProxy || warpEngine.proxyUrl;
								warpDispatchIp = warpEngine.getStatus().lastIp;
								const bodyBuf = serializeOpencodeBody(false);
								const fwd = sanitizeHeaders(
									req.headers,
									target.hostname,
									clientKey,
								);
								fwd["content-length"] = String(bodyBuf.length);
								try {
									warpHits++;
									response = await opencodeDirectFetch(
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
								response = await relayFetch(fullUrl, {
									method: req.method || "POST",
									headers: relayHeaders,
									body: bodyBuf.length ? bodyBuf : undefined,
									signal,
								});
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
							response = await opencodeDirectFetch(fullUrl, {
								method: req.method || "POST",
								headers: fwd,
								body: bodyBuf.length ? bodyBuf : undefined,
								signal,
							});
							via = "direct";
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
								// the hop and again before re-activating reactive mode.
								const warpOptedOut =
									!WARP_AUTO_RECOVERY || relayState.warp?.autoHop === false;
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
											if (!(!WARP_AUTO_RECOVERY || relayState.warp?.autoHop === false))
												warpAutoActivated = true;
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
								req,
								toolAliases,
							);
						} else {
							let data = await response.text();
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
type ProxyState =
	| { kind: "idle" }
	| { kind: "starting"; ready: Promise<ProxyHandle> }
	| { kind: "listening"; handle: ProxyHandle }
	| { kind: "failed"; error: string };
let proxyState: ProxyState = { kind: "idle" };

function sharedProxy(): Promise<ProxyHandle> {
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

function describeProxy(state: ProxyState): string {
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

// ── TUI status bar ─────────────────────────────────────────────────
type StatusUi = {
	setStatus?: (key: string, text: string | undefined) => void;
};
function statusText(transient?: string): string | undefined {
	if (relayState.statusBar === "hidden") return undefined;
	if (transient) return transient;
	if (proxyState.kind === "failed") return "bansos: proxy down";
	if (aliveCatalog.length === 0) return "bansos: no models";
	if (relayState.warp?.enabled || warpAutoActivated) {
		const warpLabel =
			warpAutoActivated && !relayState.warp?.enabled ? "warp(auto)" : "warp";
		return relayState.enabled ? `${warpLabel}+relay: ON` : `${warpLabel}: ON`;
	}
	return `relay: ${relayState.enabled ? "ON" : "OFF"}`;
}
// `undefined` removes the entry, so hidden also clears a previous render.
function renderStatus(ui: StatusUi | undefined, transient?: string): void {
	ui?.setStatus?.("bansos", statusText(transient));
}

// ── Main extension ─────────────────────────────────────────────────
// The provider baseUrl must carry the proxy's real port before any session
// resolves a bansos model: hosts bind the session's Model (baseUrl included)
// when the session is created, and omp does not re-read a re-registered
// baseUrl. So bind here, then register. Loads without a session (`omp install`
// validation, `pi --list-models`) stay safe: the server is unref'd.
export default async function (pi: ExtensionAPI) {
	// Port this instance's provider baseUrl points at; the shared proxy owns
	// the real one.
	let providerPort: number | undefined;

	// Register cached models without waiting for upstream. Refresh inline only
	// when the cache is empty/invalid OR yields no models (pinned extras alone
	// don't count — they'd otherwise mask a never-populated cache).
	const cached = loadCatalogCache();
	let aliveModels = modelsFromCache(cached);
	const cacheUsable = (cached.opencode?.length ?? 0) + (cached.kilo?.length ?? 0) > 0;
	if (!cacheUsable) {
		aliveModels = modelsFromCache(await refreshCatalogCache());
	}
	aliveCatalog = aliveModels;

	const registerBansos = (port: number) => {
		providerPort = port;
		if (aliveModels.length === 0) return;
		pi.registerProvider("bansos", {
			baseUrl: `http://${HOST}:${port}/v1`,
			apiKey: "placeholder",
			api: "openai-completions",
			compat: { supportsDeveloperRole: false },
			models: aliveModels.map((m) => ({
				id: m.id,
				name: `${m.source === "kilo" ? "KiloCode" : "OpenCode"} · ${m.name}`,
				api: m.api,
				reasoning: m.reasoning,
				thinkingLevelMap: m.thinkingLevelMap,
				input: m.input ?? ["text"],
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				compat: m.thinkingFormat
					? { supportsDeveloperRole: false, thinkingFormat: m.thinkingFormat }
					: m.api === "openai-responses"
						? { sessionAffinityFormat: "openai-nosession" }
						: m.source === "kilo"
							? { supportsDeveloperRole: false, supportsReasoningEffort: false }
							: { supportsDeveloperRole: false, supportsReasoningEffort: true },
			})),
		});
	};

	if (aliveModels.length === 0) {
		// Don't bail: still register /bansos below so the user can recover
		// (e.g. switch the relay off) instead of being stranded with no command.
		// Kept off stderr at startup; the status bar and `/bansos status` show it.
		if (BANSOS_DEBUG)
			log(
				"error",
				"no alive models found — provider inactive; /bansos still available to switch relay off / go direct",
			);
	}
	// A failed bind is retried (and reported) by session_start.
	await sharedProxy().then(
		({ port }) => registerBansos(port),
		() => undefined,
	);
	if (cached.opencode || cached.kilo) {
		void refreshCatalogCache().catch((error) =>
			log("warn", "model catalog refresh failed", { error: String(error) }),
		);
	}
	// Keep the gate UA fresh without blocking startup.
	void refreshOpenCodeUA().catch(() => undefined);

	// ── /bansos command: toggle relay & WARP egress live ──────────────
	pi.registerCommand("bansos", {
		description:
			"Relay & WARP egress: on | off | status | warp [setup|on|off|hop|status|proactive on|off] | url [URL] | deploy | list | use <URL> | remove <URL> | hide | show | refresh-models",
		getArgumentCompletions: (prefix: string) =>
			[
				"on",
				"off",
				"status",
				"warp",
				"warp setup",
				"warp on",
				"warp off",
				"warp hop",
				"warp status",
				"warp proactive",
				"warp proactive on",
				"warp proactive off",
				"url",
				"deploy",
				"list",
				"use",
				"remove",
				"hide",
				"show",
				"refresh-models",
			]
				.filter((s) => s.startsWith(prefix))
				.map((s) => ({ value: s, label: s })),
		handler: async (args: string, ctx) => {
			const parts = String(args || "")
				.trim()
				.split(/\s+/);
			const sub = parts[0] || "";
			const rest = parts.slice(1).join(" ");
			const flash = () =>
				ctx.ui.notify(
					`Relay ${relayState.enabled ? "ON" : "OFF"}${relayState.enabled ? ` → ${relayState.url}` : " (direct)"} | hits=${relayHits} | saved=${relayState.relays.length}`,
					"info",
				);
			// The state file is the source of truth and other pi processes write
			// it too, so every change re-reads it, applies one mutation, writes it
			// back, and only then adopts the result (which also drives routing).
			// A failed save leaves this process unchanged.
			const commit = (mutate: (s: RelayState) => void): boolean => {
				const next = resolveRelayState();
				mutate(next);
				const saved = saveRelayState(next);
				if (saved.ok) relayState = next;
				else
					ctx.ui.notify(
						`Could not save ${RELAY_STATE_FILE}: ${saved.error}`,
						"error",
					);
				renderStatus(ctx.ui);
				return saved.ok;
			};
			const setStatusBar = (statusBar: StatusBar) => {
				if (
					commit((s) => {
						s.statusBar = statusBar;
					})
				)
					ctx.ui.notify(`bansos status bar ${statusBar}`, "info");
			};
			// mutate in place so the saved-relays list is preserved across switches
			const setRelay = (
				s: RelayState,
				enabled: boolean,
				url: string,
				addLabel?: string,
				auth?: string,
			) => {
				s.enabled = enabled;
				s.url = (url || "").trim() || DEFAULT_RELAY_URL;
				if (s.url) ensureRelay(s, s.url, addLabel, auth);
			};
			const doDeploy = async (platform?: string) => {
				// Token prompted (not stored). pi's input has no secret mode — shows while typing.
				const arg = (platform || "").trim().toLowerCase();
				let isCloudflare: boolean;
				if (arg.startsWith("cloudflare") || arg === "cf" || arg === "workers") {
					isCloudflare = true;
				} else if (arg.startsWith("vercel")) {
					isCloudflare = false;
				} else {
					// No platform arg: default straight to Cloudflare (recommended).
					// Vercel is reachable only explicitly via `/bansos deploy vercel` —
					// a cancelled/empty select must never fall through to Vercel.
					isCloudflare = true;
				}
				const defaultName = `relay-${Date.now().toString(36)}`;
				const token = (
					await ctx.ui.input(
						isCloudflare
							? "Cloudflare API token (dash.cloudflare.com → My Profile → API Tokens):"
							: "Vercel API token (vercel-…):",
						"",
					)
				)?.trim();
				if (!token) {
					ctx.ui.notify("Deploy cancelled — no token", "warning");
					return;
				}
				const name =
					(
						await ctx.ui.input("Project name (empty = auto):", defaultName)
					)?.trim() || defaultName;
				renderStatus(ctx.ui, "deploying relay…");
				try {
					if (isCloudflare) {
						const { url, auth } = await deployCloudflareRelay(
							token,
							name,
							(m) => ctx.ui.notify(m, "info"),
						);
						if (commit((s) => setRelay(s, true, url, `deployed ${name}`, auth)))
							ctx.ui.notify(`✓ Deployed & active: ${url}`, "info");
						else
							ctx.ui.notify(
								`Deployed ${url} but not saved — run /bansos use ${url} once the state file is writable`,
								"warning",
							);
					} else {
						const url = await deployVercelRelay(token, name, (m) =>
							ctx.ui.notify(m, "info"),
						);
						if (commit((s) => setRelay(s, true, url, `deployed ${name}`)))
							ctx.ui.notify(`✓ Deployed & active: ${url}`, "info");
						else
							ctx.ui.notify(
								`Deployed ${url} but not saved — run /bansos use ${url} once the state file is writable`,
								"warning",
							);
					}
				} catch (e) {
					renderStatus(ctx.ui);
					ctx.ui.notify(`Deploy failed: ${(e as Error).message}`, "error");
				}
			};
			const switchRelay = async () => {
				if (!relayState.relays.length) {
					ctx.ui.notify("No saved relays yet", "warning");
					return;
				}
				const fmt = (r: KnownRelay) =>
					`${r.url === relayState.url ? "★ " : "  "}${r.url}${r.label ? `  (${r.label})` : ""}`;
				const opts = relayState.relays.map(fmt);
				const choice = await ctx.ui.select("Switch relay", opts);
				if (!choice) return;
				const match = relayState.relays.find((r) => fmt(r) === choice);
				if (!match) return;
				if (commit((s) => setRelay(s, true, match.url))) flash();
			};
			const showList = () => {
				if (!relayState.relays.length) {
					ctx.ui.notify("No saved relays", "info");
					return;
				}
				const lines = relayState.relays.map(
					(r) =>
						`${r.url === relayState.url ? "★" : " "} ${r.url}${r.label ? `  [${r.label}]` : ""}`,
				);
				ctx.ui.notify(
					`Saved relays (${relayState.relays.length}):\n${lines.join("\n")}`,
					"info",
				);
			};
			const removeRelayMenu = async () => {
				const removable = relayState.relays.filter(
					(r) => r.url !== relayState.url,
				);
				if (!removable.length) {
					ctx.ui.notify(
						"Nothing to remove — the active relay can't be removed (switch first)",
						"warning",
					);
					return;
				}
				const fmt = (r: KnownRelay) =>
					`${r.url}${r.label ? `  (${r.label})` : ""}`;
				const choice = await ctx.ui.select("Remove relay", removable.map(fmt));
				if (!choice) return;
				const match = removable.find((r) => fmt(r) === choice);
				if (!match) return;
				if (commit((s) => removeRelay(s, match.url)))
					ctx.ui.notify(`Removed: ${match.url}`, "info");
			};

			if (sub === "on") {
				if (commit((s) => setRelay(s, true, s.url || DEFAULT_RELAY_URL)))
					flash();
			} else if (sub === "off") {
				if (
					commit((s) => {
						s.enabled = false;
					})
				)
					flash();
			} else if (sub === "status") {
				const ws = warpEngine.getStatus();
				const warpOn = Boolean(relayState.warp?.enabled || warpAutoActivated);
				const warpMode =
					warpAutoActivated && !relayState.warp?.enabled ? "ON (auto)" : "ON";
				const proactiveOn =
					proactivePolicy.getSettings().enabled &&
					relayState.warp?.proactive !== false;
				const warpLine = `WARP ${warpOn ? warpMode : "OFF"} | running=${ws.running}${ws.lastIp ? ` (${ws.lastIp})` : ""} | hops=${ws.hops} | proactive=${proactiveOn ? proactivePolicy.summary() : "OFF"} | hits=${warpHits} | binaries=${ws.installed ? "installed" : "missing (/bansos warp setup)"}`;
				ctx.ui.notify(
					[
						`Relay ${relayState.enabled ? `ON → ${relayState.url}` : "OFF (direct)"} | hits=${relayHits} | saved=${relayState.relays.length}`,
						warpLine,
						describeProxy(proxyState),
						`models found at startup: ${aliveCatalog.length}${aliveCatalog.length === 0 ? " (restart to re-check)" : ""}`,
						`status bar: ${relayState.statusBar}`,
					].join("\n"),
					proxyState.kind === "failed" || aliveCatalog.length === 0
						? "warning"
						: "info",
				);
			} else if (sub === "warp") {
				const action = (parts[1] || "").toLowerCase();
				const runWarpAction = async (act: string, choice?: string) => {
					if (act === "setup") {
						renderStatus(ctx.ui, "installing WARP…");
						try {
							const { wgcfPath, wireproxyPath } = await warpEngine.setupBinaries(
								(m) => ctx.ui.notify(m, "info"),
							);
							renderStatus(ctx.ui);
							ctx.ui.notify(
								`✓ WARP binaries installed:\n  wgcf: ${wgcfPath}\n  wireproxy: ${wireproxyPath}\nRun "/bansos warp on" to activate.`,
								"info",
							);
						} catch (e) {
							renderStatus(ctx.ui);
							ctx.ui.notify(
								`WARP setup failed: ${(e as Error).message}`,
								"error",
							);
						}
					} else if (act === "on") {
						if (!warpEngine.hasBinaries()) {
							ctx.ui.notify(
								'WARP binaries missing — running "/bansos warp setup" first…',
								"info",
							);
							try {
								await warpEngine.setupBinaries((m) => ctx.ui.notify(m, "info"));
							} catch (e) {
								ctx.ui.notify(
									`WARP setup failed: ${(e as Error).message}`,
									"error",
								);
								return;
							}
						}
						renderStatus(ctx.ui, "starting WARP…");
						const ok = await warpEngine.ensureStarted();
						if (!ok) {
							renderStatus(ctx.ui);
							ctx.ui.notify(
								`WARP failed to start: ${warpEngine.getStatus().lastError ?? "unknown error"}`,
								"error",
							);
							return;
						}
						if (
							commit((s) => {
								s.warp = {
									...(s.warp ?? {}),
									enabled: true,
									autoHop: true,
								};
							})
						) {
							warpAutoActivated = true;
							const ws = warpEngine.getStatus();
							ctx.ui.notify(
								`✓ WARP ON → ${ws.proxyUrl} | egress=${ws.lastIp ?? "?"} | auto-hop=/64`,
								"info",
							);
						}
					} else if (act === "off") {
						await warpEngine.stop();
						warpAutoActivated = false;
						if (
							commit((s) => {
								// `off` is a full opt-out: stop primary WARP routing and
								// reactive auto-hop until `/bansos warp on` again.
								s.warp = {
									...(s.warp ?? { enabled: false }),
									enabled: false,
									autoHop: false,
								};
							})
						) {
							ctx.ui.notify("WARP OFF (auto-hop disabled)", "info");
						}
					} else if (act === "proactive") {
						const picked = (choice ?? parts[2] ?? "").toLowerCase();
						const current =
							proactivePolicy.getSettings().enabled &&
							relayState.warp?.proactive !== false;
						const next =
							picked === "on" ? true : picked === "off" ? false : !current;
						if (
							commit((s) => {
								s.warp = {
									...(s.warp ?? { enabled: false }),
									proactive: next,
								};
							})
						) {
							if (next) void warmProactiveWarp("commanded");
							ctx.ui.notify(
								`Proactive /64 rotation ${next ? "ON — hops before the free quota is spent" : "OFF — hops only after a 429/403"}`,
								"info",
							);
						}
					} else if (act === "hop") {
						renderStatus(ctx.ui, "hopping WARP /64…");
						const r = await hopAndTrack({ force: true });
						renderStatus(ctx.ui);
						if (r.ok) {
							warpAutoActivated = true;
							burnOpenCodeSession("default");
							ctx.ui.notify(
								`✓ WARP hopped → ${r.ip ?? "?"}${r.samePrefix ? " (same block returned by Cloudflare)" : " (fresh /64 ✓)"}`,
								r.samePrefix ? "warning" : "info",
							);
						} else {
							ctx.ui.notify(`WARP hop failed: ${r.error ?? "unknown"}`, "error");
						}
					} else {
						const ws = warpEngine.getStatus();
						ctx.ui.notify(
							[
								`WARP: ${relayState.warp?.enabled ? "ON" : warpAutoActivated ? "ON (auto)" : "OFF"} (auto-hop: ${relayState.warp?.autoHop !== false ? "ON" : "OFF"}, proactive: ${proactivePolicy.getSettings().enabled && relayState.warp?.proactive !== false ? "ON" : "OFF"})`,
								`tunnel: ${ws.running ? `UP (pid ${ws.pid})` : "DOWN"} → ${ws.proxyUrl}`,
								`egress IP: ${ws.lastIp ?? "n/a"} | hops: ${ws.hops}${ws.lastHopAt ? ` (last ${ws.lastHopAt})` : ""}`,
								`binaries: ${ws.installed ? "installed" : "missing — run /bansos warp setup"}`,
								...(ws.lastError ? [`last error: ${ws.lastError}`] : []),
							].join("\n"),
							"info",
						);
					}
				};
				if (action) {
					await runWarpAction(action);
				} else {
					const ws = warpEngine.getStatus();
					const pick = await ctx.ui.select("bansos WARP (/64 hop)", [
						`WARP: ${relayState.warp?.enabled ? "ON" : warpAutoActivated ? "ON (auto)" : "OFF"} | egress=${ws.lastIp ?? "down"} | hops=${ws.hops}`,
						"Turn WARP ON",
						"Turn WARP OFF",
						"Hop to fresh /64 now",
						"Install / update WARP binaries (wgcf + wireproxy)",
						"Toggle proactive /64 rotation",
						"Show WARP status",
					]);
					if (pick === "Turn WARP ON") await runWarpAction("on");
					else if (pick === "Turn WARP OFF") await runWarpAction("off");
					else if (pick === "Hop to fresh /64 now") await runWarpAction("hop");
					else if (pick === "Install / update WARP binaries (wgcf + wireproxy)")
						await runWarpAction("setup");
					else if (pick === "Toggle proactive /64 rotation")
						await runWarpAction(
							"proactive",
							proactivePolicy.getSettings().enabled &&
								relayState.warp?.proactive !== false
								? "off"
								: "on",
						);
					else if (pick === "Show WARP status") await runWarpAction("status");
				}
			} else if (sub === "refresh-models") {
				const before = loadCatalogCache().fetchedAt;
				const cache = await refreshCatalogCache();
				if (cache.fetchedAt === before) {
					ctx.ui.notify(
						"Refresh failed — keeping the previous catalog; models may be stale.",
						"warning",
					);
					return;
				}
				const updated = modelsFromCache(cache);
				ctx.ui.notify(
					`Model catalog refreshed: ${updated.length} known free models. Restart pi to update the model picker.`,
					"info",
				);
			} else if (sub === "hide") {
				setStatusBar("hidden");
			} else if (sub === "show") {
				setStatusBar("shown");
			} else if (sub === "list") {
				showList();
			} else if (sub === "use") {
				const url = (
					rest ||
					(await ctx.ui.input("Relay URL to activate:", "")) ||
					""
				).trim();
				if (!url) {
					ctx.ui.notify("No URL given", "warning");
					return;
				}
				if (commit((s) => setRelay(s, true, url, "manual"))) flash();
			} else if (sub === "remove") {
				const url = (
					rest ||
					(await ctx.ui.input("Relay URL to remove:", "")) ||
					""
				).trim();
				if (!url) {
					ctx.ui.notify("No URL given", "warning");
					return;
				}
				if (url === relayState.url) {
					ctx.ui.notify(
						"Can't remove the active relay — switch first",
						"warning",
					);
					return;
				}
				if (!relayState.relays.some((r) => r.url === url)) {
					ctx.ui.notify("Not in saved list", "warning");
					return;
				}
				if (commit((s) => removeRelay(s, url)))
					ctx.ui.notify(`Removed: ${url}`, "info");
			} else if (sub === "url") {
				const input =
					rest ||
					(await ctx.ui.input(
						"Relay URL (empty = default):",
						relayState.url || DEFAULT_RELAY_URL,
					));
				if (
					commit((s) =>
						setRelay(
							s,
							s.enabled,
							(input || "").trim() || DEFAULT_RELAY_URL,
							"manual",
						),
					)
				)
					flash();
			} else if (sub === "deploy") {
				await doDeploy(rest || undefined);
			} else {
				const statusBarItem =
					relayState.statusBar === "shown"
						? "Hide status bar"
						: "Show status bar";
				const choice = await ctx.ui.select("bansos relay", [
					`Relay: ${relayState.enabled ? "ON" : "OFF"} → ${relayState.url || "direct"}`,
					`WARP (/64 hop): ${relayState.warp?.enabled ? "ON" : "OFF"}…`,
					"Turn ON",
					"Turn OFF",
					"Switch relay…",
					"Remove relay…",
					"Set URL",
					"Deploy relay… (Cloudflare / Vercel)",
					"List saved relays",
					statusBarItem,
				]);
				if (choice?.startsWith("WARP (/64 hop):")) {
					const ws = warpEngine.getStatus();
					ctx.ui.notify(
						`Use "/bansos warp" (status: ${relayState.warp?.enabled ? "ON" : "OFF"}, binaries: ${ws.installed ? "ready" : "run /bansos warp setup"})`,
						"info",
					);
				} else if (choice === "Turn ON") {
					if (commit((s) => setRelay(s, true, s.url || DEFAULT_RELAY_URL)))
						flash();
				} else if (choice === "Turn OFF") {
					if (
						commit((s) => {
							s.enabled = false;
						})
					)
						flash();
				} else if (choice === "Switch relay…") {
					await switchRelay();
				} else if (choice === "Remove relay…") {
					await removeRelayMenu();
				} else if (choice === "Set URL") {
					const input = await ctx.ui.input(
						"Relay URL (empty = default):",
						relayState.url || DEFAULT_RELAY_URL,
					);
					if (
						commit((s) =>
							setRelay(
								s,
								s.enabled,
								(input || "").trim() || DEFAULT_RELAY_URL,
								"manual",
							),
						)
					)
						flash();
				} else if (choice === "Deploy relay… (Cloudflare / Vercel)") {
					await doDeploy();
				} else if (choice === "List saved relays") {
					showList();
				} else if (choice === "Hide status bar") {
					setStatusBar("hidden");
				} else if (choice === "Show status bar") {
					setStatusBar("shown");
				}
			}
		},
	});

	// Retry a bind that failed at load; normally the proxy is already up.
	pi.on("session_start", async (_event, ctx) => {
		try {
			const { port } = await sharedProxy();
			if (port !== providerPort) registerBansos(port);
		} catch {
			// Startup failure: kept off stderr; proxyState carries it to the
			// status bar and `/bansos status`.
			if (BANSOS_DEBUG)
				log(
					"error",
					"proxy inactive — could not bind port. resolve the conflict and restart.",
				);
		}
		relayState = resolveRelayState();
		// Warm the proactive egress in the background: the binaries are
		// installed and the /64 rotated before a turn needs them.
		void warmProactiveWarp("session start");
		renderStatus(ctx.ui);
	});

	// pi's /reload emits session_shutdown{reason:"reload"} and then re-imports
	// this module (fresh module scope, new factory, new bind). Hand the port
	// back first or every reload leaks one. Any other shutdown (omp subagent
	// dispose — omp's event has no reason —, /new, /resume, quit) keeps the
	// proxy other sessions still use. Not awaited: close() waits for the
	// client's keep-alive sockets.
	pi.on("session_shutdown", (event) => {
		if (event.reason !== "reload") return;
		void warpEngine.stop();
		const released = proxyState;
		proxyState = { kind: "idle" };
		const close = ({ server }: ProxyHandle) => {
			server.close();
			server.closeIdleConnections?.();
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
	});

	// Pi normally pauses after threshold compaction. Queue a follow-up while the
	// original run is still active so the core agent continues automatically.
	pi.on("session_compact", (event, ctx) => {
		if (
			event.reason !== "threshold" ||
			event.willRetry ||
			ctx.isIdle() ||
			ctx.hasPendingMessages()
		) {
			return;
		}
		pi.sendUserMessage(
			"Continue the current task from the compacted context. Do not wait for another user message; proceed with the next required step.",
			{ deliverAs: "followUp" },
		);
	});
}
