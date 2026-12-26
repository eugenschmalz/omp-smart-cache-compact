/**
 * Pure statistical survival & expected-token breakeven engine.
 *
 * Why neither naive minimum nor arithmetic mean works for cloud prompt caches:
 *  - Minimum collapses permanently after a single transient load-balancer miss (e.g. 17m).
 *  - Arithmetic mean gets pulled up by occasional night-time 150m hits into a dead zone.
 *
 * Instead, we combine three sound techniques:
 *  1. Antitonic Pool-Adjacent-Violators Algorithm (PAVA / isotonic regression) to fit a
 *     monotonically non-increasing empirical survival curve S(t) = P(cache warm | gap = t),
 *     naturally smoothing single-sample outliers without parametric assumptions.
 *  2. Credibility (Empirical Bayes) shrinkage across 3 levels:
 *       6-hour UTC load bucket -> all-day provider curve -> exponential prior half-life.
 *  3. Expected-token breakeven threshold:
 *       E[uncached_no_compact] = S(t) * C_warm + (1 - S(t)) * U
 *       E[uncached_compact]    = C_compact
 *       Compacting saves expected tokens iff S(t) < (U - C_compact) / (U - C_warm).
 */

import {
	type CachePauseSample,
	type CompactionDecision,
	type SmartCompactConfig,
	UTC_BUCKETS,
	type UtcBucketId,
} from "./types.js";

/** Minimum pause considered meaningful for survival curve fitting (minutes). */
const MIN_PAUSE_MIN = 0.5;
/** Hard safety bounds on breakeven probability so extreme contexts stay well-behaved. */
const MIN_BREAKEVEN_PROB = 0.35;
const MAX_BREAKEVEN_PROB = 0.82;
/** Upper search bound for effective TTL cutoff (minutes); caps unobserved tail extrapolation at 2h. */
const MAX_TTL_SEARCH_MIN = 120;

export interface IsotonicKnot {
	readonly minGap: number;
	readonly maxGap: number;
	readonly meanGap: number;
	readonly weight: number;
	readonly survivalProb: number;
}

/** Map a UTC hour (0..23) into one of the four 6-hour global cloud-load windows. */
export function utcBucketOf(utcHour: number): UtcBucketId {
	const normalized = ((Math.floor(utcHour) % 24) + 24) % 24;
	if (normalized < 6) return "utc_00_05";
	if (normalized < 12) return "utc_06_11";
	if (normalized < 18) return "utc_12_17";
	return "utc_18_23";
}

/** Exponential prior survival curve S_0(t) = 0.5^(t / halfLifeMin), with S_0(0) = 1. */
export function priorSurvivalAt(gapMin: number, halfLifeMin: number): number {
	if (!Number.isFinite(gapMin) || gapMin <= 0) return 1;
	const safeHalfLife = Math.max(1, halfLifeMin);
	return Math.pow(0.5, gapMin / safeHalfLife);
}

/**
 * Fit a monotonically non-increasing survival curve via Pool-Adjacent-Violators (PAVA).
 * Adjacent observations whose hit rate violates monotonicity (later > earlier) are pooled.
 */
export function fitAntitonicSurvival(samples: readonly CachePauseSample[]): IsotonicKnot[] {
	const valid = samples
		.filter(s => Number.isFinite(s.gapMin) && s.gapMin >= MIN_PAUSE_MIN)
		.slice()
		.sort((a, b) => a.gapMin - b.gapMin);

	if (valid.length === 0) return [];

	interface Block {
		minGap: number;
		maxGap: number;
		gapSum: number;
		hitSum: number;
		count: number;
	}

	const blocks: Block[] = [];
	for (const s of valid) {
		const hitVal = s.hit ? 1 : 0;
		const last = blocks[blocks.length - 1];
		// Merge identical timestamps first so ties never depend on input ordering.
		if (last !== undefined && Math.abs(last.maxGap - s.gapMin) < 1e-6) {
			last.maxGap = s.gapMin;
			last.gapSum += s.gapMin;
			last.hitSum += hitVal;
			last.count += 1;
		} else {
			blocks.push({
				minGap: s.gapMin,
				maxGap: s.gapMin,
				gapSum: s.gapMin,
				hitSum: hitVal,
				count: 1,
			});
		}

		// Pool adjacent blocks whenever monotonicity is violated: prevMean < currMean.
		while (blocks.length >= 2) {
			const curr = blocks[blocks.length - 1]!;
			const prev = blocks[blocks.length - 2]!;
			const prevMean = prev.hitSum / prev.count;
			const currMean = curr.hitSum / curr.count;
			if (prevMean + 1e-12 >= currMean) break;
			prev.maxGap = curr.maxGap;
			prev.gapSum += curr.gapSum;
			prev.hitSum += curr.hitSum;
			prev.count += curr.count;
			blocks.pop();
		}
	}

	return blocks.map(b => ({
		minGap: b.minGap,
		maxGap: b.maxGap,
		meanGap: b.gapSum / b.count,
		weight: b.count,
		survivalProb: b.hitSum / b.count,
	}));
}

