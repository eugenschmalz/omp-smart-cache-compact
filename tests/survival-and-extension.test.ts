import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { appendEventRecord, readRecentEvents, summarizeAuditEvents } from "../src/audit.js";
import { createSmartCacheCompactExtension } from "../src/index.js";
import { isWarmCacheHit, loadStatsStore, scanHistoricalSessionPauses } from "../src/store.js";
import {
	computeBreakevenProb,
	computeEffectiveTtlMin,
	evaluateCompactionDecision,
	fitAntitonicSurvival,
	utcBucketOf,
} from "../src/survival.js";
import {
	type CachePauseSample,
	DEFAULT_SMART_COMPACT_CONFIG,
	type OmpCompactOptions,
	type OmpExtensionAPI,
	type OmpExtensionContext,
} from "../src/types.js";

function makeSample(gapMin: number, hit: boolean, utcHour = 20, ts = 1_700_000_000_000): CachePauseSample {
	return { gapMin, hit, utcHour, ts };
}

describe("survival & breakeven math engine", () => {
	test("maps UTC hours into 4 six-hour cloud-load buckets", () => {
		expect(utcBucketOf(0)).toBe("utc_00_05");
		expect(utcBucketOf(5)).toBe("utc_00_05");
		expect(utcBucketOf(6)).toBe("utc_06_11");
		expect(utcBucketOf(14)).toBe("utc_12_17");
		expect(utcBucketOf(22)).toBe("utc_18_23");
	});

	test("PAVA isotonic regression resists single early glitch miss surrounded by warm hits", () => {
		const samples: CachePauseSample[] = [
			makeSample(5, true),
			makeSample(10, true),
			makeSample(15, true),
			makeSample(17, false), // single anomalous load-balancer miss
			makeSample(20, true),
			makeSample(27, true),
			makeSample(35, true),
			makeSample(55, true),
			makeSample(90, false),
			makeSample(110, false),
		];
		const knots = fitAntitonicSurvival(samples);
		// Monotonically non-increasing across all knots
		for (let i = 1; i < knots.length; i++) {
			expect(knots[i - 1]!.survivalProb).toBeGreaterThanOrEqual(knots[i]!.survivalProb);
		}
		const ttlMin = computeEffectiveTtlMin(samples, 2, 150_000, DEFAULT_SMART_COMPACT_CONFIG);
		// Must NOT collapse to 17 minutes; should land between 55m and 90m.
		expect(ttlMin).toBeGreaterThan(55);
		expect(ttlMin).toBeLessThan(90);
	});

	test("separates short-TTL vs medium-TTL providers without hardcoded provider rules", () => {
		const shortProv = [
			makeSample(3, true),
			makeSample(8, true),
			makeSample(11, false),
			makeSample(13, true),
			makeSample(16, false),
			makeSample(17, false),
			makeSample(45, false),
		];
		const mediumProv = [
			makeSample(5, true),
			makeSample(15, true),
			makeSample(25, true),
			makeSample(30, true),
			makeSample(40, false),
			makeSample(45, true),
			makeSample(50, false),
			makeSample(65, false),
		];
		const shortTtl = computeEffectiveTtlMin(shortProv, 20, 150_000, DEFAULT_SMART_COMPACT_CONFIG);
		const medTtl = computeEffectiveTtlMin(mediumProv, 20, 150_000, DEFAULT_SMART_COMPACT_CONFIG);
		expect(shortTtl).toBeLessThan(18);
		expect(medTtl).toBeGreaterThan(30);
		expect(medTtl).toBeLessThan(48);
	});

	test("adapts TTL by UTC time-of-day window when off-peak holds cache longer than US peak", () => {
		const samples: CachePauseSample[] = [];
		// Off-peak UTC 06..11: warm up to 90m, misses at 120m
		for (let i = 0; i < 8; i++) {
			samples.push(makeSample(45 + i, true, 8, 1_000 + i));
			samples.push(makeSample(85 + i, true, 9, 2_000 + i));
			samples.push(makeSample(125 + i, false, 10, 3_000 + i));
		}
		// Peak UTC 18..23: warm at 20m, misses at 35m+
		for (let i = 0; i < 8; i++) {
			samples.push(makeSample(18 + i, true, 20, 4_000 + i));
			samples.push(makeSample(35 + i, false, 21, 5_000 + i));
			samples.push(makeSample(50 + i, false, 22, 6_000 + i));
		}
		const offPeakTtl = computeEffectiveTtlMin(samples, 9, 150_000, DEFAULT_SMART_COMPACT_CONFIG);
		const peakTtl = computeEffectiveTtlMin(samples, 21, 150_000, DEFAULT_SMART_COMPACT_CONFIG);
		expect(offPeakTtl).toBeGreaterThan(peakTtl + 25);
	});

	test("dynamic breakeven compacts thicker 240k contexts earlier than 105k contexts", () => {
		const p105 = computeBreakevenProb(105_000, DEFAULT_SMART_COMPACT_CONFIG);
		const p240 = computeBreakevenProb(240_000, DEFAULT_SMART_COMPACT_CONFIG);
		expect(p240).toBeGreaterThan(p105);

		const samples = [
			makeSample(10, true),
			makeSample(25, true),
			makeSample(35, true),
			makeSample(42, false),
			makeSample(48, true),
			makeSample(55, false),
			makeSample(70, false),
		];
		const ttl105 = computeEffectiveTtlMin(samples, 15, 105_000, DEFAULT_SMART_COMPACT_CONFIG);
		const ttl240 = computeEffectiveTtlMin(samples, 15, 240_000, DEFAULT_SMART_COMPACT_CONFIG);
		expect(ttl240).toBeLessThanOrEqual(ttl105);
	});

	test("unknown brand-new provider falls back smoothly to prior default TTL (~15m)", () => {
		const decisionWarm = evaluateCompactionDecision({
			provider: "brand-new-cloud",
			previousProvider: "brand-new-cloud",
			contextTokens: 150_000,
			gapMin: 6,
			utcHour: 12,
			alreadyCompactedSinceLastTurn: false,
			providerSamples: [],
			config: DEFAULT_SMART_COMPACT_CONFIG,
		});
		expect(decisionWarm.shouldCompact).toBe(false);

		const decisionCold = evaluateCompactionDecision({
			provider: "brand-new-cloud",
			previousProvider: "brand-new-cloud",
			contextTokens: 150_000,
			gapMin: 22,
			utcHour: 12,
			alreadyCompactedSinceLastTurn: false,
			providerSamples: [],
			config: DEFAULT_SMART_COMPACT_CONFIG,
		});
		expect(decisionCold.shouldCompact).toBe(true);
		expect(decisionCold.reason).toBe("survival_below_breakeven");
	});
});

