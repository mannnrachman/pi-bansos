/**
 * Model catalog: curated free models, the live-registered subset served at
 * /v1/models, and the on-disk upstream catalog cache.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { API, KILO_CHAT_URL, agentStateDir, log } from "./core.ts";
import {
	discoverySettingsFromEnv,
	isModelDeath,
	loadRetiredModels,
	parseKiloDiscovered,
	parseZenDiscovered,
} from "./discovery.ts";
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
// Sweep 2026-12-10 (0.9.5): added flint-v1.1-free (262K/262K),
// muse-ember-1.1-free (1M/270K, vision) and subq-savant-1.4-free
// (4M/4M, vision); dropped beam-free and flint-40b-free (gone from the
// catalog). deepseek-v4.1-flash-free now advertises 200K/32K upstream.
// Skipped on purpose: jev-1.13-free (decision output, no tool support) and
// `test`. muse-spark routing stays in place if a Responses model returns.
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
	{
		id: "seaglass-alpha-free",
		name: "Seaglass Alpha Free",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 131_072,
	},
	{
		id: "subq-savant-1.4-free",
		name: "SubQ Savant 1.4 Free",
		reasoning: true,
		contextWindow: 4_194_304,
		maxTokens: 4_194_304,
		input: ["text", "image"],
	},
];

// KiloCode gateway free models (keyless — https://kilo.ai/docs/gateway).
// Sweep 2026-12-10 (0.9.5), live catalog `isFree=true` + keyless chat probes:
// added reflection/beam-contributor (1M/131K), recursive/flint-v1.1:free
// (262K/235K) and meta/muse-ember-1.1:free (1M/524K, vision); dropped
// reflection/beam-free, baidu/ernie-5.5-flash-preview:free and
// recursive/flint-v1.0:free (gone from the gateway). Glyph Cluster now
// advertises 256K output, Particle 943K, and kilo-auto/free 32K.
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
		id: "meta/muse-ember-1.1:free",
		name: "Muse Ember 1.1 Free",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 524_288,
		input: ["text", "image"],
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
// `discovered` holds the free rows the curated tables do not cover, with the
// specs their listing published (BANSOS_DISCOVER=1 only). Older caches have
// neither field, so both are optional and validated on read.
export type CatalogCache = {
	fetchedAt: number;
	opencode?: string[];
	kilo?: string[];
	discovered?: { opencode?: ModelDef[]; kilo?: ModelDef[] };
};
const isUsableDiscoveredModel = (value: unknown): value is ModelDef => {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	return (
		typeof row.id === "string" &&
		row.id.length > 0 &&
		typeof row.name === "string" &&
		typeof row.reasoning === "boolean" &&
		typeof row.contextWindow === "number" &&
		row.contextWindow > 0 &&
		typeof row.maxTokens === "number" &&
		row.maxTokens > 0
	);
};
const validDiscovered = (value: unknown): value is ModelDef[] =>
	Array.isArray(value) && value.every(isUsableDiscoveredModel);
export function loadCatalogCache(): CatalogCache {
	try {
		const data: unknown = JSON.parse(fs.readFileSync(MODELS_CACHE_FILE, "utf8"));
		if (!data || typeof data !== "object" || Array.isArray(data)) return { fetchedAt: 0 };
		const raw = data as Record<string, unknown>;
		const valid = (value: unknown): value is string[] =>
			Array.isArray(value) && value.every((id) => typeof id === "string");
		const discovered = raw.discovered;
		const opencodeRows =
			discovered && typeof discovered === "object" && "opencode" in discovered
				? discovered.opencode
				: undefined;
		const kiloRows =
			discovered && typeof discovered === "object" && "kilo" in discovered
				? discovered.kilo
				: undefined;
		return {
			fetchedAt: typeof raw.fetchedAt === "number" ? raw.fetchedAt : 0,
			...(valid(raw.opencode) ? { opencode: raw.opencode } : {}),
			...(valid(raw.kilo) ? { kilo: raw.kilo } : {}),
			...(validDiscovered(opencodeRows) || validDiscovered(kiloRows)
				? {
						discovered: {
							...(validDiscovered(opencodeRows) ? { opencode: opencodeRows } : {}),
							...(validDiscovered(kiloRows) ? { kilo: kiloRows } : {}),
						},
					}
				: {}),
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
export async function refreshCatalogCache(): Promise<CatalogCache> {
	// A failed source keeps its own last-known catalog, not an empty list.
	const discover = discoverySettingsFromEnv().enabled;
	const [opencode, kilo] = await Promise.all([
		opencodeCatalog(discover),
		kiloCatalog(discover),
	]);
	const prior = loadCatalogCache();
	const next: CatalogCache = {
		fetchedAt: opencode || kilo ? Date.now() : prior.fetchedAt,
		...(opencode ? { opencode: [...opencode.ids] } : prior.opencode ? { opencode: prior.opencode } : {}),
		...(kilo ? { kilo: [...kilo.ids] } : prior.kilo ? { kilo: prior.kilo } : {}),
		// A source that failed this sweep keeps its own last-known rows; a
		// successful one replaces them (including with "nothing new").
		...(discover
			? {
					discovered: {
						...(opencode ? { opencode: opencode.models } : prior.discovered?.opencode ? { opencode: prior.discovered.opencode } : {}),
						...(kilo ? { kilo: kilo.models } : prior.discovered?.kilo ? { kilo: prior.discovered.kilo } : {}),
					},
				}
			: {}),
	};
	if (opencode || kilo) saveCatalogCache(next);
	return next;
}
export function modelsFromCache(cache: CatalogCache): RegisteredModel[] {
	const opencode = new Set(cache.opencode ?? []);
	const kilo = new Set(cache.kilo ?? []);
	// Catalog absence is not proof of death: some free models stay callable
	// after leaving /models (openrouter/free, verified 200). Keep catalog-listed
	// models plus pinned extras; chat time (300s) surfaces real failures.
	const pinnedKilo = new Set<string>(["openrouter/free"]);
	const curated: RegisteredModel[] = [
		...KNOWN_MODELS.filter((model) => opencode.has(model.id)).map((model) => ({ ...model, source: "opencode" as const })),
		...KILO_MODELS.filter((model) => kilo.has(model.id) || pinnedKilo.has(model.id)).map((model) => ({ ...model, source: "kilo" as const })),
	];
	if (!discoverySettingsFromEnv().enabled) return curated;
	// Discovery only contributes ids the tables do not carry: a curated entry's
	// hand-checked specs always win. The retired ledger drops rows that already
	// answered a death verdict, so a dead id cannot come back on the next sweep.
	const retired = loadRetiredModels();
	const known = new Set(curated.map((model) => model.id));
	const discovered: RegisteredModel[] = [];
	for (const [source, rows] of [
		["opencode", cache.discovered?.opencode],
		["kilo", cache.discovered?.kilo],
	] as const) {
		for (const model of rows ?? []) {
			if (retired.has(model.id) || known.has(model.id)) continue;
			known.add(model.id);
			discovered.push({ ...model, source });
		}
	}
	return [...curated, ...discovered];
}
// Each upstream publishes a model list; fetch it ONCE (cached) and check
// membership. A 1-token chat probe per model was too slow (large models need
// 10s+ for the first token). Real usability is validated at chat time (300s).
// With discovery on, the same single fetch also yields the specs for rows the
// curated tables do not cover, so the picker sees them without a release.
type CatalogSweep = { ids: Set<string>; models: ModelDef[] };
function catalogIds(data: unknown): Set<string> | null {
	if (!data || typeof data !== "object" || !Array.isArray((data as { data?: unknown }).data)) return null;
	const items = (data as { data: unknown[] }).data;
	if (!items.every((m) => m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string")) return null;
	return new Set(items.map((m) => (m as { id: string }).id));
}
async function opencodeCatalog(discover: boolean): Promise<CatalogSweep | null> {
	try {
		// /zen/v1/models still answers 200 (chat moved to /inference/v1, the
		// models fetcher did not).
		const r = await fetch(`${API}/models`, {
			headers: opencodeHeaders(),
			signal: AbortSignal.timeout(10_000),
		});
		if (!r.ok) return null;
		const body: unknown = await r.json();
		const ids = catalogIds(body);
		if (!ids) return null;
		return {
			ids,
			models: discover ? parseZenDiscovered(body, loadRetiredModels()) : [],
		};
	} catch {
		return null;
	}
}
async function kiloCatalog(discover: boolean): Promise<CatalogSweep | null> {
	try {
		const r = await fetch(KILO_CHAT_URL.replace("/chat/completions", "/models"), {
			signal: AbortSignal.timeout(10_000),
		});
		if (!r.ok) return null;
		const body: unknown = await r.json();
		const ids = catalogIds(body);
		if (!ids) return null;
		return {
			ids,
			models: discover ? parseKiloDiscovered(body, loadRetiredModels()) : [],
		};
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
/** Add models the current registration is missing, keeping the existing
 *  order and every model already registered. A background catalog refresh
 *  uses this: the provider list is fixed for a session, but the caller's
 *  model was already resolved by id, so a newly discovered model can serve
 *  the next turn (and show in /v1/models) without a restart. */
export function mergeAliveCatalog(models: RegisteredModel[]): RegisteredModel[] {
	const known = new Set(aliveCatalog.map((model) => model.id));
	const added = models.filter((model) => !known.has(model.id));
	if (added.length === 0) return aliveCatalog;
	aliveCatalog = [...aliveCatalog, ...added];
	log("info", "discovered models registered", {
		added: added.map((model) => model.id),
	});
	return aliveCatalog;
}
