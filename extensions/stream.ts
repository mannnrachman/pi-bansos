/**
 * SSE/JSON response piping with tool-alias restoration and a bounded
 * cross-chunk carry buffer.
 */
import type http from "node:http";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { log } from "./core.ts";
// Byte-silence watchdog: a wedged upstream leg (headers sent, body never
// arrives) is cut after this long without a single chunk; slow-but-alive
// generations re-arm it on every chunk and are never killed by a total bound.
let stallCutMs = ((): number => {
	const v = Number(process.env.BANSOS_STALL_CUT_MS);
	return Number.isFinite(v) && v > 0 && v <= 2147483647 ? v : 120_000;
})();

export function _setStallCutMsForTest(ms: number): void {
	stallCutMs = ms;
}

export function pipeUpstreamStream(
	nodeStream: Readable,
	res: http.ServerResponse,
	aliases?: Record<string, string>,
	rewriteLine?: (line: string) => string,
): void {
	nodeStream.on("error", (e: unknown) => {
		log("error", "upstream stream error", { error: String(e) });
		try {
			if (res.headersSent) {
				// Headers already went out: a plain end would look like a complete
				// response truncated mid-event. Destroy the socket (no error arg:
				// an error-arg destroy emits 'error' on res, which callers may not
				// listen for) so the client sees a transport failure, not EOF.
				res.destroy();
				return;
			}
			res.writeHead(502, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "upstream stream error" }));
		} catch {}
	});
	let stallTimer: NodeJS.Timeout | undefined;
	const armStallTimer = (): void => {
		clearTimeout(stallTimer);
		stallTimer = setTimeout(() => {
			// Paused by downstream backpressure: not a stall. Re-arm and let
			// the resume event / next chunk drive the deadline from there.
			if (nodeStream.isPaused()) {
				armStallTimer();
				return;
			}
			log("error", "upstream stream stalled; aborting", { stallMs: stallCutMs });
			nodeStream.destroy(new Error(`upstream stall: no bytes for ${stallCutMs}ms`));
		}, stallCutMs);
		stallTimer.unref?.();
	};
	const clearStallTimer = (): void => {
		if (stallTimer) clearTimeout(stallTimer);
		stallTimer = undefined;
	};
	armStallTimer();
	nodeStream.on("data", armStallTimer);
	nodeStream.once("close", clearStallTimer);
	res.once("close", clearStallTimer);
	nodeStream.on("pause", clearStallTimer);
	nodeStream.on("resume", armStallTimer);
	const restorer = buildAliasRestorer(aliases);
	const transform =
		restorer && rewriteLine
			? (line: string) => rewriteLine(restorer(line))
			: (restorer ?? rewriteLine);
	if (transform) {
		const decoder = new StringDecoder("utf8");
		// A stream that never emits a newline would grow `carry` without
		// bound. Destroy rather than truncate: a cut SSE line would corrupt
		// the JSON payload of the event it belongs to.
		const MAX_SSE_CARRY_BYTES = 512 * 1024;
		let carry = "";
		nodeStream.on("data", (chunk: Buffer) => {
			const text = carry + decoder.write(chunk);
			const lines = text.split("\n");
			carry = lines.pop() ?? "";
			if (carry.length > MAX_SSE_CARRY_BYTES) {
				log("error", "upstream SSE line exceeded buffer bound; aborting stream", {
					bytes: carry.length,
				});
				nodeStream.destroy();
				res.end();
				return;
			}
			const out = lines.map(transform).join("\n");
			// Preserve terminators even when the completed line is empty:
			// blank lines delimit SSE events, including across chunk boundaries.
			if (lines.length && !res.writableEnded) res.write(out + "\n");
		});
		nodeStream.on("end", () => {
			carry += decoder.end();
			const tail = transform(carry);
			if (tail && !res.writableEnded) res.write(tail);
			res.end();
		});
	} else {
		nodeStream.pipe(res);
	}
}

export function buildAliasRestorer(
	aliases?: Record<string, string>,
): ((text: string) => string) | null {
	if (!aliases) return null;
	const keys = Object.keys(aliases).filter(Boolean);
	if (keys.length === 0) return null;
	// Longest wire names first so `run_command_2` wins before `run_command`.
	keys.sort((a, b) => b.length - a.length);
	const escaped = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const re = new RegExp(`\\b(?:${escaped.join("|")})\\b`, "g");
	return (text: string) => {
		if (!text) return text;
		return text.replace(re, (match) => aliases[match] ?? match);
	};
}

