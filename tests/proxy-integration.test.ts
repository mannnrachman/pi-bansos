import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Resolve the relay state file inside a throwaway HOME, and keep both recovery
// lanes out of the test: a WARP install or a Kilo fallback would need network.
// Static imports cannot work: the modules resolve HOME/paths at load time, so
// the environment must be set before the import boundary.
const home = mkdtempSync(path.join(tmpdir(), "pi-bansos-int-"));
process.env.HOME = home;
process.env.BANSOS_WARP_AUTO = "0";
process.env.BANSOS_WARP_PROACTIVE = "0";
process.env.BANSOS_KILO_FALLBACK = "0";
process.env.BANSOS_DEBUG = "0";
// The retirement ledger resolves at call time, so a temp file keeps the suite
// off the real agent dir (Bun caches os.homedir(), a HOME swap is not enough).
process.env.BANSOS_RETIRED_FILE = path.join(home, "bansos-retired.json");
process.env.BANSOS_DISCOVER = "1";

const { startProxy } = await import("../extensions/proxy.ts");
const { KILO_MODELS, KNOWN_MODELS, mergeAliveCatalog, setAliveCatalog } = await import(
	"../extensions/models.ts"
);
const { loadRetiredModels } = await import("../extensions/discovery.ts");
const { setRelayState } = await import("../extensions/relay.ts");
const { KILO_CHAT_URL, UPSTREAM_OPENCODE } = await import("../extensions/core.ts");

const opencodeModel = KNOWN_MODELS.find(
	(model) => model.id === "deepseek-v4.1-flash-free",
);
const kiloModel = KILO_MODELS.find((model) => model.id === "kilo-auto/free");
assert.ok(opencodeModel);
assert.ok(kiloModel);
setAliveCatalog([
	{ ...opencodeModel, source: "opencode" },
	{ ...kiloModel, source: "kilo" },
]);

// Both lanes start direct: no relay, no WARP.
setRelayState({
	enabled: false,
	url: "",
	relays: [],
	statusBar: "hidden",
	warp: { enabled: false, autoHop: false, proactive: false },
});

type Captured = {
	path: string;
	headers: http.IncomingHttpHeaders;
	body: string;
};
const captured: Captured[] = [];

// Fake upstream HTTP server: one SSE endpoint for the OpenCode lane and one
// JSON endpoint for the Kilo lane. The proxy reaches it through the injected
// transport, so no real network is involved.
const upstream = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk) => {
		body += chunk;
	});
	req.on("end", () => {
		captured.push({
			path: req.url ?? "",
			headers: req.headers,
			body,
		});
		if (req.url === "/kilo") {
			// A discovered row the gateway still lists but refuses: the death
			// verdict the proxy turns into a ledger entry.
			if (body.includes('"gone-kilo:free"')) {
				res.writeHead(410, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "Model has been deprecated" }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "chatcmpl-kilo",
					object: "chat.completion",
					model: kiloModel.id,
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "from kilo" },
							finish_reason: "stop",
						},
					],
				}),
			);
			return;
		}
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		});
		res.write(
			`data: {"id":"chatcmpl-oc","object":"chat.completion.chunk","model":"${opencodeModel.id}","choices":[{"index":0,"delta":{"content":"from opencode"}}]}\n\n`,
		);
		res.write(
			`data: {"id":"chatcmpl-oc","object":"chat.completion.chunk","model":"${opencodeModel.id}","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"run_command","arguments":"{}"}}]}}]}\n\n`,
		);
		res.end("data: [DONE]\n\n");
	});
});

const listening = Promise.withResolvers<void>();
upstream.listen(0, "127.0.0.1", () => listening.resolve());
await listening.promise;
const address = upstream.address();
assert.ok(address && typeof address === "object");
const upstreamBase = `http://127.0.0.1:${address.port}`;

const transport = {
	fetch: (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url === KILO_CHAT_URL) return fetch(`${upstreamBase}/kilo`, init);
		return fetch(url, init);
	},
	opencodeFetch: (url: string, init: RequestInit) => {
		const target = new URL(url);
		return fetch(`${upstreamBase}${target.pathname}${target.search}`, init);
	},
};

const proxy = await startProxy({ port: 0, transport });
const baseUrl = `http://127.0.0.1:${proxy.port}`;

after(async () => {
	const proxyClosed = Promise.withResolvers<void>();
	proxy.server.close(() => proxyClosed.resolve());
	await proxyClosed.promise;
	const upstreamClosed = Promise.withResolvers<void>();
	upstream.close(() => upstreamClosed.resolve());
	await upstreamClosed.promise;
});

