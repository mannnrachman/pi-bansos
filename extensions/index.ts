/**
 * bansos - pi extension (with KiloCode free support)
 *
 * OpenCode models + KiloCode gateway free models.
 *
 * Module map:
 *   core.ts          paths, logging, upstream endpoints, cipher fetch, flood guard
 *   wire.ts          OpenCode v3 fingerprint (UA, sessions, tools, <env>)
 *   models.ts        curated models, live catalog cache, /v1/models subset
 *   stream.ts        SSE/JSON piping + tool-alias restoration
 *   relay.ts         relay config, health-ordered failover, deploy
 *   warp-runtime.ts  WARP hop engine, reactive recovery, proactive rotation
 *   proxy.ts         local OpenAI-compatible proxy (OpenCode/Kilo lanes)
 *   commands.ts      /bansos command + status bar
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerBansosCommand, renderStatus } from "./commands.ts";
import { HOST, log } from "./core.ts";
import {
	loadCatalogCache,
	mergeAliveCatalog,
	modelsFromCache,
	refreshCatalogCache,
	setAliveCatalog,
} from "./models.ts";
import { releaseSharedProxy, sharedProxy } from "./proxy.ts";
import { resolveRelayState, setRelayState } from "./relay.ts";
import { warmProactiveWarp, warpEngine } from "./warp-runtime.ts";
import { refreshOpenCodeUA } from "./wire.ts";

const BANSOS_AUTO_CONTINUE = process.env.BANSOS_AUTO_CONTINUE === "1";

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
	const cacheUsable =
		(cached.opencode?.length ?? 0) + (cached.kilo?.length ?? 0) > 0;
	if (!cacheUsable) {
		aliveModels = modelsFromCache(await refreshCatalogCache());
	}
	setAliveCatalog(aliveModels);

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
							? {
									supportsDeveloperRole: false,
									supportsReasoningEffort: false,
								}
							: {
									supportsDeveloperRole: false,
									supportsReasoningEffort: true,
								},
			})),
		});
	};

	if (aliveModels.length === 0) {
		// Don't bail: still register /bansos below so the user can recover
		// (e.g. switch the relay off) instead of being stranded with no command.
		// Kept off stderr at startup; the status bar and `/bansos status` show it.
		if (process.env.BANSOS_DEBUG === "1")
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
		// The proxy serves from the live catalog, so a sweep that turns up a
		// discovered model adds it here too — the picker needs a restart, but
		// the model is already routable by id.
		void refreshCatalogCache()
			.then((refreshed) => mergeAliveCatalog(modelsFromCache(refreshed)))
			.catch((error) =>
				log("warn", "model catalog refresh failed", { error: String(error) }),
			);
	}
	// Keep the gate UA fresh without blocking startup.
	void refreshOpenCodeUA().catch(() => undefined);

	registerBansosCommand(pi);

	pi.on("session_start", async (_event, ctx) => {
		try {
			const { port } = await sharedProxy();
			if (port !== providerPort) registerBansos(port);
		} catch {
			// Startup failure: kept off stderr; proxyState carries it to the
			// status bar and `/bansos status`.
			if (process.env.BANSOS_DEBUG === "1")
				log(
					"error",
					"proxy inactive — could not bind port. resolve the conflict and restart.",
				);
		}
		setRelayState(resolveRelayState());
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
		releaseSharedProxy();
	});

	// Opt-in only (`BANSOS_AUTO_CONTINUE=1`): pi normally pauses after threshold
	// compaction. When explicitly enabled, queue a follow-up while the original
	// run is still active so the core agent continues automatically.
	pi.on("session_compact", (event, ctx) => {
		if (!BANSOS_AUTO_CONTINUE) return;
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
