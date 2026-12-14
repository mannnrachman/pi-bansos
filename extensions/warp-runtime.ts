/**
 * WARP runtime: the userspace hop engine, reactive recovery after a quota
 * wall, and the proactive /64 rotation policy driven by the request lane.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentStateDir, log } from "./core.ts";
import {
	DEFAULT_MAX_HOPS,
	WarpHopEngine,
	type HopResult,
} from "./warp-hop.ts";
import {
	ProactiveHopPolicy,
	proactiveHopSettingsFromEnv,
} from "./proactive-hop.ts";
import { burnOpenCodeSession } from "./wire.ts";
import { getRelayState } from "./relay.ts";

// Userspace WARP /64 hop engine (wgcf + wireproxy on 127.0.0.1:42901).
export const warpEngine = new WarpHopEngine({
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
export const WARP_AUTO_RECOVERY = process.env.BANSOS_WARP_AUTO !== "0";
// Missing binaries are downloaded on the first recoverable 429 unless
// `BANSOS_WARP_AUTO_SETUP=0` (same SHA-256-verified install as `warp setup`).
export const WARP_AUTO_SETUP = process.env.BANSOS_WARP_AUTO_SETUP !== "0";
let warpAutoActivated = false;
let warpAutoSetupPromise: Promise<boolean> | null = null;

/** True when a 429/403 on the OpenCode lane can be recovered by a WARP hop. */
export function warpRecoveryAvailable(): boolean {
	return (
		WARP_AUTO_RECOVERY &&
		getRelayState().warp?.autoHop !== false &&
		!process.env.BANSOS_OPENCODE_PROXY?.trim() &&
		!getRelayState().warp?.proxyUrl &&
		(warpEngine.hasBinaries() || WARP_AUTO_SETUP)
	);
}

export async function ensureWarpBinariesForAutoHop(): Promise<boolean> {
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
export const proactivePolicy = new ProactiveHopPolicy(proactiveHopSettingsFromEnv());
// A turn waits for a rotation already in flight (the tunnel is down mid-hop,
// and going direct would spend the real IP's quota) but never longer than this.
export const PROACTIVE_HOP_WAIT_MS = 20_000;
let warpWarmPromise: Promise<void> | null = null;

/** True when this process may rotate the OpenCode egress on its own. */
export function proactiveHopAllowed(): boolean {
	return (
		WARP_AUTO_RECOVERY &&
		proactivePolicy.getSettings().enabled &&
		getRelayState().warp?.autoHop !== false &&
		getRelayState().warp?.proactive !== false &&
		!process.env.BANSOS_OPENCODE_PROXY?.trim() &&
		!getRelayState().warp?.proxyUrl
	);
}

/** Rotate, and keep the proactive budget in step with the new block. */
export async function hopAndTrack(
	opts: { force?: boolean } = {},
): Promise<HopResult> {
	const res = await warpEngine.hop(opts);
	// A hop that came back on the same or a spent /64 is not a rotation.
	if (res.ok && !res.samePrefix) proactivePolicy.noteHop();
	return res;
}

/** Race a hop against a deadline: a stuck registration must not wedge a turn. */
export function waitForHop(pending: Promise<unknown>, ms: number): Promise<void> {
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
export function warmProactiveWarp(reason: string): Promise<void> {
	if (!proactiveHopAllowed()) return Promise.resolve();
	if (warpWarmPromise) return warpWarmPromise;
	warpWarmPromise = (async () => {
		try {
			// An adopted (shared-process) tunnel may have died since it was
			// traced: revalidate before trusting `running` to skip warm-up.
			await warpEngine.refreshAdopted();
			// Already up and not due for a rotation (nor on a spent block): nothing to warm.
			if (
				warpEngine.getStatus().running &&
				!proactivePolicy.decision().hop &&
				!warpEngine.currentBurnt()
			)
				return;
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
			// The rotation can take minutes (binary install + registration):
			// `/bansos warp off` landing during it must not leave a tunnel up
			// after opt-out reported OFF.
			if (optedOut()) {
				await warpEngine.stop();
				log("info", "WARP proactive warm-up: opted out mid-rotation; tunnel stopped", {
					reason,
				});
				return;
			}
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
export async function proactiveTurnOpening(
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


let warpHits = 0;
export function isWarpAutoActivated(): boolean {
	return warpAutoActivated;
}
export function setWarpAutoActivated(value: boolean): void {
	warpAutoActivated = value;
}
export function getWarpHits(): number {
	return warpHits;
}
export function noteWarpHit(): void {
	warpHits++;
}
