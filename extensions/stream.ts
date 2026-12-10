/**
 * SSE/JSON response piping with tool-alias restoration and a bounded
 * cross-chunk carry buffer.
 */
import type http from "node:http";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { log } from "./core.ts";

export function pipeUpstreamStream(
	nodeStream: Readable,
	res: http.ServerResponse,
	aliases?: Record<string, string>,
	rewriteLine?: (line: string) => string,
): void {
	nodeStream.on("error", (e: unknown) => {
		log("error", "upstream stream error", { error: String(e) });
		try {
			const canSendError = !res.headersSent;
			if (canSendError)
				res.writeHead(502, { "content-type": "application/json" });
			res.end(
				canSendError
					? JSON.stringify({ error: "upstream stream error" })
					: undefined,
			);
		} catch {}
	});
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

