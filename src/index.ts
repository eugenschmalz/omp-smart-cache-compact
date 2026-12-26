/**
 * omp-smart-cache-compact — Adaptive Prompt-Cache Survival & Cold-Resumption Snapcompact Extension.
 *
 * Automatically learns each LLM provider's real prompt-cache lifetime across 6-hour UTC load
 * windows (0 LLM tokens, 0 background daemons) and runs free local `snapcompact` right before
 * dispatching a user prompt whenever an idle >=100k-token session's cache survival probability
 * drops below the expected-token breakeven threshold (or after a cold provider switch).
 */

import { join } from "node:path";
import {
	appendEventRecord,
	buildCascadeHandoffDirective,
	recordAutoCompactionAndCheckCascade,
	resolveDefaultEventsPath,
} from "./audit.js";
import { formatTokensShort, registerCacheTtlCommand } from "./command.js";
import {
	isWarmCacheHit,
	loadStatsStore,
	mergeEffectiveConfig,
	recordPauseObservation,
	resolveDefaultAgentDir,
	resolveDefaultStatsPath,
	saveStatsStore,
	scanHistoricalSessionPauses,
} from "./store.js";
import { evaluateCompactionDecision } from "./survival.js";
import type {
	CachePauseSample,
	CascadeAlert,
	OmpBeforeAgentStartResult,
	OmpExtensionAPI,
	OmpExtensionContext,
	OmpInputEvent,
	PersistedStatsStore,
} from "./types.js";

export interface ExtensionRuntimeOptions {
	readonly statsPath?: string;
	readonly eventsPath?: string;
	readonly sessionsDir?: string;
	readonly autoBootstrap?: boolean;
	readonly now?: () => number;
}

interface SessionTurnState {
	lastProvider: string | null;
	lastModel: string | null;
	lastTurnTs: number | null;
	lastContextTokens: number;
	compactedSinceLastTurn: boolean;
	seenAssistantKeys: Set<string>;
	selfCompactInFlight: boolean;
	lastSelfCompactDoneTs: number | null;
	autoCompactTimestamps: number[];
	lastCascadeAlertTs: number | null;
	pendingCascadeHandoff: CascadeAlert | null;
}

const SELF_COMPACT_EVENT_GRACE_MS = 5_000;

const MIN_LIVE_CONTEXT_FOR_SAMPLE = 20_000;
const MIN_LIVE_GAP_MIN = 1.0;
const MAX_LIVE_GAP_MIN = 360.0;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function sessionKeyOf(ctx: OmpExtensionContext): string {
	const id = ctx.sessionManager?.getSessionId?.();
	if (typeof id === "string" && id.length > 0) return id;
	const file = ctx.sessionManager?.getSessionFile?.();
	if (typeof file === "string" && file.length > 0) return file;
	return "default-session";
}

function createFreshSessionState(): SessionTurnState {
	return {
		lastProvider: null,
		lastModel: null,
		lastTurnTs: null,
		lastContextTokens: 0,
		compactedSinceLastTurn: false,
		seenAssistantKeys: new Set<string>(),
		selfCompactInFlight: false,
		lastSelfCompactDoneTs: null,
		autoCompactTimestamps: [],
		lastCascadeAlertTs: null,
		pendingCascadeHandoff: null,
	};
}