describe("store validation & OMP extension runtime", () => {
	test("isWarmCacheHit rejects tiny partial prefix hits (<10k or <25%)", () => {
		expect(isWarmCacheHit(97_648, 9_984)).toBe(false);
		expect(isWarmCacheHit(2_500, 120_000)).toBe(true);
	});

	test("recovers gracefully from corrupted stats JSON and bootstraps historical jsonl", () => {
		const dir = mkdtempSync(join(tmpdir(), "smart-cache-test-"));
		try {
			const badStats = join(dir, "bad.json");
			writeFileSync(badStats, "{broken-json", "utf8");
			const warnings: string[] = [];
			const loaded = loadStatsStore(badStats, w => warnings.push(w));
			expect(loaded.schemaVersion).toBe(1);
			expect(warnings.length).toBe(1);

			const sessDir = join(dir, "sessions", "proj");
			const f = join(dir, "sessions.jsonl");
			const lines = [
				JSON.stringify({
					type: "message",
					id: "m1",
					timestamp: "2026-12-19T10:00:00.000Z",
					message: {
						role: "assistant",
						provider: "provider-a",
						model: "m-1",
						usage: { input: 30_000, cacheRead: 0, output: 500 },
					},
				}),
				JSON.stringify({
					type: "message",
					id: "m2",
					timestamp: "2026-12-19T10:20:00.000Z",
					message: {
						role: "assistant",
						provider: "provider-a",
						model: "m-1",
						usage: { input: 1_500, cacheRead: 30_000, output: 400 },
					},
				}),
			];
			writeFileSync(f, `${lines.join("\n")}\n`, "utf8");
			const scanned = scanHistoricalSessionPauses(dir, 50);
			expect(scanned["provider-a"]?.length).toBe(1);
			expect(scanned["provider-a"]?.[0]?.hit).toBe(true);
			expect(scanned["provider-a"]?.[0]?.gapMin).toBe(20);
			void sessDir;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("hydrates on resume, skips slash commands/subagents, compacts on cold pause & provider switch, and survives compact failure", async () => {
		const dir = mkdtempSync(join(tmpdir(), "smart-cache-ext-"));
		try {
			const statsPath = join(dir, "stats.json");
			const eventsPath = join(dir, "events.jsonl");
			let clockMs = Date.parse("2026-12-20T10:00:00.000Z");
			const handlers = new Map<string, (ev: unknown, ctx: OmpExtensionContext) => unknown>();
			let cmdHandler: ((args: string, ctx: OmpExtensionContext) => unknown) | undefined;
			const sentMessages: Array<{ customType: string; content: string; excludeFromContext?: boolean }> = [];

			const pi: OmpExtensionAPI = {
				on(event, handler) {
					handlers.set(event, handler);
				},
				registerCommand(name, opts) {
					if (name === "cache-ttl") cmdHandler = opts.handler;
				},
				sendMessage(payload) {
					sentMessages.push({
						customType: payload.customType,
						content: payload.content,
						excludeFromContext: payload.excludeFromContext,
					});
				},
			};

			const ext = createSmartCacheCompactExtension({
				statsPath,
				eventsPath,
				sessionsDir: join(dir, "empty-sessions"),
				now: () => clockMs,
			});
			ext(pi);

			let compactCalls = 0;
			let shouldFailCompact = false;
			const makeCtx = (
				provider: string,
				tokens: number,
				kind: "main" | "sub" = "main",
			): OmpExtensionContext => ({
				hasUI: true,
				ui: { notify() {} },
				agent: { kind },
				model: { provider, id: "flagship-1" },
				sessionManager: {
					getSessionId: () => "sess-1",
					getBranch: () => [
						{
							type: "message",
							id: "prev-1",
							timestamp: "2026-12-20T10:00:00.000Z",
							message: {
								role: "assistant",
								provider: "prov-fast",
								model: "flagship-1",
								usage: { input: 5_000, cacheRead: 135_000, output: 1_000 },
							},
						},
					],
				},
				getContextUsage: () => ({ tokens }),
				isIdle: () => true,
				compact(opts?: string | OmpCompactOptions) {
					compactCalls += 1;
					const o = opts as OmpCompactOptions;
					if (shouldFailCompact) {
						o.onError?.(new Error("synthetic failure"));
						return;
					}
					o.onComplete?.();
				},
			});

			const inputHandler = handlers.get("input")!;
			// 1. Slash command after 45m idle must NOT trigger compaction
			clockMs += 45 * 60_000;
			await inputHandler({ text: "/cache-ttl", source: "interactive" }, makeCtx("prov-fast", 141_000));
			expect(compactCalls).toBe(0);

			// 2. Subagent must NOT trigger compaction
			await inputHandler({ text: "do slice", source: "interactive" }, makeCtx("prov-fast", 141_000, "sub"));
			expect(compactCalls).toBe(0);

			// 3. Compact failure must NOT throw or block prompt, and must reset compacted flag
			shouldFailCompact = true;
			await inputHandler({ text: "hello after pause", source: "interactive" }, makeCtx("prov-fast", 141_000));
			expect(compactCalls).toBe(1);

			// 4. Retry succeeds and compacts once; immediate second prompt does not double-compact
			shouldFailCompact = false;
			await inputHandler({ text: "hello retry", source: "interactive" }, makeCtx("prov-fast", 141_000));
			expect(compactCalls).toBe(2);
			await inputHandler({ text: "second message right away", source: "interactive" }, makeCtx("prov-fast", 55_000));
			expect(compactCalls).toBe(2);

			// 5. Simulate fresh turn, then provider switch on 150k context -> triggers cold-switch snapcompact
			const msgEnd = handlers.get("message_end")!;
			msgEnd(
				{
					id: "m-live-1",
					message: {
						role: "assistant",
						provider: "prov-fast",
						model: "flagship-1",
						timestamp: clockMs,
						usage: { input: 3_000, cacheRead: 147_000, output: 1_000 },
					},
				},
				makeCtx("prov-fast", 151_000),
			);
			clockMs += 2 * 60_000; // only 2 minutes later, but switching provider!
			await inputHandler({ text: "switched model", source: "interactive" }, makeCtx("prov-other", 151_000));
			expect(compactCalls).toBe(3);

			// 6. `/cache-ttl` command executes cleanly & audit events were recorded
			await cmdHandler!("min-tokens 120k", makeCtx("prov-other", 60_000));
			const saved = loadStatsStore(statsPath);
			expect(saved.config.minContextTokens).toBe(120_000);

			const recorded = readRecentEvents(eventsPath);
			const summary = summarizeAuditEvents(recorded);
			expect(summary.totalCompacts).toBe(3);
			expect(summary.okCompacts).toBe(2);
			expect(summary.errorCompacts).toBe(1);
			expect(summary.cascadeCount).toBe(0);

			// `/cache-ttl log` renders recorded audit lines
			await cmdHandler!("log 5", makeCtx("prov-other", 60_000));
			const lastLogMsg = sentMessages[sentMessages.length - 1];
			expect(lastLogMsg?.content).toContain("Smart Cache Compact Audit Log");
			expect(lastLogMsg?.content).toContain("COMPACT OK");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("detects low-context Snapcompact cascade, deduplicates paired events, ignores high-context & self-compacts, and injects one-shot before_agent_start handoff directive", async () => {
		const dir = mkdtempSync(join(tmpdir(), "smart-cache-cascade-"));
		try {
			const statsPath = join(dir, "stats.json");
			const eventsPath = join(dir, "events.jsonl");
			let clockMs = Date.parse("2026-12-20T12:00:00.000Z");
			const handlers = new Map<string, (ev: unknown, ctx: OmpExtensionContext) => unknown>();
			let cmdHandler: ((args: string, ctx: OmpExtensionContext) => unknown) | undefined;
			const warnings: string[] = [];
			const sentMessages: Array<{ customType: string; content: string }> = [];

			const pi: OmpExtensionAPI = {
				on(event, handler) {
					handlers.set(event, handler);
				},
				registerCommand(name, opts) {
					if (name === "cache-ttl") cmdHandler = opts.handler;
				},
				sendMessage(payload) {
					sentMessages.push({ customType: payload.customType, content: payload.content });
				},
			};

			createSmartCacheCompactExtension({
				statsPath,
				eventsPath,
				sessionsDir: join(dir, "empty-sessions"),
				now: () => clockMs,
			})(pi);

			const makeCtx = (tokens: number): OmpExtensionContext => ({
				hasUI: true,
				ui: {
					notify(msg, type) {
						if (type === "warning") warnings.push(msg);
					},
				},
				agent: { kind: "main" },
				model: { provider: "antigravity-cli", id: "gemini-4-neon" },
				sessionManager: { getSessionId: () => "sess-cascade" },
				getContextUsage: () => ({ tokens }),
				isIdle: () => true,
			});

			const onSessionCompact = handlers.get("session_compact")!;
			const onAutoEnd = handlers.get("auto_compaction_end")!;
			const onMessageEnd = handlers.get("message_end")!;
			const onBeforeStart = handlers.get("before_agent_start")!;

			// 1. Paired session_compact + auto_compaction_end within 1s must count as ONE compaction
			onSessionCompact({}, makeCtx(95_000));
			clockMs += 500;
			onAutoEnd({}, makeCtx(56_000));
			expect(warnings.length).toBe(0);
			expect(onBeforeStart({}, makeCtx(56_000))).toBe(undefined);

			// 2. High-context compaction (900k -> 65k) must NOT trigger or pollute low-context cascade guard
			clockMs += 2 * 60_000;
			onMessageEnd(
				{
					id: "m-big",
					message: {
						role: "assistant",
						provider: "antigravity-cli",
						model: "gemini-4-neon",
						timestamp: clockMs,
						usage: { input: 5_000, cacheRead: 890_000, output: 5_000 },
					},
				},
				makeCtx(900_000),
			);
			onAutoEnd({}, makeCtx(65_000));
			expect(warnings.length).toBe(0);

			// 3. Second low-context auto-compaction 4m later triggers cascade alert + one-shot hook
			clockMs += 4 * 60_000;
			onAutoEnd({}, makeCtx(92_000));
			expect(warnings.length).toBe(1);
			expect(warnings[0]).toContain("Snapcompact cascade detected");
			expect(sentMessages.some(m => m.customType === "smart-cache-compact-alert")).toBe(true);

			const injected = onBeforeStart({}, makeCtx(60_000)) as
				| { message?: { customType: string; content: string; display?: boolean } }
				| undefined;
			expect(injected?.message?.customType).toBe("smart-cache-compact-cascade");
			expect(injected?.message?.content).toContain("SNAPCOMPACT CASCADE DETECTED");
			expect(injected?.message?.content).toContain("provider replay or payload size limit loop");
			expect(injected?.message?.content).not.toContain("Antigravity");
			expect(injected?.message?.content).toContain("HANDOFF.md");
			expect(injected?.message?.content).toContain("Boot Prompt");
			expect(injected?.message?.display).toBe(false);

			// 4. Subsequent before_agent_start must NOT re-inject the same alert
			expect(onBeforeStart({}, makeCtx(60_000))).toBe(undefined);

			// 5. Third compaction inside 15m cooldown must NOT spam another alert
			clockMs += 2 * 60_000;
			onAutoEnd({}, makeCtx(88_000));
			expect(warnings.length).toBe(1);

			// 6. Verify audit JSONL recorded the cascade event
			const evs = readRecentEvents(eventsPath);
			expect(evs.length).toBe(1);
			expect(evs[0]?.kind).toBe("cascade_detected");

			// 7. `/cache-ttl cascade off` persists disable toggle
			await cmdHandler!("cascade off", makeCtx(60_000));
			expect(loadStatsStore(statsPath).config.cascadeGuardEnabled).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rotates events.jsonl atomically on line and byte limits with 0600 permissions while preserving newest valid records", () => {
		const dir = mkdtempSync(join(tmpdir(), "smart-cache-rotate-"));
		try {
			const eventsPath = join(dir, "smart-cache-compact.events.jsonl");
			// Seed one corrupted line to confirm rotation drops malformed lines while keeping valid ones.
			writeFileSync(eventsPath, "not-valid-json\n", { encoding: "utf8", mode: 0o600 });

			for (let i = 1; i <= 7; i++) {
				appendEventRecord(
					eventsPath,
					{
						kind: "pre_dispatch_compact",
						ts: 1_700_000_000_000 + i * 1_000,
						iso: new Date(1_700_000_000_000 + i * 1_000).toISOString(),
						sessionId: `sess-${i}`,
						provider: "prov-rot",
						model: "model-1",
						reason: "survival_below_breakeven",
						contextTokens: 150_000,
						postCompactTokens: 55_000,
						gapMin: 30,
						effectiveTtlMin: 15,
						survivalProb: 0.25,
						breakevenProb: 0.64,
						expectedTokenSavings: 58_000,
						outcome: "ok",
					},
					undefined,
					{ maxLines: 5, keepLines: 3, maxBytes: 1_048_576 },
				);
			}

			const afterLineRotate = readRecentEvents(eventsPath, 50);
			// 1 corrupted + 5 valid -> triggers at 6th non-empty line (i=5 -> keeps 3: 3,4,5), then i=6,7 -> 5 total
			expect(afterLineRotate.length).toBe(5);
			expect(afterLineRotate[0]?.sessionId).toBe("sess-3");
			expect(afterLineRotate[afterLineRotate.length - 1]?.sessionId).toBe("sess-7");
			expect(statSync(eventsPath).mode & 0o777).toBe(0o600);

			// Now force byte-size rotation keeping at most 2 recent records under maxBytes.
			appendEventRecord(
				eventsPath,
				{
					kind: "cascade_detected",
					ts: 1_700_000_009_000,
					iso: new Date(1_700_000_009_000).toISOString(),
					sessionId: "sess-8",
					provider: "prov-rot",
					model: "model-1",
					contextTokens: 90_000,
					cascadeCount: 2,
					windowMin: 4.5,
					hookInjected: true,
				},
				undefined,
				{ maxLines: 100, keepLines: 10, maxBytes: 700 },
			);

			const afterByteRotate = readRecentEvents(eventsPath, 50);
			expect(afterByteRotate.length).toBeGreaterThanOrEqual(1);
			expect(afterByteRotate.length).toBeLessThanOrEqual(2);
			expect(afterByteRotate[afterByteRotate.length - 1]?.kind).toBe("cascade_detected");
			expect(afterByteRotate[afterByteRotate.length - 1]?.sessionId).toBe("sess-8");
			expect(statSync(eventsPath).size).toBeLessThanOrEqual(700);
			expect(statSync(eventsPath).mode & 0o777).toBe(0o600);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("scanHistoricalSessionPauses skips directory symlink loops and symlinked jsonl files", () => {
		const dir = mkdtempSync(join(tmpdir(), "smart-cache-symlink-"));
		try {
			const sessionsDir = join(dir, "sessions");
			const realSub = join(sessionsDir, "proj");
			const externalDir = join(dir, "external");
			mkdirSync(realSub, { recursive: true });
			mkdirSync(externalDir, { recursive: true });

			const makePair = (idPrefix: string, provider: string): string =>
				[
					JSON.stringify({
						type: "message",
						id: `${idPrefix}-1`,
						timestamp: "2026-12-19T10:00:00.000Z",
						message: {
							role: "assistant",
							provider,
							model: "m-1",
							usage: { input: 30_000, cacheRead: 0, output: 500 },
						},
					}),
					JSON.stringify({
						type: "message",
						id: `${idPrefix}-2`,
						timestamp: "2026-12-19T10:25:00.000Z",
						message: {
							role: "assistant",
							provider,
							model: "m-1",
							usage: { input: 1_500, cacheRead: 30_000, output: 400 },
						},
					}),
				].join("\n") + "\n";

			writeFileSync(join(realSub, "valid.jsonl"), makePair("real", "prov-real"), "utf8");
			const outsideFile = join(externalDir, "secret.jsonl");
			writeFileSync(outsideFile, makePair("ext", "prov-escaped"), "utf8");

			// Create self-loop, parent-loop, and symlinked jsonl file.
			symlinkSync(realSub, join(realSub, "loop-self"));
			symlinkSync(sessionsDir, join(realSub, "loop-parent"));
			symlinkSync(outsideFile, join(sessionsDir, "escaped.jsonl"));

			const scanned = scanHistoricalSessionPauses(sessionsDir, 50);
			expect(scanned["prov-real"]?.length).toBe(1);
			expect(scanned["prov-real"]?.[0]?.gapMin).toBe(25);
			expect(scanned["prov-escaped"]).toBe(undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
