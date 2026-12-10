/**
 * Reactive upstream health: 429/403 triage, session burn, and cooldowns.
 */
import {
	classifyUpstreamError,
	retryAfterSeconds,
	UpstreamHealth,
	type UpstreamErrorKind,
} from "./upstream-health.ts";
import { log } from "./core.ts";
import type { Upstream } from "./models.ts";
import { burnOpenCodeSession } from "./wire.ts";

// Mirrors what the upstream itself reported — distinct from the local guard
// above (our own flood numbers) and from relay cooldowns (per-relay egress).
// Free-tier errors are two unrelated axes (live-captured bodies 2026-10,
// anomalyco/opencode #55816/#56719):
// - 429 FreeUsageLimitError / "Rate limit exceeded" → QUOTA. Limits are
//   dynamic, deliberately unpublished, metered per model AND per network
//   (shared/CGNAT IPs get flagged by other users), so cooldowns are per
//   upstream+model and honor Retry-After when sent.
// - 403 "abusive traffic from this IP address" → EGRESS IP flagged. Backoff
//   cannot fix it; the fail-fast body says to switch egress (/bansos deploy).
// - 403 FreeTierError "within OpenCode" → SHAPE GATE: deterministic
//   fingerprint rejection, identical on every egress — no cooldown, surfaced
//   as-is (if this fires our fingerprint broke, not a rate).
export const upstreamHealth = new UpstreamHealth();
export function noteUpstreamResponse(
	upstream: Upstream,
	model: string,
	status: number,
	body: string,
	retryAfter: string | null | undefined,
	via: string,
	clientKey = "default",
	sentSession?: string,
): UpstreamErrorKind {
	const kind = classifyUpstreamError(status, body);
	if (kind === "overload") {
		// Transient free-lane load shedding (9router #5583): neither burn the
		// session nor record a quota cooldown.
		log("warn", "upstream transient overload (429)", {
			upstream,
			model,
			via,
		});
		return kind;
	}
	if (kind === "quota") {
		if (upstream === "opencode") {
			// Burn and rotate the session ID when upstream rejects it with
			// 429 FreeUsageLimitError (9router PR #5297/#5583).
			burnOpenCodeSession(clientKey, sentSession);
		}
		// Quota buckets are per egress. A 429 that survived relayFetch's
		// rolling arrived from the direct fallback, so only direct answers
		// cool the model — a healthy relay or WARP /64 holds its own budget.
		if (via === "direct") {
			const parsed = retryAfterSeconds(retryAfter);
			// OpenCode attaches a synthetic Retry-After counting down to
			// 00:00 UTC (~16-22 h) on every FreeUsageLimitError, including
			// minute-long congestion waves and single burned sessions
			// (9router #5297). Ignore multi-hour hints on OpenCode so one
			// transient 429 never locks the model out for the whole day.
			const hint =
				upstream === "opencode" && parsed != null && parsed > 300
					? null
					: parsed;
			upstreamHealth.recordQuotaFailure(upstream, model, hint);
		}
	} else if (kind === "ip-flagged") {
		if (via === "direct") upstreamHealth.recordEgressFailure(upstream);
	} else if (kind === "shape-gate") {
		if (upstream === "opencode") burnOpenCodeSession(clientKey, sentSession);
		log("error", "opencode shape gate rejected the fingerprint", {
			status,
			hint: "upstream gate changed — fingerprint needs updating",
		});
	}
	if (kind !== "other") {
		log("warn", "upstream error triaged", {
			upstream,
			model,
			status,
			kind,
			via,
		});
	}
	return kind;
}
