/**
 * Opt-in auto discovery (`BANSOS_DISCOVER=1`): model rows the curated tables
 * do not cover.
 *
 * The curated lists in models.ts are maintained by hand because each entry
 * carries specs the picker needs (context window, output cap, modalities).
 * Both upstreams already publish those specs on their model listings, so a
 * free row that is not curated yet can be registered from the listing itself
 * instead of waiting for a release. The curated entry always wins: discovery
 * only contributes ids the tables do not know, so a hand-checked spec is
 * never degraded by a catalog guess.
 *
 * Everything here is pure (row parsing, free/death verdicts) except the
 * retirement ledger, which is the one thing that must survive restarts: a
 * model that answered 410/404 once would otherwise be rediscovered forever
 * and fail a turn every time it is picked.
 */
import fs from "node:fs";
import path from "node:path";
import { agentStateDir, log } from "./core.ts";
// Type-only: a runtime import would close the models.ts → discovery.ts →
// models.ts cycle while KNOWN_MODELS is still being evaluated.
import type { ModelDef } from "./models.ts";

// ── Settings ───────────────────────────────────────────────────────

export type DiscoverySettings = { enabled: boolean };

/** `BANSOS_DISCOVER=1` opts in; anything else (including unset) keeps the
 *  curated-only behavior of 0.9.x. A function rather than a top-level const
 *  so tests can flip the flag without re-importing the module graph. */
export function discoverySettingsFromEnv(
	env: Record<string, string | undefined> = process.env,
): DiscoverySettings {
	return { enabled: env.BANSOS_DISCOVER === "1" };
}


// ── Payload helpers (upstream rows are untyped JSON) ────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function asArray(value: unknown): unknown[] | null {
	return Array.isArray(value) ? value : null;
}

function asNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function hasString(list: unknown[] | null, needle: string): boolean {
	return (list ?? []).some((item) => item === needle);
}

/** Any image-ish modality implies the host can pass pictures through. */
const takesImages = (inputs: unknown[] | null): boolean =>
	(inputs ?? []).some(
		(item) => typeof item === "string" && item.startsWith("image"),
	);

// ── OpenCode Zen rows ──────────────────────────────────────────────
// Live shape (`/zen/v1/models`): cost.text.{input,output}.price 0 marks the
// free tier, and limit.{context,output} carries the specs the picker needs.
// `type: "decision"` rows (jev-1.13-free) are not chat models, so they are
// skipped the same way the curated sweep skips them.

export function parseZenDiscovered(
	body: unknown,
	retired: ReadonlySet<string> = new Set(),
): ModelDef[] {
	const rows = asArray(asRecord(body)?.data);
	if (!rows) return [];
	const out: ModelDef[] = [];
	for (const raw of rows) {
		const row = asRecord(raw);
		const id = asString(row?.id);
		if (!row || !id || retired.has(id)) continue;
		if (row.type !== "chat") continue;

		const costText = asRecord(asRecord(row.cost)?.text);
		const inputPrice = asNumber(asRecord(costText?.input)?.price);
		const outputPrice = asNumber(asRecord(costText?.output)?.price);
		// A row whose pricing cannot be read is not proven free. Guessing here
		// would put a paid model in a free provider's picker.
		if (inputPrice !== 0 || outputPrice !== 0) continue;

		const modalities = asRecord(row.modalities);
		const outputs = asArray(modalities?.output);
		if (outputs && !hasString(outputs, "text")) continue;

		const capabilities = asRecord(row.capabilities);
		const tools = asRecord(capabilities?.tools);
		if (tools?.supported === false) continue;

		const limit = asRecord(row.limit);
		const contextWindow = asNumber(limit?.context);
		if (contextWindow === null || contextWindow <= 0) continue;
		const output = asNumber(limit?.output);

		out.push({
			id,
			name: asString(row.name) ?? id,
			reasoning: asRecord(capabilities?.reasoning)?.supported === true,
			contextWindow,
			maxTokens: output && output > 0 ? Math.min(output, contextWindow) : contextWindow,
			...(takesImages(asArray(modalities?.input)) ? { input: ["text" as const, "image" as const] } : {}),
		});
	}
	return dedupe(out);
}

// ── KiloCode gateway rows ─────────────────────────────────────────
// Live shape (`/api/gateway/models`): `isFree` is authoritative, `pricing`
// is a second gate (some rows carry price "0" while isFree is false),
// `top_provider.max_completion_tokens` is the served output cap, and
// `supported_parameters` tells whether the lane takes tools/reasoning.

const KILO_DEFAULT_MAX_TOKENS = 32_768;

function cleanKiloName(rawName: string | null, id: string): string {
	if (!rawName) return id;
	const stripped = rawName
		.replace(/\s*\(free\)\s*$/i, "")
		.replace(/^[^:]{1,40}:\s+/, "")
		.trim();
	return stripped.length > 0 ? stripped : id;
}

