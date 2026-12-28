import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import {
	extractFileFromTarGz,
	expandIPv6,
	normalizeWireguardProfile,
	sameBlock,
	tlsCustomFetch,
	WarpHopEngine,
} from "../extensions/warp-hop.ts";

test("normalizeWireguardProfile splits comma-joined wgcf fields and pins IPv6 interface", () => {
	const raw = [
		"[Interface]",
		"PrivateKey = secret",
		"Address = 172.16.0.2/32, 2606:4700:110:811b::1/128",
		"DNS = 1.1.1.1, 1.0.0.1, 2606:4700:4700::1111, 2606:4700:4700::1001",
		"MTU = 1280",
		"[Peer]",
		"PublicKey = pub",
		"AllowedIPs = 0.0.0.0/0, ::/0",
		"Endpoint = engage.cloudflareclient.com:2408",
	].join("\n");
	const norm = normalizeWireguardProfile(raw);
	assert.equal(norm.includes("172.16.0.2"), false);
	assert.equal(norm.includes("0.0.0.0/0"), false);
	assert.ok(norm.includes("Address = 2606:4700:110:811b::1/128"));
	assert.ok(norm.includes("DNS = 2606:4700:4700::1111\nDNS = 2606:4700:4700::1001"));
	assert.ok(norm.includes("AllowedIPs = ::/0"));
	assert.ok(norm.includes("Endpoint = engage.cloudflareclient.com:2408"));
});

test("expandIPv6 and sameBlock compare IPv6 /64 (incl. compressed forms) and IPv4 /24", () => {
	assert.deepEqual(expandIPv6("2606:4700:110::1")?.slice(0, 4), [
		"2606",
		"4700",
		"0110",
		"0000",
	]);
	// Compressed vs uncompressed in the same /64 block → true
	assert.equal(
		sameBlock("2606:4700:110::1", "2606:4700:0110:0000:abcd:1234:5678:9999"),
		true,
	);
	// Different /64 hextet → false
	assert.equal(
		sameBlock("2606:4700:110:1::a", "2606:4700:110:2::a"),
		false,
	);
	// IPv4 /24
	assert.equal(sameBlock("104.28.14.12", "104.28.14.200"), true);
	assert.equal(sameBlock("104.28.14.12", "104.28.15.12"), false);
	assert.equal(sameBlock(null, "104.28.14.12"), false);
});

test("extractFileFromTarGz unpacks a single file from a USTAR tar.gz archive", () => {
	const payload = Buffer.from("#!/bin/sh\necho wireproxy\n", "utf8");
	const header = Buffer.alloc(512, 0);
	header.write("bin/wireproxy", 0, "utf8");
	header.write("0000755\0", 100, "utf8");
	header.write(`${payload.length.toString(8).padStart(11, "0")}\0`, 124, "utf8");
	header.write("0", 156, "utf8"); // regular file
	header.write("ustar\0", 257, "utf8");
	// Checksum field treated as spaces before summing
	header.fill(0x20, 148, 156);
	let sum = 0;
	for (const b of header) sum += b;
	header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");

	const pad = Buffer.alloc((512 - (payload.length % 512)) % 512, 0);
	const eof = Buffer.alloc(1024, 0);
	const tarGz = zlib.gzipSync(Buffer.concat([header, payload, pad, eof]));

	const extracted = extractFileFromTarGz(tarGz, "wireproxy");
	assert.deepEqual(extracted, payload);
	assert.throws(() => extractFileFromTarGz(tarGz, "nonexistent"));
});

