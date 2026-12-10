import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { pipeUpstreamStream } from "../extensions/stream.ts";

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
