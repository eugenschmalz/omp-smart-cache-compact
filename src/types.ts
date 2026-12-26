/**
 * Domain contracts and structural OMP ExtensionAPI types.
 *
 * Kept dependency-free so the extension runs natively in OMP/Bun, compiles
 * cleanly under `tsc --noEmit --strict` without external node_modules, and
 * contains zero user-specific paths or personal identifiers.
 */

export type UtcBucketId = "utc_00_05" | "utc_06_11" | "utc_12_17" | "utc_18_23";

export const UTC_BUCKETS: readonly UtcBucketId[] = [
	"utc_00_05",
	"utc_06_11",
	"utc_12_17",
	"utc_18_23",
] as const;

export const UTC_BUCKET_LABELS: Readonly<Record<UtcBucketId, string>> = {
	utc_00_05: "00:00–05:59 UTC",
	utc_06_11: "06:00–11:59 UTC",
	utc_12_17: "12:00–17:59 UTC",
	utc_18_23: "18:00–23:59 UTC",
};

/** One observed inter-turn pause on the same session, provider, and model. */
export interface CachePauseSample {
	/** Elapsed idle minutes between consecutive requests on the same provider/model. */
	readonly gapMin: number;
	/** True when the provider served the prefix from warm prompt cache. */
	readonly hit: boolean;
	/** UTC hour (0..23) when the resuming request was sent. */
	readonly utcHour: number;
	/** Epoch milliseconds when the sample was recorded. */
	readonly ts: number;
}

/** Tuning parameters controlling survival estimation and breakeven compaction. */
export interface SmartCompactConfig {
	/** Whether automatic pre-dispatch snapcompact is active. */
	readonly enabled: boolean;
	/** Minimum session context tokens required before cold-cache compaction is considered. */
	readonly minContextTokens: number;
	/** Estimated uncached input tokens paid on the first turn after a snapcompact pass. */
	readonly postCompactReloadTokens: number;
	/** Typical incremental uncached tokens paid on a warm-cache turn. */
	readonly warmTurnIncrementalTokens: number;
	/** Prior median cache half-life (minutes) used before a provider accumulates samples. */
	readonly defaultPriorTtlMin: number;
	/** Samples required for a provider's empirical curve to reach 100% weight over the prior. */
	readonly fullCredibilityProviderSamples: number;
	/** Samples in a 6h UTC bucket required to reach 100% weight over the all-day provider curve. */
	readonly fullCredibilityBucketSamples: number;
	/** Minimum samples in a 6h UTC bucket before time-of-day blending activates. */
	readonly minBucketSamples: number;
	/** Maximum recent samples retained per provider (sliding window for policy drift). */
	readonly maxSamplesPerProvider: number;
	/** Compact immediately when switching to a different provider on a session >= minContextTokens. */
	readonly compactOnProviderSwitch: boolean;
	/** Maximum milliseconds to wait for pre-dispatch snapcompact before falling through. */
	readonly compactTimeoutMs: number;
	/** Optional manual per-provider TTL overrides in minutes (bypasses statistical curve when set). */
	readonly providerTtlOverridesMin: Readonly<Record<string, number>>;
	/** Detect repeated low-context auto-compactions and inject a handoff directive on the next turn. */
	readonly cascadeGuardEnabled: boolean;
	/** Sliding window (minutes) for counting repeated automatic compactions. */
	readonly cascadeWindowMin: number;
	/** Minimum automatic compactions within `cascadeWindowMin` to trigger a cascade alert. */
	readonly cascadeMinCount: number;
	/** Only flag compactions at or below this context token count (0 = check at any context size). */
	readonly cascadeMaxContextTokens: number;
	/** Minimum cooldown (minutes) between consecutive cascade handoff directives in the same session. */
	readonly cascadeCooldownMin: number;
}

export const DEFAULT_SMART_COMPACT_CONFIG: SmartCompactConfig = {
	enabled: true,
	minContextTokens: 100_000,
	postCompactReloadTokens: 55_000,
	warmTurnIncrementalTokens: 2_500,
	defaultPriorTtlMin: 15,
	fullCredibilityProviderSamples: 5,
	fullCredibilityBucketSamples: 15,
	minBucketSamples: 4,
	maxSamplesPerProvider: 200,
	compactOnProviderSwitch: true,
	compactTimeoutMs: 15_000,
	providerTtlOverridesMin: {},
	cascadeGuardEnabled: true,
	cascadeWindowMin: 15,
	cascadeMinCount: 2,
	cascadeMaxContextTokens: 160_000,
	cascadeCooldownMin: 15,
};

/** Detected repeated low-context Snapcompact cascade in a single session. */
export interface CascadeAlert {
	readonly ts: number;
	readonly provider: string;
	readonly model: string | null;
	readonly contextTokens: number;
	readonly count: number;
	readonly windowMin: number;
}

