/**
 * OpenCode v3 wire fingerprint: UA/sessions/headers, tool aliasing, and the
 * `<env>` system note. Kept free of network and proxy state so it is directly
 * unit-testable.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { agentStateDir, log } from "./core.ts";


// OpenCode Zen free-tier client fingerprint.
// v3 wire (2026-11-06, 9router PR #5381 — live-verified 200): the gate now
// requires parity with the v2 CLI dev wire: UA `opencode/dev/<build>/opencode`,
// x-opencode-client: "opencode", per-request x-opencode-request, all FOUR
// session headers, prompt_cache_key bound to the session, per-boot 40-hex
// project id. Legacy v1 shapes answer 429 FreeUsageLimitError since ~Nov 1.
// UA build tracks the dev wire stamp; env override wins as always.
export const OPENCODE_UA_FALLBACK = "opencode/dev/0.0.0-dev-202610272228/opencode";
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
export const OPENCODE_EXACT_TOOLS = [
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
export const OPENCODE_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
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

export function clientSessionKey(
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

export function currentOpenCodeSession(clientKey = "default"): string {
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

export function burnOpenCodeSession(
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
// auto-tracker stores the whole string. Precedence:
// env override > in-process live value > disk cache > pinned.
let liveOpenCodeUA: string | null = null;
let uaCacheLoaded = false;
const BARE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;
export function getOpenCodeUA(): string {
	const override = process.env[OPENCODE_USER_AGENT_ENV]?.trim();
	if (override) {
		if (override.startsWith("opencode/")) return override;
		// `BANSOS_OPENCODE_UA=1.19.0` means the dev-wire stamp for that build;
		// anything else is a deliberate custom UA and passes through.
		return BARE_VERSION_RE.test(override)
			? `opencode/dev/${override}/opencode`
			: override;
	}
	if (!liveOpenCodeUA) loadCachedOpenCodeUA();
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
/** Offline start: use the last resolved dev-wire stamp instead of the pinned
 *  fallback. The gate only checks the shape; the next refresh replaces it. */
function loadCachedOpenCodeUA(): void {
	if (uaCacheLoaded) return;
	uaCacheLoaded = true;
	const file = uaVersionCacheFile();
	if (!file) return;
	try {
		const data = JSON.parse(fs.readFileSync(file, "utf8")) as {
			ua?: unknown;
		};
		if (typeof data?.ua === "string" && OPENCODE_UA_VERSION_RE.test(data.ua)) {
			liveOpenCodeUA = data.ua;
		}
	} catch {
		// Missing/unreadable cache — pinned fallback keeps working.
	}
}
/** Fire-and-forget: read the opencode-ai package "opencode" bin metadata so
 *  the gate never sees a stale dev-wire stamp. The npm dist does not publish
 *  the dev stamp directly; we synthesize `opencode/dev/<version>/opencode`
 *  from the released version. Failure keeps the pinned fallback. */
export async function refreshOpenCodeUA(): Promise<void> {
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

export function opencodeHeaders(clientKey = "default"): Record<string, string> {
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

export function ensureChatFingerprintTools(body: Record<string, unknown>): void {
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

export function ensureResponsesFingerprintTools(body: Record<string, unknown>): void {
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
export const ENV_FINGERPRINT_NOTE = [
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
export function ensureEnvFingerprint(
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
export function transformOpencodeBody(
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
