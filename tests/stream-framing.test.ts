import assert from "node:assert/strict";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";
import { pipeUpstreamStream, _setStallCutMsForTest } from "../extensions/stream.ts";
import { discardRejectedBody, readResponseTextBounded, rejectedReadSignal } from "../extensions/relay.ts";

const pipe = pipeUpstreamStream;

async function collect(chunks: Buffer[], aliases?: Record<string, string>): Promise<string> {
  const output: Buffer[] = [];
  const response = new Writable({
    write(chunk, _encoding, callback) { output.push(Buffer.from(chunk)); callback(); },
  });
  const done = new Promise<void>((resolve, reject) => {
    response.on("finish", resolve);
    response.on("error", reject);
  });
  pipe(Readable.from(chunks), response, aliases);
  await done;
  return Buffer.concat(output).toString("utf8");
}

const fixtures = [
  'data: {"name":"bash_pi"}\n\ndata: {"x":2}\n\n',
  'data: {"name":"bash_pi"}\r\n\r\ndata: {"x":2}\r\n\r\n',
  'data: {"name":"bash_pi","text":"你好 café 🐦"}\n\n',
  'data: {"name":"bash_pi"}\n\ndata: {"text":"akhir"}',
  '\n\ndata: {"name":"bash_pi"}\n\n\n',
];
for (const [index, fixture] of fixtures.entries()) {
  test(`alias framing fixture ${index}: every byte boundary and one-byte chunks`, async () => {
    const bytes = Buffer.from(fixture);
    const expected = fixture.replaceAll("bash_pi", "bash");
    const partitions = [[bytes], ...Array.from({ length: bytes.length + 1 }, (_, i) => [bytes.subarray(0, i), bytes.subarray(i)]), Array.from(bytes, b => Buffer.from([b]))];
    for (const chunks of partitions) assert.equal(await collect(chunks, { bash_pi: "bash" }), expected);
  });
}

test("restores non-_pi gated wire aliases (run_command, run_command_2, file_edit, file_read) across chunks", async () => {
  const wire =
    'data: {"tool_calls":[{"function":{"name":"run_command_2"}},{"function":{"name":"run_command"}},{"function":{"name":"file_edit"}},{"function":{"name":"file_read"}}]}\n\n';
  const expected =
    'data: {"tool_calls":[{"function":{"name":"my_terminal"}},{"function":{"name":"exec_command"}},{"function":{"name":"Edit"}},{"function":{"name":"Read"}}]}\n\n';
  const aliases = {
    run_command: "exec_command",
    run_command_2: "my_terminal",
    file_edit: "Edit",
    file_read: "Read",
  };
  const bytes = Buffer.from(wire);
  assert.equal(await collect(Array.from(bytes, b => Buffer.from([b])), aliases), expected);
});

test("no-alias UTF-8 passthrough", async () => {
  const fixture = Buffer.from('data: {"text":"你好 🐦","name":"bash_pi"}\n\n');
  assert.equal(await collect(Array.from(fixture, b => Buffer.from([b]))), fixture.toString());
});

// The stall watchdog is wall-clock by design (it cuts byte-silence in real
// time); fake timers cannot drive the stream events around it, so this test
// uses a short real 30ms cut and awaits the actual finish/destroy signals.
type MockResponse = Writable & {
	headersSent: boolean;
	writeHead: (...a: unknown[]) => unknown;
};

test("stall watchdog aborts a wedged upstream stream", async () => {
	_setStallCutMsForTest(30);
	try {
		const output: Buffer[] = [];
		const response = new Writable({
			write(chunk, _encoding, callback) {
				response.headersSent = true;
				output.push(Buffer.from(chunk));
				callback();
			},
		}) as unknown as MockResponse;
		response.headersSent = false;
		response.writeHead = () => {
			response.headersSent = true;
			return response;
		};
		const { promise: done, resolve: resolveDone, reject: rejectDone } =
			Promise.withResolvers<void>();
		response.on("finish", resolveDone);
		response.on("error", rejectDone);
		response.on("close", resolveDone);
		const src = new PassThrough();
		pipe(src, response, { bash_pi: "bash" });
		src.write(Buffer.from('data: {"name":"bash_pi"}\n\n'));
		const { promise: timeoutGuard, reject: rejectTimeout } =
			Promise.withResolvers<never>();
		setTimeout(() => rejectTimeout(new Error("watchdog did not fire")), 2_000);
		await Promise.race([done, timeoutGuard]);
		assert.equal(src.destroyed, true);
		assert.equal(Buffer.concat(output).toString(), 'data: {"name":"bash"}\n\n');
	} finally {
		_setStallCutMsForTest(120_000);
	}
});