/**
 * Evaluate a fitted PAVA curve at `gapMin` (minutes).
 *  - Before the earliest observed knot: interpolates smoothly from (0, 1.0) to the first knot.
 *  - Within a pooled block's [minGap, maxGap] span: constant block survival probability.
 *  - Between two blocks: piecewise-linear interpolation between (prev.maxGap, prev.p) and (next.minGap, next.p).
 *  - Beyond the longest observed pause: exponential tail decay anchored at the last knot so
 *    unobserved extreme pauses (e.g. 8 hours) always decay smoothly toward 0 even if the longest
 *    observed sample happened to be a hit.
 */
export function evaluateKnotsAt(
	knots: readonly IsotonicKnot[],
	gapMin: number,
	tailHalfLifeMin: number,
): number {
	if (!Number.isFinite(gapMin) || gapMin <= 0) return 1;
	if (knots.length === 0) return priorSurvivalAt(gapMin, tailHalfLifeMin);

	const first = knots[0]!;
	if (gapMin <= first.minGap) {
		if (first.minGap <= 0) return first.survivalProb;
		const frac = gapMin / first.minGap;
		return 1 - frac * (1 - first.survivalProb);
	}

	for (let i = 0; i < knots.length; i++) {
		const k = knots[i]!;
		if (gapMin >= k.minGap && gapMin <= k.maxGap) {
			return k.survivalProb;
		}
		const next = knots[i + 1];
		if (next !== undefined && gapMin > k.maxGap && gapMin < next.minGap) {
			const span = next.minGap - k.maxGap;
			if (span <= 0) return next.survivalProb;
			const frac = (gapMin - k.maxGap) / span;
			return k.survivalProb + frac * (next.survivalProb - k.survivalProb);
		}
	}

	const last = knots[knots.length - 1]!;
	const extraMin = gapMin - last.maxGap;
	const decayScale = Math.max(5, tailHalfLifeMin);
	return last.survivalProb * Math.pow(0.5, extraMin / decayScale);
}

/**
 * Compute blended survival probability S(gapMin | provider, utcHour) using
 * 3-tier Empirical Bayes credibility weighting:
 *   UTC 6h bucket -> All-day provider -> Exponential prior.
 */
export function estimateBlendedSurvival(
	providerSamples: readonly CachePauseSample[],
	gapMin: number,
	utcHour: number,
	config: SmartCompactConfig,
): { survivalProb: number; bucket: UtcBucketId; bucketCount: number } {
	const bucket = utcBucketOf(utcHour);
	const priorP = priorSurvivalAt(gapMin, config.defaultPriorTtlMin);

	if (providerSamples.length === 0) {
		return { survivalProb: priorP, bucket, bucketCount: 0 };
	}

	const globalKnots = fitAntitonicSurvival(providerSamples);
	const globalP = evaluateKnotsAt(globalKnots, gapMin, config.defaultPriorTtlMin);
	const provCred = Math.min(
		1,
		providerSamples.length / Math.max(1, config.fullCredibilityProviderSamples),
	);
	const providerBlendedP = provCred * globalP + (1 - provCred) * priorP;

	const bucketSamples = providerSamples.filter(s => utcBucketOf(s.utcHour) === bucket);
	if (bucketSamples.length < config.minBucketSamples) {
		return {
			survivalProb: providerBlendedP,
			bucket,
			bucketCount: bucketSamples.length,
		};
	}

	const bucketKnots = fitAntitonicSurvival(bucketSamples);
	const bucketP = evaluateKnotsAt(bucketKnots, gapMin, config.defaultPriorTtlMin);
	const bucketCred = Math.min(
		1,
		bucketSamples.length / Math.max(1, config.fullCredibilityBucketSamples),
	);
	const finalP = bucketCred * bucketP + (1 - bucketCred) * providerBlendedP;

	return {
		survivalProb: Math.max(0, Math.min(1, finalP)),
		bucket,
		bucketCount: bucketSamples.length,
	};
}

/**
 * Breakeven survival probability P* = (U - C_compact) / (U - C_warm),
 * clamped to [MIN_BREAKEVEN_PROB, MAX_BREAKEVEN_PROB].
 */
export function computeBreakevenProb(contextTokens: number, config: SmartCompactConfig): number {
	const effectiveReload = Math.min(config.postCompactReloadTokens, contextTokens * 0.65);
	const denom = Math.max(1, contextTokens - config.warmTurnIncrementalTokens);
	const raw = (contextTokens - effectiveReload) / denom;
	return Math.max(MIN_BREAKEVEN_PROB, Math.min(MAX_BREAKEVEN_PROB, raw));
}

/**
 * Find the effective TTL cutoff (in minutes) at which blended survival probability
 * drops below `breakevenProb`, via binary search on the monotone curve.
 */
