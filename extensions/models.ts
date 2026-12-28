/**
 * Model catalog: curated free models, the live-registered subset served at
 * /v1/models, and the on-disk upstream catalog cache.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { API, KILO_CHAT_URL, agentStateDir, log } from "./core.ts";
import { opencodeHeaders } from "./wire.ts";

// ── Model Definitions ──────────────────────────────────────────────
export type ProviderApi = "openai-completions" | "openai-responses";
export type Upstream = "opencode" | "kilo";

export interface ModelDef {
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

// OpenCode Zen free models, synced against the live /zen/v1/models catalog
// (cost=0 entries) and verified through the inference surface.
// Sweep 2026-12-10 (0.9.5): added flint-v1.1-free (262K/262K) and
// muse-ember-1.1-free (1M/270K, vision); dropped beam-free and flint-40b-free
// (gone from the catalog). deepseek-v4.1-flash-free now advertises 200K/32K
// upstream. Skipped on purpose: jev-1.13-free (decision output, no tool
// support) and `test`. muse-spark routing stays in place if a Responses model
// returns.
// Sweep 2026-12-28 (0.9.6): dropped seaglass-alpha-free and
// subq-savant-1.4-free — 410 ModelDeprecated at chat time, gone from the live
// catalog. New zero-cost entries now arrive via auto-discovery (issue #19)
// instead of hand curation.
export const KNOWN_MODELS: ModelDef[] = [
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
		contextWindow: 200_000,
		maxTokens: 32_000,
		input: ["text", "image"],
	},
	{
		id: "flint-v1.1-free",
		name: "Flint 1.1 Free",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 262_144,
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
		id: "iceman-free",
		name: "Iceman Free",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 131_072,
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
		id: "muse-ember-1.1-free",
		name: "Muse Ember 1.1 Free",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 270_000,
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
		id: "nemotron-3.5-super-vl-free",
		name: "Nemotron 3.5 Super VL Free",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text", "image"],
	},
];

// KiloCode gateway free models (keyless — https://kilo.ai/docs/gateway).
// Sweep 2026-12-10 (0.9.5), live catalog `isFree=true` + keyless chat probes:
// added reflection/beam-contributor (1M/131K), recursive/flint-v1.1:free
// (262K/235K); dropped reflection/beam-free, baidu/ernie-5.5-flash-preview:free
// and recursive/flint-v1.0:free (gone from the gateway). Glyph Cluster now
// advertises 256K output, and kilo-auto/free 32K.
// Sweep 2026-12-28 (0.9.6): dropped meta/muse-ember-1.1:free — 404 model
// unknown at chat time, gone from the gateway catalog (the OpenCode lane
// keeps muse-ember-1.1-free). New free entries now arrive via auto-discovery
// (issue #19) instead of hand curation.
// Skipped on purpose: google/gemma-4-31b-it:free (cataloged free but its
// provider answered 429 on every 2026-12-10 probe) and
// scaledown/toolcall:free (tool-call-only: rejects requests without tools).
// kilo-auto/{balanced,efficient,frontier,small} are NOT free and stay out;
// openrouter/free stays pinned so it survives a catalog hiccup.
export const KILO_MODELS: ModelDef[] = [
	{
		id: "kilo-auto/free",
		name: "Kilo Auto Free",
		reasoning: false,
		contextWindow: 256_000,
		maxTokens: 32_768,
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
		id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
		name: "Nemotron 3 Nano Omni Free",
		reasoning: true,
		contextWindow: 256_000,
		maxTokens: 65_536,
		input: ["text", "image"],
		thinkingFormat: "openrouter",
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
	{
		id: "openrouter/free",
		name: "OpenRouter Free (auto)",
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 65_536,
		input: ["text", "image"],
	},
	{
		id: "recursive/flint-v1.1:free",
		name: "Flint 1.1 Free (Kilo)",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 235_929,
		thinkingFormat: "openrouter",
	},
	{
		id: "reflection/beam-contributor",
		name: "Beam 1.0 Contributor",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		thinkingFormat: "openrouter",
	},
	{
		id: "stealth/glyph-cluster",
		name: "Glyph Cluster",
		reasoning: true,
		contextWindow: 256_000,
		maxTokens: 256_000,
		thinkingFormat: "openrouter",
	},
];
export const KILO_MODEL_IDS = new Set(KILO_MODELS.map((m) => m.id));
export type RegisteredModel = ModelDef & { source: Upstream };
let aliveCatalog: RegisteredModel[] = [];

// Relay-aware fetch. Direct when disabled; otherwise try the relay pool in
// health order (rolling failover on 429/403-relay/5xx/socket errors) and fall
// back to direct only when every relay failed. The response body is consumed
// ── Health Check (OpenCode/Kilo catalogs; no per-model inference) ──
const MODELS_CACHE_FILE = path.join(agentStateDir(), "bansos-models.json");
export type CatalogCache = {
	fetchedAt: number;
	opencodeAt?: number;
	kiloAt?: number;
	opencode?: string[];
	kilo?: string[];
	// Auto-discovered zero-cost models (issue #19): derived from the live
	// catalog on every refresh, persisted so the served list survives
	// restarts with the cache.
	discovered?: { opencode: RegisteredModel[]; kilo: RegisteredModel[] };
};
// Runtime narrowing helpers for outside-controlled catalog JSON: read a
// field only after checking it exists with the expected type.
function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}
function numAt(record: Record<string, unknown> | null | undefined, key: string): number | undefined {
	const v = record?.[key];
	return typeof v === "number" ? v : undefined;
}
function strAt(record: Record<string, unknown> | null | undefined, key: string): string {
	const v = record?.[key];
	return typeof v === "string" ? v : "";
}
function strArrAt(record: Record<string, unknown> | null | undefined, key: string): string[] {
	const v = record?.[key];
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
function coerceDiscovered(value: unknown): RegisteredModel[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: RegisteredModel[] = [];
	for (const item of value) {
		const r = asRecord(item);
		if (!r || typeof r.id !== "string" || !r.id) continue;
		out.push({
			id: r.id,
			name: typeof r.name === "string" ? r.name : r.id,
			reasoning: r.reasoning === true,
			contextWindow: typeof r.contextWindow === "number" ? r.contextWindow : 128_000,
			maxTokens: typeof r.maxTokens === "number" ? r.maxTokens : 8_192,
			...(Array.isArray(r.input)
				? { input: r.input.filter((x): x is "text" | "image" => x === "text" || x === "image") }
				: {}),
			...(r.thinkingFormat === "openrouter" ? { thinkingFormat: "openrouter" as const } : {}),
			source: r.source === "kilo" ? ("kilo" as const) : ("opencode" as const),
		});
	}
	return out;
}
export function loadCatalogCache(): CatalogCache {
	try {
		const data: unknown = JSON.parse(fs.readFileSync(MODELS_CACHE_FILE, "utf8"));
		if (!data || typeof data !== "object" || Array.isArray(data)) return { fetchedAt: 0 };
		const raw = data as Record<string, unknown>;
		const valid = (value: unknown): value is string[] =>
			Array.isArray(value) && value.every((id) => typeof id === "string");
		const rawDiscovered = raw.discovered as Record<string, unknown> | undefined;
		const discovered = rawDiscovered && typeof rawDiscovered === "object"
			? {
					...(coerceDiscovered(rawDiscovered.opencode) ? { opencode: coerceDiscovered(rawDiscovered.opencode)! } : {}),
					...(coerceDiscovered(rawDiscovered.kilo) ? { kilo: coerceDiscovered(rawDiscovered.kilo)! } : {}),
				}
			: undefined;
		return {
			fetchedAt: typeof raw.fetchedAt === "number" ? raw.fetchedAt : 0,
			...(typeof raw.opencodeAt === "number" ? { opencodeAt: raw.opencodeAt } : {}),
			...(typeof raw.kiloAt === "number" ? { kiloAt: raw.kiloAt } : {}),
			...(valid(raw.opencode) ? { opencode: raw.opencode } : {}),
			...(valid(raw.kilo) ? { kilo: raw.kilo } : {}),
			...(discovered && Object.keys(discovered).length ? { discovered } : {}),
		};
	} catch {
		return { fetchedAt: 0 };
	}
}
export function saveCatalogCache(next: CatalogCache): void {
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
export function mergeCatalogCache(
	prior: CatalogCache,
	opencode: Set<string> | null,
	kilo: Set<string> | null,
	now: number,
	opencodeDiscovered?: RegisteredModel[] | null,
	kiloDiscovered?: RegisteredModel[] | null,
): CatalogCache {
	// Per-source stamps: a source that failed keeps its prior instant (seeded
	// from the legacy global fetchedAt when per-source fields are absent).
	const opencodeAt = opencode ? now : prior.opencodeAt ?? (prior.opencode ? prior.fetchedAt : undefined);
	const kiloAt = kilo ? now : prior.kiloAt ?? (prior.kilo ? prior.fetchedAt : undefined);
	// A failed source also keeps its prior discovered set, mirroring the ids.
	const discovered = {
		...(opencodeDiscovered
			? { opencode: opencodeDiscovered }
			: prior.discovered?.opencode
				? { opencode: prior.discovered.opencode }
				: {}),
		...(kiloDiscovered
			? { kilo: kiloDiscovered }
			: prior.discovered?.kilo
				? { kilo: prior.discovered.kilo }
				: {}),
	};
	return {
		fetchedAt: opencode || kilo ? now : prior.fetchedAt,
		...(opencodeAt ? { opencodeAt } : {}),
		...(kiloAt ? { kiloAt } : {}),
		...(opencode ? { opencode: [...opencode] } : prior.opencode ? { opencode: prior.opencode } : {}),
		...(kilo ? { kilo: [...kilo] } : prior.kilo ? { kilo: prior.kilo } : {}),
		...(Object.keys(discovered).length ? { discovered } : {}),
	};
}

let catalogRefreshInFlight: Promise<CatalogCache> | null = null;
export async function refreshCatalogCache(): Promise<CatalogCache> {
	// Serialize refreshes: concurrent callers (startup, /bansos catalog,
	// periodic) share one fetch round instead of racing writes.
	if (catalogRefreshInFlight) return catalogRefreshInFlight;
	catalogRefreshInFlight = doRefreshCatalogCache().finally(() => {
		catalogRefreshInFlight = null;
	});
	return catalogRefreshInFlight;
}
async function doRefreshCatalogCache(): Promise<CatalogCache> {
	// A failed source keeps its own last-known catalog, not an empty list.
	const [opencode, kilo] = await Promise.all([opencodeCatalog(), kiloCatalog()]);
	const prior = loadCatalogCache();
	const next = mergeCatalogCache(
		prior,
		opencode?.ids ?? null,
		kilo?.ids ?? null,
		Date.now(),
		opencode?.discovered ?? null,
		kilo?.discovered ?? null,
	);
	if (opencode || kilo) saveCatalogCache(next);
	// Announce what discovery just added (fresh set minus the prior one).
	const freshIds = (src: "opencode" | "kilo") =>
		(next.discovered?.[src] ?? [])
			.filter((m) => !(prior.discovered?.[src] ?? []).some((p) => p.id === m.id))
			.map((m) => m.id);
	const ocNew = freshIds("opencode");
	const kiloNew = freshIds("kilo");
	if (ocNew.length || kiloNew.length)
		log("info", "auto-discovered free models from upstream catalogs", {
			...(ocNew.length ? { opencode: ocNew } : {}),
			...(kiloNew.length ? { kilo: kiloNew } : {}),
		});
	return next;
}
export function modelsFromCache(cache: CatalogCache): RegisteredModel[] {
	const opencode = new Set(cache.opencode ?? []);
	const kilo = new Set(cache.kilo ?? []);
	// Catalog absence is not proof of death: some free models stay callable
	// after leaving /models (openrouter/free, verified 200). Keep catalog-listed
	// models plus pinned extras; chat time (300s) surfaces real failures.
	const pinnedKilo = new Set<string>(["openrouter/free"]);
	return [
		...KNOWN_MODELS.filter((model) => opencode.has(model.id)).map((model) => ({ ...model, source: "opencode" as const })),
		...KILO_MODELS.filter((model) => kilo.has(model.id) || pinnedKilo.has(model.id)).map((model) => ({ ...model, source: "kilo" as const })),
		// Auto-discovered entries (issue #19): derived from the live catalog at
		// refresh time, so a model that vanishes or turns paid drops out the
		// same way it arrived. Curated metadata always wins on collision.
		...(cache.discovered?.opencode ?? []),
		...(cache.discovered?.kilo ?? []),
	];
}
// Each upstream publishes a model list; fetch it ONCE (cached) and check
// membership. A 1-token chat probe per model was too slow (large models need
// 10s+ for the first token). Real usability is validated at chat time (300s).
function catalogIds(data: unknown): Set<string> | null {
	const root = asRecord(data);
	if (!root || !Array.isArray(root.data)) return null;
	const items = root.data;
	if (!items.every((m) => typeof strAt(asRecord(m), "id") === "string" && strAt(asRecord(m), "id") !== "")) return null;
	return new Set(items.map((m) => strAt(asRecord(m), "id")));
}

// ── Auto-discovery (issue #19) ──
// New zero-cost catalog entries register themselves: curated lists keep
// precedence, known-unusable ids stay out, and the derived set is recomputed
// on every refresh — a model that leaves the catalog or turns paid drops
// from the served list the same way it arrived. Discovery serves the plain
// chat path only, so Responses-API-routed candidates are skipped too.
const AUTO_DISCOVERY_SKIP = new Set<string>([
	"jev-1.13-free", // decision-type output, no tool support
	"scaledown/toolcall:free", // tool-call-only: rejects plain chat
	"scaledown/toolcall", // metered twin of the tool-only model above
	"particle-ai/particle-1:free", // catalog lists it, gateway 404s it (0.9.5)
	"google/gemma-4-31b-it:free", // provider answers 429 on every probe
	"test",
]);
const AUTO_DISCOVERY_CAP = 10;

function titleizeId(id: string): string {
	const base = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
	return base
		.replace(/:free$/, "")
		.replace(/-free$/, "")
		.split(/[-_]/)
		.filter(Boolean)
		.map((token) =>
			token.length <= 3 && token === token.toUpperCase()
				? token
				: token.charAt(0).toUpperCase() + token.slice(1).toLowerCase(),
		)
		.join(" ");
}

export function discoverModels(
	upstream: "opencode" | "kilo",
	raw: unknown,
): RegisteredModel[] {
	const root = asRecord(raw);
	if (!root || !Array.isArray(root.data)) return [];
	const curatedIds = new Set(
		(upstream === "opencode" ? KNOWN_MODELS : KILO_MODELS).map((m) => m.id),
	);
	if (upstream === "kilo") curatedIds.add("openrouter/free"); // pinned
	// A $0 listing without the :free suffix next to a curated :free id is
	// the same model twice (recursive/flint-v1.1 vs …:free): never serve
	// both. Compare on the suffix-stripped base id.
	const kiloCuratedBases =
		upstream === "kilo"
			? new Set([...KILO_MODELS].map((m) => m.id.replace(/:free$/, "")))
			: null;
	const out: RegisteredModel[] = [];
	for (const item of root.data) {
		if (out.length >= AUTO_DISCOVERY_CAP) break;
		const e = asRecord(item);
		const id = typeof e?.id === "string" ? e.id : "";
		if (!e || !id || curatedIds.has(id) || AUTO_DISCOVERY_SKIP.has(id)) continue;
		if (upstream === "kilo" && kiloCuratedBases?.has(id.replace(/:free$/, ""))) continue;
		if (upstream === "opencode") {
			const costText = asRecord(e.cost)?.text;
			// Zero in AND out = free for today's catalog shape.
			if (numAt(asRecord(asRecord(costText)?.input), "price") !== 0) continue;
			if (numAt(asRecord(asRecord(costText)?.output), "price") !== 0) continue;
			// Responses-routed models (muse-spark class) fail on the chat path.
			if (e.recommended_api === "responses") continue;
			const cap = asRecord(e.capabilities);
			// Without tool support the model is useless to pi (jev class).
			if (asRecord(cap?.tools)?.supported !== true) continue;
			const limit = asRecord(e.limit);
			const contextWindow = numAt(limit, "context") ?? 0;
			const maxTokens = numAt(limit, "output") ?? 0;
			const vision = strArrAt(asRecord(e.modalities), "input").some((m) => m.startsWith("image"));
			out.push({
				id,
				name: `${titleizeId(id)} (auto)`,
				reasoning: asRecord(cap?.reasoning)?.supported === true,
				contextWindow: contextWindow > 0 ? contextWindow : 128_000,
				maxTokens: maxTokens > 0 ? maxTokens : 8_192,
				...(vision ? { input: ["text", "image"] as ("text" | "image")[] } : {}),
				source: "opencode",
			});
			continue;
		}
		// KiloCode: free by explicit :free suffix or a "0" prompt price; the
		// dynamic kilo-auto routers ("-1") stay out on their own.
		const pricing = strAt(asRecord(e.pricing), "prompt");
		if (!id.endsWith(":free") && pricing !== "0") continue;
		const params = strArrAt(e, "supported_parameters");
		if (!params.includes("tools")) continue;
		const contextWindow = numAt(e, "context_length") ?? 0;
		const maxTokens = numAt(asRecord(e.top_provider), "max_completion_tokens") ?? 0;
		const vision = strArrAt(asRecord(e.architecture), "input_modalities").includes("image");
		const reasoning = params.includes("reasoning") || params.includes("include_reasoning");
		out.push({
			id,
			name: `${titleizeId(id)} (auto)`,
			reasoning,
			contextWindow: contextWindow > 0 ? contextWindow : 128_000,
			maxTokens: maxTokens > 0 ? maxTokens : 8_192,
			...(vision ? { input: ["text", "image"] as ("text" | "image")[] } : {}),
			// Curated reasoning entries all use the OpenRouter thinking format.
			...(reasoning ? { thinkingFormat: "openrouter" as const } : {}),
			source: "kilo",
		});
	}
	return out;
}

function parseCatalog(
	upstream: "opencode" | "kilo",
	raw: unknown,
): { ids: Set<string>; discovered: RegisteredModel[] } | null {
	const ids = catalogIds(raw);
	if (!ids) return null;
	return { ids, discovered: discoverModels(upstream, raw) };
}
async function opencodeCatalog(): Promise<{ ids: Set<string>; discovered: RegisteredModel[] } | null> {
	try {
		// /zen/v1/models still answers 200 (chat moved to /inference/v1, the
		// models fetcher did not).
		const r = await fetch(`${API}/models`, {
			headers: opencodeHeaders(),
			signal: AbortSignal.timeout(10_000),
		});
		return r.ok ? parseCatalog("opencode", await r.json()) : null;
	} catch {
		return null;
	}
}
async function kiloCatalog(): Promise<{ ids: Set<string>; discovered: RegisteredModel[] } | null> {
	try {
		const r = await fetch(KILO_CHAT_URL.replace("/chat/completions", "/models"), {
			signal: AbortSignal.timeout(10_000),
		});
		return r.ok ? parseCatalog("kilo", await r.json()) : null;
	} catch {
		return null;
	}
}

export function getAliveCatalog(): RegisteredModel[] {
	return aliveCatalog;
}
export function setAliveCatalog(models: RegisteredModel[]): void {
	aliveCatalog = models;
}
