import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// The retirement ledger resolves at call time, so pointing it at a temp file
// keeps the suite off the real agent dir (Bun caches os.homedir(), so a HOME
// swap here does not reach the path anyway). Dynamic imports stay dynamic
// because env has to be set before the module graph loads its state.
const home = mkdtempSync(path.join(tmpdir(), "pi-bansos-discover-"));
process.env.BANSOS_RETIRED_FILE = path.join(home, "bansos-retired.json");
delete process.env.BANSOS_DISCOVER;

const {
	isModelDeath,
	loadRetiredModels,
	noteDiscoveredDeath,
	parseKiloDiscovered,
	parseZenDiscovered,
} = await import("../extensions/discovery.ts");
const { KILO_MODELS, KNOWN_MODELS, modelsFromCache } = await import(
	"../extensions/models.ts"
);

after(() => {
	delete process.env.BANSOS_DISCOVER;
});

// Trimmed copies of real rows (live /zen/v1/models and /api/gateway/models,
// 2026-12-19): only the fields the parser reads are kept.
const zenBody = {
	object: "list",
	data: [
		{
			id: "brand-new-free",
			name: "Brand New Free",
			type: "chat",
			modalities: { input: ["text", "image/png"], output: ["text"] },
			capabilities: { tools: { supported: true }, reasoning: { supported: true } },
			limit: { context: 262_144, output: 131_072 },
			cost: { text: { input: { price: 0 }, output: { price: 0 } } },
		},
		{
			// Already curated: discovery must not shadow the hand-checked specs.
			id: "big-pickle",
			name: "Big Pickle (listing)",
			type: "chat",
			modalities: { input: ["text"], output: ["text"] },
			capabilities: { tools: { supported: true }, reasoning: { supported: true } },
			limit: { context: 1, output: 1 },
			cost: { text: { input: { price: 0 }, output: { price: 0 } } },
		},
		{
			// Paid: an unreadable/priced row must never reach a free picker.
			id: "opus-5",
			name: "Opus 5",
			type: "chat",
			modalities: { input: ["text"], output: ["text"] },
			capabilities: { tools: { supported: true } },
			limit: { context: 200_000, output: 32_000 },
			cost: { text: { input: { price: 15 }, output: { price: 75 } } },
		},
		{
			// Decision models are not chat models (the curated sweep skips them).
			id: "jev-1.13-free",
			name: "Jev",
			type: "decision",
			modalities: { input: ["text"], output: ["text"] },
			capabilities: { tools: { supported: false } },
			limit: { context: 64_000, output: null },
			cost: { text: { input: { price: 0 }, output: { price: 0 } } },
		},
		{
			// No tool support → cannot run a coding turn.
			id: "no-tools-free",
			name: "No Tools",
			type: "chat",
			modalities: { input: ["text"], output: ["text"] },
			capabilities: { tools: { supported: false } },
			limit: { context: 32_000, output: 8_000 },
			cost: { text: { input: { price: 0 }, output: { price: 0 } } },
		},
	],
};

const kiloBody = {
	data: [
		{
			id: "upstage/solar-mini-4-5-free",
			name: "Upstage: Solar Mini 4.5 (free)",
			isFree: true,
			pricing: { prompt: "0", completion: "0" },
			context_length: 524_288,
			top_provider: { context_length: 524_288, max_completion_tokens: 131_072 },
			architecture: { input_modalities: ["text"], output_modalities: ["text"] },
			supported_parameters: ["max_tokens", "tools", "reasoning"],
		},
		{
			// Not free even though the pricing strings read "0".
			id: "google/lyria-4",
			name: "Google: Lyria 4",
			isFree: false,
			pricing: { prompt: "0", completion: "0" },
			context_length: 4_096,
			top_provider: { context_length: 4_096 },
			architecture: { input_modalities: ["text"], output_modalities: ["text"] },
			supported_parameters: ["tools"],
		},
		{
			// Tool-call-only lane: rejects a turn without tools.
			id: "scaledown/toolcall:free",
			name: "Scaledown Toolcall",
			isFree: true,
			pricing: { prompt: "0" },
			context_length: 100_000,
			top_provider: { max_completion_tokens: 90_000 },
			architecture: { input_modalities: ["text"], output_modalities: ["text"] },
			supported_parameters: ["tool_choice", "tools"],
		},
		{
			// Vision row with no published output cap → default cap, not 0.
			id: "nvidia/nemotron-3.5-super-vl:free",
			name: "NVIDIA: Nemotron 3.5 Super VL (free)",
			isFree: true,
			pricing: { prompt: "0", completion: "0" },
			context_length: 1_000_000,
			top_provider: { context_length: 1_000_000 },
			architecture: {
				input_modalities: ["text", "image", "video"],
				output_modalities: ["text"],
			},
			// Live list, trimmed of the keys the parser never reads.
			supported_parameters: [
				"include_reasoning",
				"max_tokens",
				"reasoning",
				"response_format",
				"seed",
				"structured_outputs",
				"temperature",
				"tool_choice",
				"tools",
				"top_p",
			],
		},
	],
};