export function parseKiloDiscovered(
	body: unknown,
	retired: ReadonlySet<string> = new Set(),
): ModelDef[] {
	const rows = asArray(asRecord(body)?.data);
	if (!rows) return [];
	const out: ModelDef[] = [];
	for (const raw of rows) {
		const row = asRecord(raw);
		const id = asString(row?.id);
		if (!row || !id || retired.has(id)) continue;
		if (row.isFree !== true) continue;

		const pricing = asRecord(row.pricing);
		const promptPrice = pricing?.prompt;
		// `isFree: true` is the gateway's own verdict; a non-zero prompt price
		// next to it means the listing is mid-update and the row is not safe to
		// advertise until the next refresh.
		if (promptPrice !== undefined && promptPrice !== "0" && promptPrice !== 0) continue;

		const architecture = asRecord(row.architecture);
		const outputs = asArray(architecture?.output_modalities);
		if (outputs && !hasString(outputs, "text")) continue;

		const params = asArray(row.supported_parameters);
		if (params && !hasString(params, "tools")) continue;
		// Tool-call-only lanes (scaledown/toolcall*) publish nothing but tool
		// keys: they reject a completion request that carries no tools, so the
		// host could never run an ordinary turn on them.
		if (
			params &&
			!hasString(params, "max_tokens") &&
			!hasString(params, "max_completion_tokens") &&
			!hasString(params, "temperature")
		) {
			continue;
		}

		const provider = asRecord(row.top_provider);
		const contextWindow =
			asNumber(row.context_length) ?? asNumber(provider?.context_length);
		if (contextWindow === null || contextWindow <= 0) continue;
		const cap =
			asNumber(provider?.max_completion_tokens) ??
			asNumber(row.max_completion_tokens);
		const maxTokens =
			cap && cap > 0
				? Math.min(cap, contextWindow)
				: Math.min(KILO_DEFAULT_MAX_TOKENS, contextWindow);

		out.push({
			id,
			name: cleanKiloName(asString(row.name), id),
			reasoning: hasString(params, "reasoning"),
			contextWindow,
			maxTokens,
			thinkingFormat: "openrouter",
			...(takesImages(asArray(architecture?.input_modalities))
				? { input: ["text" as const, "image" as const] }
				: {}),
		});
	}
	return dedupe(out);
}

function dedupe(models: ModelDef[]): ModelDef[] {
	const seen = new Set<string>();
	const out: ModelDef[] = [];
	for (const model of models) {
		if (seen.has(model.id)) continue;
		seen.add(model.id);
		out.push(model);
	}
	return out;
}

// ── Death verdicts ────────────────────────────────────────────────

/**
 * True when the upstream says the model itself is gone, as opposed to a rate
 * limit on this egress. Mirrors the verdicts the 0.9.5 sweep used to retire
 * curated rows: 410 deprecated, model-level 404, 400 "Model is unavailable",
 * and 401 (Kilo answers INVALID_TOKEN for a listing that still names the id).
 * A 429/403 is never a death: the model is alive and the network is not.
 */
export function isModelDeath(status: number, body: string): boolean {
	if (status === 410 || status === 401) return true;
	const text = body ?? "";
	if (status === 404) return /\bmodel\b/i.test(text) || text.length === 0;
	if (status === 400) return /model is unavailable|model is not available|model_not_found/i.test(text);
	return false;
}

// ── Retirement ledger ─────────────────────────────────────────────
// One small file, written only on a death verdict. The cache path resolves at
// module load exactly like models.ts so a test that swaps HOME before the
// import boundary gets an isolated ledger.

const RETIRED_FILE = path.join(agentStateDir(), "bansos-retired.json");
/** A ledger longer than this is stale sweep output, not live knowledge. */
const RETIRED_MAX = 200;

// `BANSOS_RETIRED_FILE` relocates the ledger (tests, and a user who keeps the
// agent dir read-only); read at call time so it can be set after import.
export function loadRetiredModels(): Set<string> {
	try {
		const file = process.env.BANSOS_RETIRED_FILE?.trim() || RETIRED_FILE;
		const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		const ids = asArray(asRecord(data)?.ids);
		if (!ids) return new Set();
		return new Set(ids.filter((id): id is string => typeof id === "string"));
	} catch {
		return new Set();
	}
}

/** Append one id to the ledger. A curated id in the ledger is harmless — the
 *  merge only filters discovered rows — so the error path does not need to
 *  know the curated tables. Safe to call from a request path: a failed write
 *  logs and returns, it never fails the turn. */
export function noteDiscoveredDeath(
	id: string,
	status: number,
	body: string,
): boolean {
	if (!id || !discoverySettingsFromEnv().enabled) return false;
	if (!isModelDeath(status, body)) return false;
	try {
		const ids = [...loadRetiredModels()];
		if (ids.includes(id)) return true;
		const ledger = process.env.BANSOS_RETIRED_FILE?.trim() || RETIRED_FILE;
		const next = [...ids, id].slice(-RETIRED_MAX);
		fs.mkdirSync(path.dirname(ledger), { recursive: true });
		const tmp = `${ledger}.${process.pid}.tmp`;
		try {
			fs.writeFileSync(tmp, JSON.stringify({ ids: next }), { mode: 0o600 });
			fs.renameSync(tmp, ledger);
		} finally {
			if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
		}
		log("info", "discovered model retired", { model: id, status });
		return true;
	} catch (error) {
		log("warn", "retired-model ledger write failed", { error: String(error) });
		return false;
	}
}
