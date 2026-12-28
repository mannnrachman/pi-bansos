import assert from "node:assert/strict";
import { test } from "node:test";
import {
  discoverModels,
  KILO_MODEL_IDS,
  KILO_MODELS,
  KNOWN_MODELS,
  mergeCatalogCache,
  modelsFromCache,
} from "../extensions/models.ts";

// 2026-12-10 sweep: the live free catalogs (keyless chat-verified where the
// gateway allows probing; OpenCode ids cross-checked against zen /zen/v1/models
// cost=0 entries).
// 2026-12-28 sweep: seaglass-alpha-free and subq-savant-1.4-free (zen 410
// ModelDeprecated, gone from the live catalog) and meta/muse-ember-1.1:free
// (gateway 404) are gone; zero-cost arrivals now come via auto-discovery.
const opencode = ["big-pickle", "deepseek-v4.1-flash-free", "flint-v1.1-free", "hy4-flash-free", "iceman-free", "mimo-v2.6-flash-free", "muse-ember-1.1-free", "nemotron-3.5-lightning-free", "nemotron-3.5-super-vl-free"];
const kilo = ["kilo-auto/free", "liquid/lfm-3-1.7b:free", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", "nvidia/nemotron-3-ultra-550b-a55b:free", "nvidia/nemotron-3.5-lightning:free", "nvidia/nemotron-3.5-super-vl:free", "openrouter/free", "recursive/flint-v1.1:free", "reflection/beam-contributor", "stealth/glyph-cluster"];
test("live catalog ids all register and route to the right upstream", () => {
  const models = modelsFromCache({ fetchedAt: 1, opencode, kilo });
  for (const id of opencode) {
    assert.ok(KNOWN_MODELS.some((model: { id: string }) => model.id === id), `missing OC def: ${id}`);
    assert.equal(models.find((model: { id: string }) => model.id === id)?.source, "opencode");
    assert.equal(KILO_MODEL_IDS.has(id), false);
  }
  for (const id of kilo) {
    assert.ok(KILO_MODELS.some((model: { id: string }) => model.id === id), `missing Kilo def: ${id}`);
    assert.equal(models.find((model: { id: string }) => model.id === id)?.source, "kilo");
    assert.equal(KILO_MODEL_IDS.has(id), true);
  }
  assert.equal(new Set([...KNOWN_MODELS, ...KILO_MODELS].map((model: { id: string }) => model.id)).size, 19);
  const swapped = modelsFromCache({ fetchedAt: 1, opencode: kilo, kilo: opencode });
  assert.equal(swapped.length, 1); // Only the existing pinned openrouter/free survives.
});

test("dead models from every sweep are dropped from the curated lists", () => {
  const gone = [
    "beam-free", "flint-40b-free", "seaglass-alpha-free", "subq-savant-1.4-free", // 2026-12-28: 410 ModelDeprecated, gone from zen
    "meta/muse-ember-1.1:free", // 2026-12-28: 404, gone from the kilo gateway
    "reflection/beam-free", "baidu/ernie-5.5-flash-preview:free", "recursive/flint-v1.0:free", // 2026-12-10: gone from kilo gateway
    "longcat-2.5-free", "tidepool-alpha-free", // 2026-11-30: gone from zen /zen/v1/models
    "inclusionai/ling-3.2-flash:free", "particle-ai/particle-1:free", // 2026-12-10: gone from kilo gateway (404 keyless)
    "crouton-alpha-free", "glm-5.3-flash-free", "inkling-2-small-free", // 2026-11-21: gone from zen /zen/v1/models
    "dots-studio/dots-3-note-preview:free", "cohere/north-mini-code:free", // 2026-11-21: gone from kilo gateway
    "muse-spark-1.3-contributor-free", "muse-spark-1.2-contributor-free", // 410 deprecated
    "space-bunny-free", "ll-alpha-free", // 410 deprecated
    "step-5-preview-free", "ling-3.0-flash-fin-free", "ling-3.1-flash-free", // 400 unavailable
    "minimax-m3.1-flash-free", "nemotron-3-ultra-free", "longcat-2.5-preview-free", "cat-jam-free", // gone from catalog
    "pulse-alpha-free", // 2026-11-07: gone from catalog, 400 Model is unavailable
    "stealth/cat-jam", // 401 sign-in required
    "liquid/lfm-2.5-2.6b:free", // still absent (only lfm-3-1.7b returned, 2026-11-21)
    "minimax/minimax-m3.1-flash:free", // 404 model gone
    "thinkingmachines/inkling-small:free", // 404 unavailable
    "xingchen-agi/xing4.0-29b-a4b:free", // 2026-11-06: gone from catalog
    "nvidia/nemotron-3-super-120b-a12b:free", // 2026-11-06: gone from catalog
    "nvidia/nemotron-3.5-content-safety:free", // 2026-11-06: gone from catalog
    "poolside/laguna-s-2.1:free", // 2026-11-06: gone from catalog
  ];
  for (const id of gone) {
    assert.equal(KNOWN_MODELS.some((m: { id: string }) => m.id === id), false, `OC should have dropped ${id}`);
    assert.equal(KILO_MODELS.some((m: { id: string }) => m.id === id), false, `Kilo should have dropped ${id}`);
  }
});

test("paid and unadmitted catalog entries stay excluded", () => {
  for (const id of [
    "stealth/claude-opus-4.8", "stealth/claude-sonnet-4.6", "stealth/qwen3.6-plus",
    "muse-wonder-1.0", "jev-1.13-free", "test",
    "google/gemma-4-31b-it:free", // cataloged free, provider 429 on every 2026-12-10 probe
    "scaledown/toolcall:free", // tool-call-only: rejects a request without tools
  ]) {
    assert.equal(KILO_MODELS.some((m: { id: string }) => m.id === id), false);
  }
  // OpenCode-only ids must not exist in the Kilo list (routing is per id).
  for (const id of ["seaglass-alpha-free", "big-pickle"]) {
    assert.equal(KILO_MODEL_IDS.has(id), false);
  }
});

test("catalog merge keeps per-source timestamps and retains failed sources", () => {
  const prior = { fetchedAt: 100, opencode: ["a"], kilo: ["b"] };
  const merged = mergeCatalogCache(prior, new Set(["c"]), null, 200);
  assert.equal(merged.fetchedAt, 200);
  assert.equal(merged.opencodeAt, 200);
  assert.equal(merged.kiloAt, 100); // seeded from legacy fetchedAt
  assert.deepEqual(merged.opencode, ["c"]);
  assert.deepEqual(merged.kilo, ["b"]); // failed source retained

  const failed = mergeCatalogCache(prior, null, null, 300);
  assert.equal(failed.fetchedAt, 100);
  assert.deepEqual(failed.opencode, ["a"]);
  assert.deepEqual(failed.kilo, ["b"]);

  const fresh = mergeCatalogCache({ fetchedAt: 0 }, new Set(["x"]), null, 50);
  assert.equal(fresh.opencodeAt, 50);
  assert.equal(fresh.kiloAt, undefined);
  assert.equal(fresh.kilo, undefined);
  const neverFetched = mergeCatalogCache({ fetchedAt: 100, opencode: ["a"] }, new Set(["c"]), null, 200);
  assert.equal(neverFetched.opencodeAt, 200);
  assert.equal(neverFetched.kiloAt, undefined); // never succeeded: no seeded timestamp
});

const zenEntry = (over: Record<string, unknown>) => ({
  id: "zeta-2-free",
  cost: { text: { input: { price: 0 }, output: { price: 0 } } },
  recommended_api: "completions",
  capabilities: { tools: { supported: true }, reasoning: { supported: true } },
  limit: { context: 524288, output: 65536 },
  modalities: { input: ["text", "image/png"] },
  ...over,
});

test("auto-discovery registers new zero-cost zen entries with metadata", () => {
  const raw = { data: [
    zenEntry({}),
    zenEntry({ id: "paid-one", cost: { text: { input: { price: 0.1 }, output: { price: 0.2 } } } }),
    zenEntry({ id: "resp-only", recommended_api: "responses" }),
    zenEntry({ id: "no-tools", capabilities: { tools: { supported: false }, reasoning: { supported: true } } }),
    zenEntry({ id: "jev-1.13-free" }), // skip-list
    zenEntry({ id: "big-pickle" }), // curated
  ] };
  const found = discoverModels("opencode", raw);
  assert.deepEqual(found.map((m) => m.id), ["zeta-2-free"]);
  const m = found[0];
  assert.equal(m.name, "Zeta 2 (auto)");
  assert.equal(m.reasoning, true);
  assert.equal(m.contextWindow, 524288);
  assert.equal(m.maxTokens, 65536);
  assert.deepEqual(m.input, ["text", "image"]);
  assert.equal(m.source, "opencode");
});

test("auto-discovery registers kilo :free and $0 entries, skips paid routers", () => {
  const raw = { data: [
    { id: "acme/nova-2:free", context_length: 400000, top_provider: { max_completion_tokens: 32768 }, pricing: { prompt: "0" }, supported_parameters: ["tools", "reasoning", "include_reasoning"], architecture: { input_modalities: ["text", "image"] } },
    { id: "acme/zero-metered", context_length: 400000, top_provider: { max_completion_tokens: 32768 }, pricing: { prompt: "0" }, supported_parameters: ["tools"], architecture: { input_modalities: ["text"] } },
    { id: "kilo-auto/efficient", context_length: 1000000, top_provider: { max_completion_tokens: 65536 }, pricing: { prompt: "-1" }, supported_parameters: ["tools", "reasoning"], architecture: { input_modalities: ["text"] } },
    { id: "plain/chatless", context_length: 128000, pricing: { prompt: "0" }, supported_parameters: ["temperature"], architecture: { input_modalities: ["text"] } },
    { id: "scaledown/toolcall:free", context_length: 128000, pricing: { prompt: "0" }, supported_parameters: ["tools"], architecture: { input_modalities: ["text"] } }, // skip-list
  ] };
  const found = discoverModels("kilo", raw);
  assert.deepEqual(found.map((m) => m.id), ["acme/nova-2:free", "acme/zero-metered"]);
  const nova = found[0];
  assert.equal(nova.name, "Nova 2 (auto)");
  assert.equal(nova.reasoning, true);
  assert.equal(nova.thinkingFormat, "openrouter");
  assert.deepEqual(nova.input, ["text", "image"]);
  const zero = found[1];
  assert.equal(zero.reasoning, false);
  assert.equal(zero.thinkingFormat, undefined);
});

test("auto-discovery caps at 10 per source and drops malformed entries", () => {
  const raw = { data: [
    ...Array.from({ length: 15 }, (_, i) => zenEntry({ id: `bulk-${i}-free` })),
    "garbage",
    null,
    { noId: true },
  ] };
  const found = discoverModels("opencode", raw);
  assert.equal(found.length, 10);
});

test("discovered models merge into the served catalog and survive a failed source", () => {
  const disc = [{ id: "zeta-2-free", name: "Zeta 2 (auto)", reasoning: true, contextWindow: 524288, maxTokens: 65536, source: "opencode" as const }];
  const cache = mergeCatalogCache({ fetchedAt: 0 }, new Set(["big-pickle"]), new Set(["kilo-auto/free"]), 100, disc, null);
  const served = modelsFromCache(cache);
  assert.ok(served.some((m) => m.id === "big-pickle"));
  assert.ok(served.some((m) => m.id === "zeta-2-free" && m.source === "opencode"));
  // kilo fetch fails: prior discovered kilo retained, opencode replaced.
  const again = mergeCatalogCache(cache, null, new Set(["kilo-auto/free"]), 200, null, [{ id: "acme/nova-2:free", name: "Nova 2 (auto)", reasoning: false, contextWindow: 400000, maxTokens: 32768, source: "kilo" as const }]);
  assert.ok(modelsFromCache(again).some((m) => m.id === "zeta-2-free"));
  assert.ok(modelsFromCache(again).some((m) => m.id === "acme/nova-2:free"));
});