test("zen discovery keeps free chat rows and drops priced, decision and tool-less ones", () => {
	const models = parseZenDiscovered(zenBody);
	assert.deepEqual(
		models.map((model) => model.id),
		["brand-new-free", "big-pickle"],
		"only the two free chat rows survive (curated ids are filtered later)",
	);
	const row = models.find((model) => model.id === "brand-new-free");
	assert.equal(row?.contextWindow, 262_144);
	assert.equal(row?.maxTokens, 131_072);
	assert.equal(row?.reasoning, true);
	assert.deepEqual(row?.input, ["text", "image"]);
});

test("kilo discovery trusts isFree, requires tools, and falls back to a sane output cap", () => {
	const models = parseKiloDiscovered(kiloBody);
	assert.deepEqual(
		models.map((model) => model.id),
		["upstage/solar-mini-4-5-free", "nvidia/nemotron-3.5-super-vl:free"],
	);
	const upstage = models[0];
	assert.equal(upstage.name, "Solar Mini 4.5", "creator prefix and (free) suffix stripped");
	assert.equal(upstage.contextWindow, 524_288);
	assert.equal(upstage.maxTokens, 131_072);
	assert.equal(upstage.reasoning, true);
	assert.equal(upstage.thinkingFormat, "openrouter");
	const vision = models[1];
	assert.deepEqual(vision.input, ["text", "image"]);
	assert.equal(vision.maxTokens, 32_768, "default cap when the row publishes none");
});

test("death verdicts separate a gone model from a rate-limited one", () => {
	assert.equal(isModelDeath(410, "Model ll-alpha-free has been deprecated"), true);
	assert.equal(isModelDeath(401, '{"error":{"type":"INVALID_TOKEN"}}'), true);
	assert.equal(isModelDeath(404, '{"error":"model not found"}'), true);
	assert.equal(isModelDeath(400, '{"error":"Model is unavailable"}'), true);
	assert.equal(isModelDeath(429, '{"error":"FreeUsageLimitError"}'), false);
	assert.equal(isModelDeath(403, "abusive traffic from this IP address"), false);
	assert.equal(isModelDeath(500, "boom"), false);
});

test("discovery stays off until BANSOS_DISCOVER=1", () => {
	const cache = {
		fetchedAt: 1,
		opencode: ["big-pickle"],
		kilo: [],
		discovered: {
			opencode: parseZenDiscovered(zenBody),
			kilo: parseKiloDiscovered(kiloBody),
		},
	};
	// Off: curated rows only ("openrouter/free" is pinned so it always
	// survives), discovered specs never reach the picker.
	assert.deepEqual(
		modelsFromCache(cache).map((model) => `${model.source}:${model.id}`),
		["opencode:big-pickle", "kilo:openrouter/free"],
	);
	process.env.BANSOS_DISCOVER = "1";
	const on = modelsFromCache(cache);
	const ids = on.map((model) => model.id);
	assert.ok(ids.includes("brand-new-free"), "discovered Zen row appears");
	assert.ok(ids.includes("upstage/solar-mini-4-5-free"), "discovered Kilo row appears");
	assert.equal(
		on.find((model) => model.id === "upstage/solar-mini-4-5-free")?.source,
		"kilo",
	);
	// The curated big-pickle keeps its hand-checked spec, not the listing's 1.
	const pickle = on.find((model) => model.id === "big-pickle");
	assert.equal(pickle?.contextWindow, 200_000);
	assert.equal(pickle?.name, "Big Pickle");
	assert.equal(
		on.filter((model) => model.id === "big-pickle").length,
		1,
		"no duplicate when a listing row is already curated",
	);
	delete process.env.BANSOS_DISCOVER;
});

test("a death verdict retires the id for the next sweep", () => {
	process.env.BANSOS_DISCOVER = "1";
	const cache = {
		fetchedAt: 1,
		discovered: { opencode: parseZenDiscovered(zenBody) },
	};
	assert.ok(
		modelsFromCache(cache).some((model) => model.id === "brand-new-free"),
	);
	assert.equal(noteDiscoveredDeath("brand-new-free", 429, "FreeUsageLimitError"), false);
	assert.equal(noteDiscoveredDeath("big-pickle", 410, "deprecated"), true, "curated ids are still recorded");
	assert.ok(loadRetiredModels().has("big-pickle"));
	assert.equal(noteDiscoveredDeath("brand-new-free", 410, "Model has been deprecated"), true);
	assert.ok(loadRetiredModels().has("brand-new-free"));
	assert.equal(
		modelsFromCache(cache).some((model) => model.id === "brand-new-free"),
		false,
		"retired ids are filtered out of the catalog",
	);
	// The ledger is a small JSON file, not memory only.
	const ledger = JSON.parse(readFileSync(process.env.BANSOS_RETIRED_FILE ?? "", "utf8"));
	assert.ok(ledger.ids.includes("brand-new-free"));
	// Off again: no ledger writes and no filtering side effects.
	delete process.env.BANSOS_DISCOVER;
	assert.equal(noteDiscoveredDeath("another-free", 410, "deprecated"), false);
});

test("every curated id exists in exactly one table", () => {
	const kiloIds = new Set(KILO_MODELS.map((model) => model.id));
	for (const model of KNOWN_MODELS) {
		assert.equal(kiloIds.has(model.id), false, `duplicate curated id: ${model.id}`);
	}
});