/** Restore last turn metadata from persisted session branch entries (supports `omp --continue`). */
function hydrateSessionFromBranch(
	entries: readonly unknown[] | undefined,
	state: SessionTurnState,
): void {
	if (!Array.isArray(entries) || entries.length === 0) return;
	for (const raw of entries) {
		const entry = asRecord(raw);
		if (!entry) continue;
		const etype = String(entry["type"] ?? "");
		if (etype === "compaction") {
			state.compactedSinceLastTurn = true;
			const after = Number(entry["tokensAfter"] ?? 0);
			if (Number.isFinite(after) && after > 0) state.lastContextTokens = after;
			continue;
		}
		const msg = asRecord(entry["message"]) ?? (entry["role"] === "assistant" ? entry : undefined);
		if (!msg || msg["role"] !== "assistant") continue;
		const provider = typeof msg["provider"] === "string" ? msg["provider"].trim() : "";
		const model = typeof msg["model"] === "string" ? msg["model"].trim() : "";
		const usage = asRecord(msg["usage"]);
		const rawTs = entry["timestamp"] ?? msg["timestamp"];
		const tsMs =
			typeof rawTs === "number"
				? rawTs
				: typeof rawTs === "string"
					? Date.parse(rawTs)
					: Number.NaN;
		if (!provider || !usage) continue;
		const inp = Number(usage["input"] ?? 0) || 0;
		const cr = Number(usage["cacheRead"] ?? 0) || 0;
		const out = Number(usage["output"] ?? 0) || 0;
		const total = inp + cr + out;
		if (total > 0) state.lastContextTokens = total;
		state.lastProvider = provider;
		state.lastModel = model || null;
		if (Number.isFinite(tsMs) && tsMs > 0) state.lastTurnTs = tsMs;
		state.compactedSinceLastTurn = false;
		const eid = typeof entry["id"] === "string" ? entry["id"] : `${provider}:${tsMs}`;
		state.seenAssistantKeys.add(eid);
	}
}

function readLiveContextTokens(ctx: OmpExtensionContext, fallbackTokens: number): number {
	const usage = ctx.getContextUsage?.();
	const reported = usage?.tokens ?? usage?.usedTokens;
	if (typeof reported === "number" && Number.isFinite(reported) && reported > 0) {
		return reported;
	}
	return fallbackTokens;
}

/** Await `ctx.compact({ mode: "snapcompact" })` safely across both callback and Promise runtimes. */
async function runSafeSnapcompact(
	ctx: OmpExtensionContext,
	timeoutMs: number,
	onWarn: (msg: string) => void,
): Promise<"ok" | "error" | "timeout"> {
	const compactFn = ctx.compact;
	if (typeof compactFn !== "function") return "error";

	const { promise, resolve } = Promise.withResolvers<"ok" | "error" | "timeout">();
	let settled = false;
	const timer = setTimeout(() => {
		if (settled) return;
		settled = true;
		onWarn(`smart-cache-compact: snapcompact timed out after ${timeoutMs}ms; continuing dispatch`);
		resolve("timeout");
	}, Math.max(1_000, timeoutMs));

	const finish = (outcome: "ok" | "error" | "timeout"): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve(outcome);
	};

	try {
		const ret = compactFn.call(ctx, {
			mode: "snapcompact",
			suppressContinuation: true,
			onComplete: () => finish("ok"),
			onError: err => {
				onWarn(
					`smart-cache-compact: snapcompact reported error (${err instanceof Error ? err.message : String(err)})`,
				);
				finish("error");
			},
		});
		if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
			(ret as PromiseLike<unknown>).then(
				() => finish("ok"),
				err => {
					onWarn(
						`smart-cache-compact: snapcompact promise rejected (${err instanceof Error ? err.message : String(err)})`,
					);
					finish("error");
				},
			);
		}
	} catch (err) {
		onWarn(
			`smart-cache-compact: snapcompact threw synchronously (${err instanceof Error ? err.message : String(err)})`,
		);
		finish("error");
	}

	return promise;
}