export interface PreDispatchCompactEvent {
	readonly kind: "pre_dispatch_compact";
	readonly ts: number;
	readonly iso: string;
	readonly sessionId: string;
	readonly provider: string;
	readonly model: string | null;
	readonly reason: CompactionDecision["reason"];
	readonly contextTokens: number;
	readonly postCompactTokens: number | null;
	readonly gapMin: number;
	readonly effectiveTtlMin: number;
	readonly survivalProb: number;
	readonly breakevenProb: number;
	readonly expectedTokenSavings: number;
	readonly outcome: "ok" | "error" | "timeout";
}

export interface CascadeDetectedEvent {
	readonly kind: "cascade_detected";
	readonly ts: number;
	readonly iso: string;
	readonly sessionId: string;
	readonly provider: string;
	readonly model: string | null;
	readonly contextTokens: number;
	readonly cascadeCount: number;
	readonly windowMin: number;
	readonly hookInjected: boolean;
}

export type SmartCompactEventRecord = PreDispatchCompactEvent | CascadeDetectedEvent;

/** Persistent JSON schema stored in `<agentDir>/smart-cache-compact.stats.json`. */
export interface PersistedStatsStore {
	readonly schemaVersion: 1;
	readonly bootstrappedAt: number | null;
	readonly updatedAt: number;
	readonly config: Partial<SmartCompactConfig>;
	readonly providers: Record<string, CachePauseSample[]>;
}

/** Result of evaluating whether an incoming turn should trigger pre-dispatch snapcompact. */
export interface CompactionDecision {
	readonly shouldCompact: boolean;
	readonly reason:
		| "disabled"
		| "below_context_threshold"
		| "no_prior_turn"
		| "already_compacted"
		| "provider_switch_cold"
		| "manual_override_expired"
		| "manual_override_warm"
		| "survival_below_breakeven"
		| "cache_likely_warm";
	readonly provider: string;
	readonly contextTokens: number;
	readonly gapMin: number;
	readonly utcHour: number;
	readonly utcBucket: UtcBucketId;
	/** Estimated probability [0..1] that the prompt cache is still warm at `gapMin`. */
	readonly survivalProb: number;
	/** Breakeven survival probability [0..1] below which snapcompact saves expected tokens. */
	readonly breakevenProb: number;
	/** Effective cutoff TTL in minutes at `contextTokens` and `utcHour`. */
	readonly effectiveTtlMin: number;
	/** Expected uncached token savings if compacted now (positive = compaction wins). */
	readonly expectedTokenSavings: number;
	readonly totalProviderSamples: number;
	readonly bucketSamples: number;
}

// ---- Structural OMP ExtensionAPI subset -----------------------------------

export interface OmpCompactOptions {
	mode?: "soft" | "remote" | "snapcompact" | "handoff";
	suppressContinuation?: boolean;
	onComplete?: () => void;
	onError?: (err: unknown) => void;
}

export interface OmpModelInfo {
	readonly provider?: string;
	readonly id?: string;
}

export interface OmpContextUsage {
	readonly tokens?: number;
	readonly usedTokens?: number;
}

export interface OmpExtensionUI {
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setStatus?(key: string, text: string | undefined): void;
}

export interface OmpSessionManager {
	getSessionId?(): string;
	getSessionFile?(): string | undefined;
	getBranch?(): readonly unknown[];
}

export interface OmpExtensionContext {
	readonly hasUI?: boolean;
	readonly mode?: string;
	readonly cwd?: string;
	readonly ui?: OmpExtensionUI;
	readonly model?: OmpModelInfo;
	readonly agent?: {
		readonly kind?: "main" | "sub" | string;
		readonly id?: string;
		readonly name?: string;
	};
	readonly sessionManager?: OmpSessionManager;
	getContextUsage?(): OmpContextUsage | undefined;
	isIdle?(): boolean;
	compact?(optionsOrInstructions?: string | OmpCompactOptions): unknown;
}

export interface OmpInputEvent {
	readonly text?: string;
	readonly images?: readonly unknown[];
	readonly source?: string;
}

export interface OmpCustomMessagePayload {
	readonly customType: string;
	readonly content: string;
	readonly display?: boolean;
	readonly excludeFromContext?: boolean;
	readonly attribution?: "user" | "agent";
	readonly details?: unknown;
}

export interface OmpBeforeAgentStartResult {
	readonly message?: Pick<OmpCustomMessagePayload, "customType" | "content" | "display" | "details">;
	readonly systemPrompt?: string;
}

export interface OmpExtensionAPI {
	on(event: string, handler: (event: unknown, ctx: OmpExtensionContext) => unknown): void;
	registerCommand(
		name: string,
		options: {
			description: string;
			handler: (args: string, ctx: OmpExtensionContext) => unknown;
		},
	): void;
	sendMessage?(
		payload: OmpCustomMessagePayload,
		options?: { triggerTurn?: boolean; deliverAs?: string },
	): void;
	logger?: {
		debug?(...args: unknown[]): void;
		info?(...args: unknown[]): void;
		warn?(...args: unknown[]): void;
		error?(...args: unknown[]): void;
	};
}