test("GET /v1/models serves only the alive catalog and never hits upstream", async () => {
	captured.length = 0;
	const res = await fetch(`${baseUrl}/v1/models`);
	assert.equal(res.status, 200);
	const body = (await res.json()) as {
		data: Array<{ id: string; owned_by: string }>;
	};
	assert.deepEqual(
		body.data.map((model) => model.id).sort(),
		[opencodeModel.id, kiloModel.id].sort(),
	);
	assert.equal(
		body.data.find((model) => model.id === kiloModel.id)?.owned_by,
		"kilocode",
	);
	assert.equal(captured.length, 0);
});

test("a discovered Kilo row routes to the Kilo lane and a death verdict retires it", async () => {
	// Not in KILO_MODEL_IDS: only the registered source can pick the lane.
	const discovered = {
		id: "gone-kilo:free",
		name: "Gone Kilo",
		reasoning: true,
		contextWindow: 262_144,
		maxTokens: 65_536,
		thinkingFormat: "openrouter" as const,
	};
	mergeAliveCatalog([{ ...discovered, source: "kilo" as const }]);
	captured.length = 0;
	const res = await fetch(`${baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: discovered.id,
			messages: [{ role: "user", content: "hi" }],
		}),
	});
	assert.equal(res.status, 410);
	await res.text();
	assert.equal(captured.length, 1);
	assert.equal(captured[0].path, "/kilo", "routed by registered source, not the curated id set");
	assert.ok(
		loadRetiredModels().has(discovered.id),
		"the death verdict is in the retired ledger",
	);
});

test("OpenCode chat applies the v3 wire, injects <env>/tools, and restores aliases", async () => {
	captured.length = 0;
	const res = await fetch(`${baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: opencodeModel.id,
			stream: true,
			messages: [{ role: "user", content: "hi" }],
			tools: [
				{
					type: "function",
					function: {
						name: "terminal",
						description: "run a command",
						parameters: {
							type: "object",
							properties: { cmd: { type: "string" } },
						},
					},
				},
			],
		}),
	});
	const text = await res.text();
	assert.equal(res.status, 200);
	assert.match(text, /"content":"from opencode"/);
	// The caller's `terminal` is aliased off the v3 gate on the wire…
	assert.ok(text.includes('"name":"terminal"'));
	assert.ok(!text.includes('"name":"run_command"'));
	assert.equal(captured.length, 1);
	const seen = captured[0];
	assert.equal(seen.path, "/inference/v1/chat/completions");
	assert.equal(seen.headers["x-opencode-client"], "opencode");
	assert.match(String(seen.headers["x-opencode-session"]), /^ses_/);
	assert.equal(
		seen.headers["x-opencode-session-id"],
		seen.headers["x-opencode-session"],
	);
	assert.equal(
		seen.headers["x-session-affinity"],
		seen.headers["x-opencode-session"],
	);
	const wire = JSON.parse(seen.body) as {
		model: string;
		prompt_cache_key: string;
		tools: Array<{ function: { name: string } }>;
		messages: Array<{ role: string; content: unknown }>;
	};
	assert.equal(wire.model, opencodeModel.id);
	assert.match(wire.prompt_cache_key, /^ses_/);
	const toolNames = wire.tools.map((tool) => tool.function.name);
	assert.ok(toolNames.includes("run_command"), JSON.stringify(toolNames));
	assert.ok(toolNames.includes("read"));
	assert.ok(toolNames.includes("shell"));
	assert.ok(!toolNames.includes("terminal"));
	assert.match(
		String(wire.messages[0].content),
		/<env>[\s\S]*Working directory:/,
	);
});

test("Kilo model requests route to the Kilo gateway with the caller body", async () => {
	captured.length = 0;
	const res = await fetch(`${baseUrl}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: kiloModel.id,
			stream: false,
			messages: [{ role: "user", content: "hi kilo" }],
		}),
	});
	const body = (await res.json()) as {
		choices: Array<{ message: { content: string } }>;
	};
	assert.equal(res.status, 200);
	assert.equal(body.choices[0].message.content, "from kilo");
	assert.equal(captured.length, 1);
	const seen = captured[0];
	assert.equal(seen.path, "/kilo");
	const wire = JSON.parse(seen.body) as {
		model: string;
		messages: Array<{ content: string }>;
	};
	assert.equal(wire.model, kiloModel.id);
	assert.equal(wire.messages[0].content, "hi kilo");
});