export function createSmartCacheCompactExtension(options: ExtensionRuntimeOptions = {}) {
	return function smartCacheCompactExtension(pi: OmpExtensionAPI): void {
		const statsPath = options.statsPath ?? resolveDefaultStatsPath();
		const eventsPath = options.eventsPath ?? resolveDefaultEventsPath();
		const sessionsDir = options.sessionsDir ?? join(resolveDefaultAgentDir(), "sessions");
		const nowFn = options.now ?? Date.now;
		const warn = (msg: string): void => {
			pi.logger?.warn?.(msg);
		};

		let store: PersistedStatsStore = loadStatsStore(statsPath, warn);
		if (options.autoBootstrap !== false && store.bootstrappedAt === null) {
			const seeded = scanHistoricalSessionPauses(
				sessionsDir,
				mergeEffectiveConfig(store.config).maxSamplesPerProvider,
			);
			store = {
				...store,
				bootstrappedAt: nowFn(),
				updatedAt: nowFn(),
				providers: seeded,
			};
			saveStatsStore(statsPath, store, warn);
		}

		const sessionStates = new Map<string, SessionTurnState>();
		const stateFor = (ctx: OmpExtensionContext): SessionTurnState => {
			const key = sessionKeyOf(ctx);
			let st = sessionStates.get(key);
			if (!st) {
				st = createFreshSessionState();
				hydrateSessionFromBranch(ctx.sessionManager?.getBranch?.(), st);
				sessionStates.set(key, st);
			}
			return st;
		};

		const resetAndHydrate = (_event: unknown, ctx: OmpExtensionContext): void => {
			if (ctx.agent?.kind === "sub") return;
			const st = createFreshSessionState();
			hydrateSessionFromBranch(ctx.sessionManager?.getBranch?.(), st);
			sessionStates.set(sessionKeyOf(ctx), st);
		};

		pi.on("session_start", resetAndHydrate);
		pi.on("session_switch", resetAndHydrate);
		pi.on("session_tree", resetAndHydrate);

		pi.on("session_clear", (_event, ctx) => {
			if (ctx.agent?.kind === "sub") return;
			sessionStates.set(sessionKeyOf(ctx), createFreshSessionState());
		});

		const markCompacted = (_event: unknown, ctx: OmpExtensionContext): void => {
			if (ctx.agent?.kind === "sub") return;
			const st = stateFor(ctx);
			const nowMs = nowFn();
			const liveTokens = readLiveContextTokens(ctx, 0);
			const observedContextTokens = Math.max(st.lastContextTokens, liveTokens);
			const isSelfInitiated =
				st.selfCompactInFlight ||
				(st.lastSelfCompactDoneTs !== null &&
					nowMs - st.lastSelfCompactDoneTs < SELF_COMPACT_EVENT_GRACE_MS);

			st.compactedSinceLastTurn = true;
			st.lastContextTokens = readLiveContextTokens(ctx, 0);

			if (isSelfInitiated) return;

			const cfg = mergeEffectiveConfig(store.config);
			const provider = ctx.model?.provider?.trim() || st.lastProvider || "unknown";
			const model = ctx.model?.id?.trim() || st.lastModel || null;
			const alert = recordAutoCompactionAndCheckCascade({
				nowMs,
				provider,
				model,
				contextTokens: observedContextTokens,
				config: cfg,
				tracker: st,
			});
			if (!alert) return;

			st.pendingCascadeHandoff = alert;
			appendEventRecord(
				eventsPath,
				{
					kind: "cascade_detected",
					ts: alert.ts,
					iso: new Date(alert.ts).toISOString(),
					sessionId: sessionKeyOf(ctx),
					provider: alert.provider,
					model: alert.model,
					contextTokens: alert.contextTokens,
					cascadeCount: alert.count,
					windowMin: alert.windowMin,
					hookInjected: true,
				},
				warn,
			);

			const banner = `⚠️ Snapcompact cascade detected (${alert.count}x in ${alert.windowMin}m on ${alert.provider} at ~${formatTokensShort(alert.contextTokens)} ctx) — probable replay limit loop. On your next message, the agent will automatically stop heavy work, prepare HANDOFF.md, and provide a Boot Prompt for /new.`;
			if (ctx.hasUI) ctx.ui?.notify(banner, "warning");
			pi.sendMessage?.(
				{
					customType: "smart-cache-compact-alert",
					content: banner,
					display: true,
					excludeFromContext: true,
				},
				{ triggerTurn: false },
			);
		};
		pi.on("session_compact", markCompacted);
		pi.on("auto_compaction_end", markCompacted);

		pi.on("before_agent_start", (_event, ctx): OmpBeforeAgentStartResult | undefined => {
			if (ctx.agent?.kind === "sub") return undefined;
			const st = stateFor(ctx);
			const alert = st.pendingCascadeHandoff;
			if (!alert) return undefined;
			st.pendingCascadeHandoff = null;
			return {
				message: {
					customType: "smart-cache-compact-cascade",
					content: buildCascadeHandoffDirective(alert),
					display: false,
					details: alert,
				},
			};
		});

		pi.on("session_shutdown", (_event, ctx) => {
			sessionStates.delete(sessionKeyOf(ctx));
		});

		pi.on("message_end", (event, ctx) => {
			if (ctx.agent?.kind === "sub") return;
			const ev = asRecord(event);
			const msg = asRecord(ev?.["message"]) ?? ev;
			if (!msg || msg["role"] !== "assistant") return;

			const provider = typeof msg["provider"] === "string" ? msg["provider"].trim() : "";
			const model = typeof msg["model"] === "string" ? msg["model"].trim() : "";
			const usage = asRecord(msg["usage"]);
			if (!provider || !usage) return;

			const st = stateFor(ctx);
			const rawTs = msg["timestamp"];
			const tsMs =
				typeof rawTs === "number" && Number.isFinite(rawTs)
					? rawTs
					: typeof rawTs === "string" && Number.isFinite(Date.parse(rawTs))
						? Date.parse(rawTs)
						: nowFn();

			const dedupId = typeof ev?.["id"] === "string" ? ev["id"] : undefined;
			const msgKey =
				dedupId || `${provider}:${model}:${tsMs}:${usage["input"] ?? 0}:${usage["output"] ?? 0}`;
			if (st.seenAssistantKeys.has(msgKey)) return;
			st.seenAssistantKeys.add(msgKey);

			const uncachedIn = Number(usage["input"] ?? 0) || 0;
			const cacheRead = Number(usage["cacheRead"] ?? 0) || 0;
			const output = Number(usage["output"] ?? 0) || 0;
			const totalPrefix = uncachedIn + cacheRead;
			if (totalPrefix <= 0 && output <= 0) return;

			const cfg = mergeEffectiveConfig(store.config);
			if (
				!st.compactedSinceLastTurn &&
				st.lastProvider === provider &&
				st.lastModel === (model || null) &&
				st.lastTurnTs !== null &&
				st.lastContextTokens >= MIN_LIVE_CONTEXT_FOR_SAMPLE &&
				totalPrefix >= 15_000
			) {
				const gapMin = (tsMs - st.lastTurnTs) / 60_000;
				if (gapMin >= MIN_LIVE_GAP_MIN && gapMin <= MAX_LIVE_GAP_MIN) {
					const sample: CachePauseSample = {
						gapMin: Math.round(gapMin * 100) / 100,
						hit: isWarmCacheHit(uncachedIn, cacheRead),
						utcHour: new Date(tsMs).getUTCHours(),
						ts: tsMs,
					};
					store = recordPauseObservation(store, provider, sample, cfg.maxSamplesPerProvider);
					saveStatsStore(statsPath, store, warn);
				}
			}

			st.lastProvider = provider;
			st.lastModel = model || null;
			st.lastTurnTs = tsMs;
			st.lastContextTokens = totalPrefix + output;
			st.compactedSinceLastTurn = false;
		});

		pi.on("input", async (event, ctx) => {
			if (ctx.agent?.kind === "sub") return undefined;
			const input = (event ?? {}) as OmpInputEvent;
			if (input.source !== undefined && input.source !== "interactive" && input.source !== "rpc") {
				return undefined;
			}
			const trimmed = String(input.text ?? "").trim();
			const hasImages = Array.isArray(input.images) && input.images.length > 0;
			if (!trimmed && !hasImages) return undefined;
			if (trimmed.startsWith("/") || trimmed.startsWith("!") || trimmed.startsWith("$")) {
				return undefined;
			}
			if (ctx.isIdle?.() === false) return undefined;

			const provider = ctx.model?.provider?.trim() ?? "";
			if (!provider) return undefined;

			const st = stateFor(ctx);
			const cfg = mergeEffectiveConfig(store.config);
			const contextTokens = readLiveContextTokens(ctx, st.lastContextTokens);
			const nowMs = nowFn();
			const gapMin = st.lastTurnTs !== null ? Math.max(0, (nowMs - st.lastTurnTs) / 60_000) : null;
			const utcHour = new Date(nowMs).getUTCHours();

			const decision = evaluateCompactionDecision({
				provider,
				previousProvider: st.lastProvider,
				contextTokens,
				gapMin,
				utcHour,
				alreadyCompactedSinceLastTurn: st.compactedSinceLastTurn,
				providerSamples: store.providers[provider] ?? [],
				config: cfg,
			});

			if (!decision.shouldCompact) return undefined;

			st.compactedSinceLastTurn = true;
			const reasonLabel =
				decision.reason === "provider_switch_cold"
					? `provider switched ${st.lastProvider} -> ${provider}`
					: `idle ${decision.gapMin.toFixed(1)}m > ${decision.effectiveTtlMin.toFixed(1)}m TTL (P(warm)=${Math.round(decision.survivalProb * 100)}% < ${Math.round(decision.breakevenProb * 100)}%)`;

			if (ctx.hasUI) {
				ctx.ui?.notify(
					`📸 Smart Cache Compact [${provider}]: ${reasonLabel} on ${formatTokensShort(contextTokens)} ctx (~${formatTokensShort(Math.max(0, decision.expectedTokenSavings))} tok saved)`,
					"info",
				);
			}

			st.selfCompactInFlight = true;
			let outcome: "ok" | "error" | "timeout" = "error";
			try {
				outcome = await runSafeSnapcompact(ctx, cfg.compactTimeoutMs, warn);
			} finally {
				st.selfCompactInFlight = false;
				st.lastSelfCompactDoneTs = nowFn();
			}

			let postCompactTokens: number | null = null;
			if (outcome !== "ok") {
				st.compactedSinceLastTurn = false;
			} else {
				postCompactTokens = readLiveContextTokens(ctx, cfg.postCompactReloadTokens);
				st.lastContextTokens = postCompactTokens;
			}

			const doneTs = nowFn();
			appendEventRecord(
				eventsPath,
				{
					kind: "pre_dispatch_compact",
					ts: doneTs,
					iso: new Date(doneTs).toISOString(),
					sessionId: sessionKeyOf(ctx),
					provider,
					model: ctx.model?.id?.trim() || st.lastModel || null,
					reason: decision.reason,
					contextTokens,
					postCompactTokens,
					gapMin: Math.round(decision.gapMin * 100) / 100,
					effectiveTtlMin: Math.round(decision.effectiveTtlMin * 100) / 100,
					survivalProb: Math.round(decision.survivalProb * 1000) / 1000,
					breakevenProb: Math.round(decision.breakevenProb * 1000) / 1000,
					expectedTokenSavings: Math.round(decision.expectedTokenSavings),
					outcome,
				},
				warn,
			);
			return undefined;
		});

		registerCacheTtlCommand({
			pi,
			sessionsDir,
			eventsPath,
			nowFn,
			getStore: () => store,
			setStore: next => {
				store = next;
				saveStatsStore(statsPath, store, warn);
			},
			getLiveContextTokens: ctx => readLiveContextTokens(ctx, stateFor(ctx).lastContextTokens),
		});
	};
}

export default createSmartCacheCompactExtension();
