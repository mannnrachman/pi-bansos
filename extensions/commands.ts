/**
 * `/bansos` command and the TUI status-bar line.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { log } from "./core.ts";
import {
	burnOpenCodeSession,
} from "./wire.ts";
import {
	getAliveCatalog,
	loadCatalogCache,
	modelsFromCache,
	refreshCatalogCache,
} from "./models.ts";
import {
	DEFAULT_RELAY_URL,
	RELAY_STATE_FILE,
	deployCloudflareRelay,
	deployVercelRelay,
	ensureRelay,
	getRelayHits,
	getRelayState,
	removeRelay,
	resolveRelayState,
	saveRelayState,
	setRelayState,
	type KnownRelay,
	type RelayState,
	type StatusBar,
} from "./relay.ts";
import {
	getProxyState,
	describeProxy,
	type ProxyState,
} from "./proxy.ts";
import {
	hopAndTrack,
	isWarpAutoActivated,
	proactivePolicy,
	setWarpAutoActivated,
	warmProactiveWarp,
	warpEngine,
	getWarpHits,
} from "./warp-runtime.ts";

// ── TUI status bar ─────────────────────────────────────────────────
type StatusUi = {
	setStatus?: (key: string, text: string | undefined) => void;
};
function statusText(transient?: string): string | undefined {
	const relayState = getRelayState();
	if (relayState.statusBar === "hidden") return undefined;
	if (transient) return transient;
	if (getProxyState().kind === "failed") return "bansos: proxy down";
	if (getAliveCatalog().length === 0) return "bansos: no models";
	if (relayState.warp?.enabled || isWarpAutoActivated()) {
		const warpLabel =
			isWarpAutoActivated() && !relayState.warp?.enabled ? "warp(auto)" : "warp";
		return relayState.enabled ? `${warpLabel}+relay: ON` : `${warpLabel}: ON`;
	}
	return `relay: ${relayState.enabled ? "ON" : "OFF"}`;
}
// `undefined` removes the entry, so hidden also clears a previous render.
export function renderStatus(ui: StatusUi | undefined, transient?: string): void {
	ui?.setStatus?.("bansos", statusText(transient));
}


export function registerBansosCommand(pi: ExtensionAPI): void {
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
			let relayState = getRelayState();
			const parts = String(args || "")
				.trim()
				.split(/\s+/);
			const sub = parts[0] || "";
			const rest = parts.slice(1).join(" ");
			const flash = () =>
				ctx.ui.notify(
					`Relay ${relayState.enabled ? "ON" : "OFF"}${relayState.enabled ? ` → ${relayState.url}` : " (direct)"} | hits=${getRelayHits()} | saved=${relayState.relays.length}`,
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
				if (saved.ok) {
					relayState = next;
					setRelayState(next);
				}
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
			// Cloudflare is the default (free, IP diversity); Vercel is reachable
			// explicitly via `/bansos deploy vercel`. A cancelled/miscased
			// argument used to fall through to the Vercel token prompt.
			const arg = (platform || "").trim().toLowerCase();
			const isCloudflare =
				!arg || arg === "cloudflare" || arg === "cf" || arg === "workers";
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
				(await ctx.ui.input("Project name (empty = auto):", defaultName))?.trim() ||
				defaultName;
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
				await warpEngine.refreshAdopted();
				const ws = warpEngine.getStatus();
				const warpOn = Boolean(relayState.warp?.enabled || isWarpAutoActivated());
				const warpMode =
					isWarpAutoActivated() && !relayState.warp?.enabled ? "ON (auto)" : "ON";
				const warpLine = `WARP ${warpOn ? warpMode : "OFF"} | running=${ws.running}${ws.lastIp ? ` (${ws.lastIp})` : ""} | hops=${ws.hops} | proactive=${proactivePolicy.getSettings().enabled && relayState.warp?.proactive !== false ? proactivePolicy.summary() : "OFF"} | hits=${getWarpHits()} | binaries=${ws.installed ? "installed" : "missing (/bansos warp setup)"}`;
				ctx.ui.notify(
					[
						`Relay ${relayState.enabled ? `ON → ${relayState.url}` : "OFF (direct)"} | hits=${getRelayHits()} | saved=${relayState.relays.length}`,
						warpLine,
						describeProxy(getProxyState()),
						`models found at startup: ${getAliveCatalog().length}${getAliveCatalog().length === 0 ? " (restart to re-check)" : ""}`,
						`status bar: ${relayState.statusBar}`,
					].join("\n"),
					getProxyState().kind === "failed" || getAliveCatalog().length === 0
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
							setWarpAutoActivated(true);
							const ws = warpEngine.getStatus();
							ctx.ui.notify(
								`✓ WARP ON → ${ws.proxyUrl} | egress=${ws.lastIp ?? "?"} | auto-hop=/64`,
								"info",
							);
						}
					} else if (act === "off") {
						await warpEngine.stop();
						setWarpAutoActivated(false);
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
							proactivePolicy.configure({ enabled: next });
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
							setWarpAutoActivated(true);
							burnOpenCodeSession("default");
							ctx.ui.notify(
								`✓ WARP hopped → ${r.ip ?? "?"}${r.samePrefix ? " (same block returned by Cloudflare)" : " (fresh /64 ✓)"}`,
								r.samePrefix ? "warning" : "info",
							);
						} else {
							ctx.ui.notify(`WARP hop failed: ${r.error ?? "unknown"}`, "error");
						}
					} else {
						await warpEngine.refreshAdopted();
						const ws = warpEngine.getStatus();
						ctx.ui.notify(
							[
								`WARP: ${relayState.warp?.enabled ? "ON" : isWarpAutoActivated() ? "ON (auto)" : "OFF"} (auto-hop: ${relayState.warp?.autoHop !== false ? "ON" : "OFF"}, proactive: ${proactivePolicy.getSettings().enabled && relayState.warp?.proactive !== false ? "ON" : "OFF"})`,
								`tunnel: ${ws.running ? (ws.pid ? `UP (pid ${ws.pid})` : "UP (shared process)") : "DOWN"} → ${ws.proxyUrl}`,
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
						`WARP: ${relayState.warp?.enabled ? "ON" : isWarpAutoActivated() ? "ON (auto)" : "OFF"} | egress=${ws.lastIp ?? "down"} | hops=${ws.hops}`,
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
				const age = (t?: number) =>
					t ? `${Math.max(0, Math.round((Date.now() - t) / 1000))}s ago` : "never";
				ctx.ui.notify(
					`Model catalog refreshed: ${updated.length} known free models (opencode ${age(cache.opencodeAt)}, kilo ${age(cache.kiloAt)}). Restart pi to update the model picker.`,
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
					"Deploy relay… (Cloudflare — default; /bansos deploy vercel for Vercel)",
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
				} else if (choice === "Deploy relay… (Cloudflare — default; /bansos deploy vercel for Vercel)") {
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
}