test("WarpHopEngine: start, fresh /64 hop, cooldown guard, and account backup restore on failure", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-test-"));
	try {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });

		let clock = 1_000_000;
		let regCounter = 0;
		let spawned = 0;
		let failNextRegister = false;
		const ips = [
			"2606:4700:110:1::10", // initial start
			"2606:4700:110:1::99", // hop attempt 1: same /64 → triggers re-register!
			"2606:4700:110:2::10", // hop attempt 2: fresh /64 ✓
			"2606:4700:110:2::10", // fallback restart after failed register
		];
		let ipIdx = 0;

		const engine = new WarpHopEngine({
			dataDir: dir,
			proxyPort: 43999,
			now: () => clock,
			readyPollMs: 5,
			readyTimeoutMs: 500,
			killStaleFn: async () => {},
			runCmd: async (_bin, args, cwd) => {
				if (args[0] === "register") {
					if (failNextRegister) {
						return { code: 1, stdout: "", stderr: "429 Too Many Registrations" };
					}
					regCounter++;
					fs.writeFileSync(
						path.join(cwd, "wgcf-account.toml"),
						`device_id = "dev-${regCounter}"\n`,
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				if (args[0] === "generate") {
					fs.writeFileSync(
						path.join(cwd, "wgcf-profile.conf"),
						"[Interface]\nPrivateKey = dummy\n",
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
			spawnDaemon: () => {
				spawned++;
				const fake = new EventEmitter() as any;
				fake.pid = 12345;
				fake.kill = () => fake.emit("exit", 0);
				return fake;
			},
			traceFn: async () => {
				// Nothing to adopt before our first spawn: the port is dark.
				if (spawned === 0) return null;
				return { ip: ips[Math.min(ipIdx++, ips.length - 1)]!, warp: "on" };
			},
		});

		assert.equal(await engine.ensureStarted(), true);
		assert.equal(engine.getStatus().running, true);
		assert.equal(engine.getStatus().lastIp, "2606:4700:110:1::10");

		// Hop: attempt 1 gets same /64 (:1::99), attempt 2 gets fresh /64 (:2::10)
		const hop1 = await engine.hop();
		assert.equal(hop1.ok, true);
		assert.equal(hop1.samePrefix, false);
		assert.equal(hop1.ip, "2606:4700:110:2::10");
		assert.equal(regCounter, 3); // 1 initial + 2 during hop

		// Cooldown guard blocks immediate non-forced hop
		clock += 10_000;
		const cooled = await engine.hop();
		assert.equal(cooled.ok, false);
		assert.match(cooled.error ?? "", /cooldown/);

		// Failed registration restores wgcf-account.toml from backup and brings tunnel back up
		clock += 50_000;
		const savedBeforeFail = fs.readFileSync(
			path.join(dir, "wgcf-account.toml"),
			"utf8",
		);
		failNextRegister = true;
		const failedHop = await engine.hop();
		assert.equal(failedHop.ok, false);
		assert.equal(
			fs.readFileSync(path.join(dir, "wgcf-account.toml"), "utf8"),
			savedBeforeFail,
		);
		assert.equal(engine.getStatus().running, true);

		await engine.stop();
		assert.equal(engine.getStatus().running, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: cold hop starts the tunnel and force bypasses the manual cooldown", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-cold-"));
	try {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });

		let clock = 1_000_000;
		let regCounter = 0;
		const ips = ["2606:4700:110:10::1", "2606:4700:110:20::1"];
		let ipIdx = 0;
		const engine = new WarpHopEngine({
			dataDir: dir,
			proxyPort: 43998,
			now: () => clock,
			readyPollMs: 5,
			readyTimeoutMs: 500,
			killStaleFn: async () => {},
			runCmd: async (_bin, args, cwd) => {
				if (args[0] === "register") {
					regCounter++;
					fs.writeFileSync(
						path.join(cwd, "wgcf-account.toml"),
						`device_id = "cold-${regCounter}"\n`,
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				if (args[0] === "generate") {
					fs.writeFileSync(
						path.join(cwd, "wgcf-profile.conf"),
						"[Interface]\nPrivateKey = dummy\n",
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
			spawnDaemon: () => {
				const fake = new EventEmitter() as any;
				fake.pid = 22222;
				fake.kill = () => fake.emit("exit", 0);
				return fake;
			},
			traceFn: async () => ({
				ip: ips[Math.min(ipIdx++, ips.length - 1)]!,
				warp: "on",
			}),
		});

		// No ensureStarted(): the reactive 429 path calls hop() directly.
		const first = await engine.hop({ force: true });
		assert.equal(first.ok, true);
		assert.equal(first.samePrefix, false);
		assert.equal(engine.getStatus().running, true);
		assert.equal(engine.getStatus().lastIp, ips[0]);

		// The manual 45 s cooldown still applies to a normal hop...
		clock += 1_000;
		const cooled = await engine.hop();
		assert.equal(cooled.ok, false);
		assert.match(cooled.error ?? "", /cooldown/);

		// ...but the automatic recovery path forces a fresh /64 immediately.
		const forced = await engine.hop({ force: true });
		assert.equal(forced.ok, true);
		assert.equal(forced.samePrefix, false);
		assert.equal(forced.ip, ips[1]);
		assert.equal(regCounter, 2);

		await engine.stop();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: a spent /64 is marked per UTC day, persisted, and skipped by hops", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-burnt-"));
	try {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });

		let clock = 1_700_000_000_000;
		let regCounter = 0;
		const ips = [
			"2606:4700:110:1::10", // start
			"2606:4700:110:2::10", // first hop: fresh
			"2606:4700:110:3::10", // spent in the second engine: must be skipped
			"2606:4700:110:4::10", // fresh after re-registering
		];
		let ipIdx = 0;
		let spawned = 0;
		const makeEngine = () =>
			new WarpHopEngine({
				dataDir: dir,
				proxyPort: 43997,
				now: () => clock,
				readyPollMs: 5,
				readyTimeoutMs: 500,
				killStaleFn: async () => {},
				runCmd: async (_bin, args, cwd) => {
					if (args[0] === "register") {
						regCounter++;
						fs.writeFileSync(
							path.join(cwd, "wgcf-account.toml"),
							`device_id = "burnt-${regCounter}"\n`,
						);
						return { code: 0, stdout: "ok", stderr: "" };
					}
					if (args[0] === "generate") {
						fs.writeFileSync(
							path.join(cwd, "wgcf-profile.conf"),
							"[Interface]\nPrivateKey = dummy\n",
						);
						return { code: 0, stdout: "ok", stderr: "" };
					}
					return { code: 1, stdout: "", stderr: "unexpected" };
				},
				spawnDaemon: () => {
					spawned++;
					const fake = new EventEmitter() as any;
					fake.pid = 33333;
					fake.kill = () => fake.emit("exit", 0);
					return fake;
				},
				traceFn: async () => {
					// Nothing to adopt before our first spawn: the port is dark.
					if (spawned === 0) return null;
					return { ip: ips[Math.min(ipIdx++, ips.length - 1)]!, warp: "on" };
				},
			});

		// The wall came through the tunnel on ips[0]: the request path records
		// the block it left from (markBurnt) before rotating, so no later hop
		// may land on it.
		const engine = makeEngine();
		assert.equal(await engine.ensureStarted(), true);
		engine.markBurnt(ips[0]);
		const first = await engine.hop({ force: true });
		assert.equal(first.ok, true);
		assert.equal(first.samePrefix, false);
		assert.equal(first.ip, ips[1]);
		assert.equal(engine.isBurnt(ips[0]), true);
		assert.equal(engine.isBurnt(ips[1]), false);

		// The mark survives a restart of the engine (same data dir).
		const restarted = makeEngine();
		assert.equal(restarted.isBurnt(ips[0]), true);

		// A hop never lands on a spent block: ips[2] is marked spent, so the
		// first trace is re-registered and the second one (ips[3]) is taken.
		restarted.markBurnt(ips[2]);
		const skipped = await restarted.hop({ force: true });
		assert.equal(skipped.ok, true);
		assert.equal(skipped.samePrefix, false);
		assert.equal(skipped.ip, ips[3]);
		assert.equal(regCounter >= 3, true);

		// The mark is for the UTC day only: the next day the block is fresh again.
		clock += 86_400_000;
		assert.equal(restarted.isBurnt(ips[2]), false);

		await engine.stop();
		await restarted.stop();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: hop survives a slow tunnel by respawning once instead of discarding the fresh /64", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-slow-"));
	try {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });

		let clock = 2_000_000;
		let regCounter = 0;
		let spawnCount = 0;
		const logs: string[] = [];
		const engine = new WarpHopEngine({
			dataDir: dir,
			proxyPort: 43999,
			now: () => clock,
			readyPollMs: 5,
			readyTimeoutMs: 1_000,
			killStaleFn: async () => {},
			onLog: (level, message) => logs.push(`${level}: ${message}`),
			runCmd: async (_bin, args, cwd) => {
				if (args[0] === "register") {
					regCounter++;
					fs.writeFileSync(
						path.join(cwd, "wgcf-account.toml"),
						`device_id = "slow-${regCounter}"\n`,
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				if (args[0] === "generate") {
					fs.writeFileSync(
						path.join(cwd, "wgcf-profile.conf"),
						"[Interface]\nPrivateKey = dummy\n",
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
			spawnDaemon: () => {
				spawnCount++;
				// Minimal stand-in: the engine only touches pid, kill and the
				// exit event, so the structural cast is safe here.
				const fake = new EventEmitter() as unknown as ChildProcess;
				fake.pid = 30000 + spawnCount;
				fake.kill = () => fake.emit("exit", 0);
				return fake;
			},
			// First spawn: the WireGuard handshake is slow — every trace fails
			// and the fake clock advances past the readiness window. After the
			// respawn the tunnel answers immediately.
			traceFn: async () => {
				clock += 200;
				if (spawnCount === 1) return null;
				return { ip: "2606:4700:110:30::7", warp: "on" };
			},
		});

		const hop = await engine.hop({ force: true });
		assert.equal(hop.ok, true, `hop should succeed after respawn: ${hop.error}`);
		assert.equal(hop.ip, "2606:4700:110:30::7");
		assert.equal(hop.samePrefix, false);
		assert.equal(regCounter, 1, "registration must not be redone for the retry");
		assert.equal(spawnCount, 2, "exactly one respawn within the same attempt");
		assert.ok(logs.some((l) => l.includes("retrying spawn")), "retry must be logged");
		assert.equal(engine.getStatus().running, true);
		assert.equal(engine.getStatus().lastIp, "2606:4700:110:30::7");

		await engine.stop();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: adopted tunnel from another process reports running", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-adopt-"));
	try {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });

		let spawned = 0;
		let adoptUp = true;
		const engine = new WarpHopEngine({
			dataDir: dir,
			proxyPort: 43999,
			readyPollMs: 5,
			readyTimeoutMs: 500,
			killStaleFn: async () => {},
			spawnDaemon: () => {
				spawned++;
				const fake = new EventEmitter() as unknown as ChildProcess;
				fake.pid = 41000 + spawned;
				fake.kill = () => fake.emit("exit", 0);
				return fake;
			},
			traceFn: async () =>
				adoptUp ? { ip: "2606:4700:110:40::5", warp: "on" } : null,
		});

		assert.equal(await engine.ensureStarted(), true);
		assert.equal(spawned, 0, "adoption must not spawn a competing daemon");
		assert.equal(engine.getStatus().running, true);
		assert.equal(engine.getStatus().pid, null);
		assert.equal(engine.getStatus().lastIp, "2606:4700:110:40::5");

		// Shared daemon still answering: revalidation keeps it running.
		await engine.refreshAdopted();
		assert.equal(engine.getStatus().running, true);

		// Foreign owner stops the daemon: revalidation clears adopted state.
		adoptUp = false;
		await engine.refreshAdopted();
		assert.equal(engine.getStatus().running, false);

		await engine.stop();
		assert.equal(engine.getStatus().running, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: cold start respawns once when the first readiness window expires", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-cold-"));
	try {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });

		let clock = 3_000_000;
		let regCounter = 0;
		let spawnCount = 0;
		const logs: string[] = [];
		const engine = new WarpHopEngine({
			dataDir: dir,
			proxyPort: 43999,
			now: () => clock,
			readyPollMs: 5,
			readyTimeoutMs: 1_000,
			killStaleFn: async () => {},
			onLog: (level, message) => logs.push(`${level}: ${message}`),
			runCmd: async (_bin, args, cwd) => {
				if (args[0] === "register") {
					regCounter++;
					fs.writeFileSync(
						path.join(cwd, "wgcf-account.toml"),
						`device_id = "cold-${regCounter}"\n`,
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				if (args[0] === "generate") {
					fs.writeFileSync(
						path.join(cwd, "wgcf-profile.conf"),
						"[Interface]\nPrivateKey = dummy\n",
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
			spawnDaemon: () => {
				spawnCount++;
				const fake = new EventEmitter() as unknown as ChildProcess;
				fake.pid = 42000 + spawnCount;
				fake.kill = () => fake.emit("exit", 0);
				return fake;
			},
			traceFn: async () => {
				clock += 200;
				// Dark before spawn (adopt check) and during the first spawn's
				// readiness window; answers only after the respawn.
				if (spawnCount < 2) return null;
				return { ip: "2606:4700:110:50::9", warp: "on" };
			},
		});

		assert.equal(await engine.ensureStarted(), true);
		assert.equal(regCounter, 1, "registration must not be redone for the retry");
		assert.equal(spawnCount, 2, "exactly one respawn on cold start");
		assert.ok(logs.some((l) => l.includes("retrying spawn")), "retry must be logged");
		assert.equal(engine.getStatus().running, true);
		assert.equal(engine.getStatus().lastIp, "2606:4700:110:50::9");

		await engine.stop();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: stop() during startup prevents the readiness respawn", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-stopstart-"));
	try {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });

		let clock = 4_000_000;
		let spawnCount = 0;
		const engine = new WarpHopEngine({
			dataDir: dir,
			proxyPort: 43999,
			now: () => clock,
			readyPollMs: 5,
			readyTimeoutMs: 1_000,
			killStaleFn: async () => {},
			runCmd: async (_bin, args, cwd) => {
				if (args[0] === "register") {
					fs.writeFileSync(
						path.join(cwd, "wgcf-account.toml"),
						'device_id = "stopstart"\n',
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				if (args[0] === "generate") {
					fs.writeFileSync(
						path.join(cwd, "wgcf-profile.conf"),
						"[Interface]\nPrivateKey = dummy\n",
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
			spawnDaemon: () => {
				spawnCount++;
				const fake = new EventEmitter() as unknown as ChildProcess;
				fake.pid = 43000 + spawnCount;
				fake.kill = () => fake.emit("exit", 0);
				return fake;
			},
			traceFn: async () => {
				clock += 200;
				return null;
			},
		});

		const started = engine.ensureStarted();
		for (let i = 0; i < 200 && spawnCount === 0; i++) {
			await new Promise((r) => setTimeout(r, 1));
		}
		assert.equal(spawnCount, 1, "startup should have spawned once");
		await engine.stop();
		assert.equal(await started, false);
		assert.equal(spawnCount, 1, "cancelled startup must not respawn");
		assert.equal(engine.getStatus().running, false);
		assert.match(engine.getStatus().lastError ?? "", /cancelled/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: hop fails cleanly when the tunnel never becomes ready", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-dead-"));
	try {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });

		let clock = 3_000_000;
		const engine = new WarpHopEngine({
			dataDir: dir,
			proxyPort: 44001,
			now: () => clock,
			readyPollMs: 5,
			readyTimeoutMs: 1_000,
			killStaleFn: async () => {},
			runCmd: async (_bin, args, cwd) => {
				if (args[0] === "register") {
					fs.writeFileSync(path.join(cwd, "wgcf-account.toml"), 'device_id = "x"\n');
					return { code: 0, stdout: "ok", stderr: "" };
				}
				if (args[0] === "generate") {
					fs.writeFileSync(path.join(cwd, "wgcf-profile.conf"), "[Interface]\nPrivateKey = dummy\n");
					return { code: 0, stdout: "ok", stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
			spawnDaemon: () => {
				// Minimal stand-in: the engine only touches pid, kill and the
				// exit event, so the structural cast is safe here.
				const fake = new EventEmitter() as unknown as ChildProcess;
				fake.pid = 31000;
				fake.kill = () => fake.emit("exit", 0);
				return fake;
			},
			traceFn: async () => {
				clock += 200;
				return null;
			},
		});

		const hop = await engine.hop({ force: true });
		assert.equal(hop.ok, false);
		assert.match(hop.error ?? "", /tunnel not ready after hop/);
		// Both windows failed and the best-effort restart could not come up either.
		assert.equal(engine.getStatus().running, false);
		assert.equal(engine.getStatus().lastError, "tunnel not ready after hop");

		await engine.stop();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: stop() during registration prevents any spawn on start and hop", async () => {
	const makeEngine = (
		dir: string,
		counters: { spawns: number; registers: number },
		gatedRegister: number,
		gate: Promise<void>,
		entered: () => void,
	) => {
		const binDir = path.join(dir, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const ext = process.platform === "win32" ? ".exe" : "";
		fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
		fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });
		return new WarpHopEngine({
			dataDir: dir,
			proxyPort: 43999,
			readyPollMs: 5,
			readyTimeoutMs: 2_000,
			killStaleFn: async () => {},
			runCmd: async (_bin, args, cwd) => {
				if (args[0] === "register") {
					counters.registers++;
					if (counters.registers === gatedRegister) {
						entered();
						await gate;
					}
					fs.writeFileSync(
						path.join(cwd, "wgcf-account.toml"),
						`device_id = "dev-${counters.registers}"\n`,
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				if (args[0] === "generate") {
					fs.writeFileSync(
						path.join(cwd, "wgcf-profile.conf"),
						"[Interface]\nPrivateKey = dummy\n",
					);
					return { code: 0, stdout: "ok", stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
			spawnDaemon: () => {
				counters.spawns++;
				const fake = new EventEmitter() as unknown as ChildProcess;
				fake.pid = 43000 + counters.spawns;
				fake.kill = () => fake.emit("exit", 0);
				return fake;
			},
			traceFn: async () =>
				counters.spawns === 0
					? null
					: { ip: "2606:4700:110:60::3", warp: "on" },
		});
	};

	// Start cancelled while registering: no daemon is ever spawned.
	const dirA = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-stopstart-"));
	try {
		const counters = { spawns: 0, registers: 0 };
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const engine = makeEngine(dirA, counters, 1, gate.promise, () =>
			entered.resolve(),
		);
		const started = engine.ensureStarted();
		await entered.promise;
		await engine.stop();
		gate.resolve();
		assert.equal(await started, false);
		assert.equal(counters.spawns, 0, "cancelled startup must not spawn wireproxy");
		assert.equal(engine.getStatus().running, false);
	} finally {
		fs.rmSync(dirA, { recursive: true, force: true });
	}

	// Hop cancelled while re-registering: the initial daemon is the only spawn.
	const dirB = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-stophop-"));
	try {
		const counters = { spawns: 0, registers: 0 };
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const engine = makeEngine(dirB, counters, 2, gate.promise, () =>
			entered.resolve(),
		);
		assert.equal(await engine.ensureStarted(), true);
		assert.equal(counters.spawns, 1);
		const hopping = engine.hop({ force: true });
		await entered.promise;
		await engine.stop();
		gate.resolve();
		const res = await hopping;
		assert.equal(res.ok, false);
		assert.match(res.error ?? "", /cancelled/);
		assert.equal(counters.spawns, 1, "cancelled hop must not spawn a new daemon");
		assert.equal(engine.getStatus().running, false);
	} finally {
		fs.rmSync(dirB, { recursive: true, force: true });
	}
});



test("HTTP CONNECT tunnel rejects cleanly on non-200 proxy status", async () => {
	const { openProxyTlsTunnel } = await import("../extensions/warp-hop.ts");
	const server = http.createServer();
	server.on("connect", (_req, clientSocket: net.Socket) => {
		clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		clientSocket.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;
	try {
		await assert.rejects(
			() =>
				openProxyTlsTunnel({
					proxyUrl: `http://127.0.0.1:${port}`,
					targetHost: "opencode.ai",
					targetPort: 443,
					timeoutMs: 2_000,
				}),
			/Proxy CONNECT failed with HTTP 502/,
		);
	} finally {
		server.close();
	}
});

function raceEngine(dir: string, counters: { registers: number; spawns: number }, gate: Promise<void>) {
	const binDir = path.join(dir, "bin");
	fs.mkdirSync(binDir, { recursive: true });
	const ext = process.platform === "win32" ? ".exe" : "";
	fs.writeFileSync(path.join(binDir, `wgcf${ext}`), "stub", { mode: 0o755 });
	fs.writeFileSync(path.join(binDir, `wireproxy${ext}`), "stub", { mode: 0o755 });
	return new WarpHopEngine({
		dataDir: dir,
		proxyPort: 44999,
		readyPollMs: 5,
		readyTimeoutMs: 2_000,
		killStaleFn: async () => {},
		runCmd: async (_bin, args, cwd) => {
			if (args[0] === "register") {
				counters.registers++;
				await gate;
				fs.writeFileSync(
					path.join(cwd, "wgcf-account.toml"),
					`device_id = "dev-${counters.registers}"\n`,
				);
				return { code: 0, stdout: "ok", stderr: "" };
			}
			if (args[0] === "generate") {
				fs.writeFileSync(
					path.join(cwd, "wgcf-profile.conf"),
					"[Interface]\nPrivateKey = dummy\n",
				);
				return { code: 0, stdout: "ok", stderr: "" };
			}
			return { code: 1, stdout: "", stderr: "unexpected" };
		},
		spawnDaemon: () => {
			counters.spawns++;
			const fake = new EventEmitter() as any;
			fake.pid = 12345;
			fake.kill = () => fake.emit("exit", 0);
			return fake;
		},
		traceFn: async () => {
			// Nothing to adopt before our first spawn: the port is dark.
			if (counters.spawns === 0) return null;
			return {
				ip: `2606:4700:110:${counters.registers}::10`,
				warp: "on",
			};
		},
	});
}

test("WarpHopEngine: ensureStarted joins an in-flight hop instead of re-registering", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-race-"));
	try {
		const counters = { registers: 0, spawns: 0 };
		const gate = Promise.withResolvers<void>();
		const release = gate.resolve;
		const engine = raceEngine(dir, counters, gate.promise);

		const hop = engine.hop({ force: true });
		await new Promise((r) => setImmediate(r)); // register is now in flight
		const started = engine.ensureStarted();
		await new Promise((r) => setImmediate(r));
		// Ordering proof: no second account may register while the gate holds.
		assert.equal(counters.registers, 1, "registration must wait behind the gate");
		release();

		const [hopResult, startResult] = await Promise.all([hop, started]);
		assert.equal(hopResult.ok, true);
		assert.equal(startResult, true);
		assert.equal(counters.registers, 1, "a concurrent start must not register a second account");
		assert.equal(counters.spawns, 1, "a concurrent start must not spawn a second wireproxy");
		assert.equal(engine.getStatus().running, true);
		await engine.stop();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("WarpHopEngine: a hop waits for an in-flight start before replacing the account", async () => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "bansos-warp-race2-"));
	try {
		const counters = { registers: 0, spawns: 0 };
		const gate = Promise.withResolvers<void>();
		const release = gate.resolve;
		const engine = raceEngine(dir, counters, gate.promise);

		const start = engine.ensureStarted();
		await new Promise((r) => setImmediate(r));
		const hop = engine.hop({ force: true });
		await new Promise((r) => setImmediate(r));
		// Ordering proof: the queued hop must not register while the gate holds.
		assert.equal(counters.registers, 1, "hop registration must wait behind the gate");
		release();

		const [startResult, hopResult] = await Promise.all([start, hop]);
		assert.equal(startResult, true);
		assert.equal(hopResult.ok, true);
		assert.equal(counters.registers, 2, "the hop registers once, after the start completes");
		assert.equal(engine.getStatus().running, true);
		await engine.stop();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
test("issue #21: pre-aborted tlsCustomFetch rejects instead of uncaught-crashing the host", async () => {
	const ac = new AbortController();
	ac.abort(new Error("client disconnected"));
	let uncaught: Error | null = null;
	const onUncaught = (e: Error) => {
		uncaught = e;
	};
	process.on("uncaughtException", onUncaught);
	try {
		await assert.rejects(
			tlsCustomFetch("https://opencode.ai/zen/v1/models", { signal: ac.signal }),
			/client disconnected|Aborted/,
		);
		// Give the destroyed request a couple of ticks to emit its error: with
		// the listener attached this rejects our promise; without it Bun turns
		// it into an uncaughtException that kills the whole omp host.
		await new Promise((r) => setImmediate(r));
		await new Promise((r) => setImmediate(r));
	} finally {
		process.off("uncaughtException", onUncaught);
	}
	assert.equal(uncaught, null);
});