export function computeEffectiveTtlMin(
	providerSamples: readonly CachePauseSample[],
	utcHour: number,
	contextTokens: number,
	config: SmartCompactConfig,
	providerId?: string,
): number {
	if (providerId !== undefined) {
		const manual = config.providerTtlOverridesMin[providerId];
		if (typeof manual === "number" && Number.isFinite(manual) && manual > 0) {
			return manual;
		}
	}

	const targetP = computeBreakevenProb(
		Math.max(contextTokens, config.minContextTokens),
		config,
	);
	let lo = 1;
	let hi = MAX_TTL_SEARCH_MIN;
	for (let step = 0; step < 22; step++) {
		const mid = (lo + hi) / 2;
		const { survivalProb } = estimateBlendedSurvival(providerSamples, mid, utcHour, config);
		if (survivalProb >= targetP) {
			lo = mid;
		} else {
			hi = mid;
		}
	}
	return Math.round(((lo + hi) / 2) * 10) / 10;
}

/** Compute effective TTL across all four 6h UTC windows for `/cache-ttl` reporting. */
export function summarizeProviderBuckets(
	providerId: string,
	providerSamples: readonly CachePauseSample[],
	referenceContextTokens: number,
	config: SmartCompactConfig,
): Readonly<Record<UtcBucketId, { ttlMin: number; samples: number; hitRatePct: number }>> {
	const repHours: Record<UtcBucketId, number> = {
		utc_00_05: 3,
		utc_06_11: 9,
		utc_12_17: 15,
		utc_18_23: 21,
	};
	const out = {} as Record<UtcBucketId, { ttlMin: number; samples: number; hitRatePct: number }>;
	for (const b of UTC_BUCKETS) {
		const sub = providerSamples.filter(s => utcBucketOf(s.utcHour) === b);
		const hits = sub.filter(s => s.hit).length;
		out[b] = {
			ttlMin: computeEffectiveTtlMin(
				providerSamples,
				repHours[b],
				referenceContextTokens,
				config,
				providerId,
			),
			samples: sub.length,
			hitRatePct: sub.length > 0 ? Math.round((hits / sub.length) * 1000) / 10 : 0,
		};
	}
	return out;
}

/** Full decision evaluation for an incoming user turn. */
export function evaluateCompactionDecision(params: {
	provider: string;
	previousProvider: string | null;
	contextTokens: number;
	gapMin: number | null;
	utcHour: number;
	alreadyCompactedSinceLastTurn: boolean;
	providerSamples: readonly CachePauseSample[];
	config: SmartCompactConfig;
}): CompactionDecision {
	const {
		provider,
		previousProvider,
		contextTokens,
		gapMin,
		utcHour,
		alreadyCompactedSinceLastTurn,
		providerSamples,
		config,
	} = params;

	const utcBucket = utcBucketOf(utcHour);
	const breakevenProb = computeBreakevenProb(
		Math.max(contextTokens, config.minContextTokens),
		config,
	);
	const effectiveTtlMin = computeEffectiveTtlMin(
		providerSamples,
		utcHour,
		Math.max(contextTokens, config.minContextTokens),
		config,
		provider,
	);
	const safeGap = gapMin ?? 0;
	const { survivalProb, bucketCount } = estimateBlendedSurvival(
		providerSamples,
		safeGap,
		utcHour,
		config,
	);

	const effectiveReload = Math.min(config.postCompactReloadTokens, contextTokens * 0.65);
	const expectedNoCompactCost =
		survivalProb * config.warmTurnIncrementalTokens + (1 - survivalProb) * contextTokens;
	const expectedTokenSavings = Math.round(expectedNoCompactCost - effectiveReload);

	const base = {
		provider,
		contextTokens,
		gapMin: Math.round(safeGap * 10) / 10,
		utcHour,
		utcBucket,
		survivalProb: Math.round(survivalProb * 1000) / 1000,
		breakevenProb: Math.round(breakevenProb * 1000) / 1000,
		effectiveTtlMin,
		expectedTokenSavings,
		totalProviderSamples: providerSamples.length,
		bucketSamples: bucketCount,
	};

	if (!config.enabled) {
		return { ...base, shouldCompact: false, reason: "disabled" };
	}
	if (alreadyCompactedSinceLastTurn) {
		return { ...base, shouldCompact: false, reason: "already_compacted" };
	}
	if (contextTokens < config.minContextTokens) {
		return { ...base, shouldCompact: false, reason: "below_context_threshold" };
	}
	if (previousProvider === null || gapMin === null) {
		return { ...base, shouldCompact: false, reason: "no_prior_turn" };
	}
	if (config.compactOnProviderSwitch && previousProvider !== provider) {
		return {
			...base,
			survivalProb: 0,
			expectedTokenSavings: Math.round(contextTokens - effectiveReload),
			shouldCompact: true,
			reason: "provider_switch_cold",
		};
	}

	const manualOverride = config.providerTtlOverridesMin[provider];
	if (typeof manualOverride === "number" && Number.isFinite(manualOverride) && manualOverride > 0) {
		const expired = gapMin >= manualOverride;
		return {
			...base,
			shouldCompact: expired,
			reason: expired ? "manual_override_expired" : "manual_override_warm",
		};
	}

	if (survivalProb < breakevenProb) {
		return { ...base, shouldCompact: true, reason: "survival_below_breakeven" };
	}
	return { ...base, shouldCompact: false, reason: "cache_likely_warm" };
}