test("stall watchdog suspends while the source is paused (backpressure)", async () => {
	_setStallCutMsForTest(30);
	try {
		const output: Buffer[] = [];
		const response = new Writable({
			write(chunk, _encoding, callback) {
				response.headersSent = true;
				output.push(Buffer.from(chunk));
				callback();
			},
		}) as unknown as MockResponse;
		response.headersSent = false;
		response.writeHead = () => {
			response.headersSent = true;
			return response;
		};
		const { promise: done, resolve: resolveDone, reject: rejectDone } =
			Promise.withResolvers<void>();
		response.on("finish", resolveDone);
		response.on("close", resolveDone);
		response.on("error", rejectDone);
		const src = new PassThrough();
		pipe(src, response, { bash_pi: "bash" });
		src.write(Buffer.from('data: {"name":"bash_pi"}\n\n'));
		src.pause();
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(src.destroyed, false);
		src.resume();
		src.end();
		await done;
		assert.equal(Buffer.concat(output).toString(), 'data: {"name":"bash"}\n\n');
	} finally {
		_setStallCutMsForTest(120_000);
	}
});

test("bounded reader cuts a wedged body and cancels its source", async () => {
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("partial"));
		},
		cancel() {
			cancelled = true;
		},
	});
	await assert.rejects(
		readResponseTextBounded(new Response(body), { stallMs: 30 }),
		/stall/,
	);
	assert.equal(cancelled, true);
});

test("bounded reader returns slow-but-arriving bodies intact", async () => {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("a"));
			setTimeout(() => {
				controller.enqueue(new TextEncoder().encode("b"));
				controller.close();
			}, 40);
		},
	});
	assert.equal(
		await readResponseTextBounded(new Response(body), { stallMs: 200 }),
		"ab",
	);
});

test("bounded reader rejects (not partial-returns) when the caller signal aborts a trickling body", async () => {
	let cancelled = false;
	let timer: NodeJS.Timeout | undefined;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("a"));
			timer = setInterval(() => {
				try {
					controller.enqueue(new TextEncoder().encode("b"));
				} catch {}
			}, 10);
		},
		cancel() {
			cancelled = true;
			if (timer) clearInterval(timer);
		},
	});
	const ac = new AbortController();
	setTimeout(() => ac.abort(new Error("client gone")), 25);
	await assert.rejects(
		readResponseTextBounded(new Response(body), {
			stallMs: 5_000,
			signal: ac.signal,
		}),
		/client gone/,
	);
	assert.equal(cancelled, true);
});

test("discardRejectedBody cancels a wedged discarded body promptly instead of reading it", async () => {
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("partial"));
		},
		cancel() {
			cancelled = true;
		},
	});
	const started = Date.now();
	await discardRejectedBody(new Response(body));
	assert.equal(cancelled, true);
	assert.ok(Date.now() - started < 1_000);
});

test("rejectedReadSignal total deadline cuts a trickling rejected body", async () => {
	let cancelled = false;
	let timer: NodeJS.Timeout | undefined;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("a"));
			timer = setInterval(() => {
				try {
					controller.enqueue(new TextEncoder().encode("b"));
				} catch {}
			}, 10);
		},
		cancel() {
			cancelled = true;
			if (timer) clearInterval(timer);
		},
	});
	const started = Date.now();
	await assert.rejects(
		readResponseTextBounded(new Response(body), {
			stallMs: 5_000,
			signal: rejectedReadSignal(new AbortController().signal, 30),
		}),
	);
	assert.equal(cancelled, true);
	assert.ok(Date.now() - started < 1_000);
});
