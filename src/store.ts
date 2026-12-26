/**
 * Persistent statistics store and historical session-log bootstrapper.
 *
 * Stores all user-specific runtime data outside the extension's source tree
 * (`~/.omp/agent/smart-cache-compact.stats.json` by default, mode 0600), so
 * the extension repository itself stays 100% free of personal telemetry.
 */

import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	type CachePauseSample,
	DEFAULT_SMART_COMPACT_CONFIG,
	type PersistedStatsStore,
	type SmartCompactConfig,
} from "./types.js";

const MIN_RECORDED_CONTEXT_TOKENS = 20_000;
const MIN_RECORDED_GAP_MIN = 1.0;
const MAX_RECORDED_GAP_MIN = 360.0;
const MIN_WARM_CACHE_TOKENS = 10_000;
const MIN_WARM_CACHE_RATIO = 0.25;

export type EnvMap = Readonly<Record<string, string | undefined>>;

/** Resolve the active OMP agent directory without hardcoding usernames. */
export function resolveDefaultAgentDir(env: EnvMap = process.env): string {
	const explicit = env["OMP_AGENT_DIR"] ?? env["PI_CODING_AGENT_DIR"];
	if (typeof explicit === "string" && explicit.trim().length > 0) {
		return explicit.trim();
	}
	return join(homedir(), ".omp", "agent");
}

export function resolveDefaultStatsPath(env: EnvMap = process.env): string {
	const explicit = env["OMP_SMART_CACHE_STATS_PATH"];
	if (typeof explicit === "string" && explicit.trim().length > 0) {
		return explicit.trim();
	}
	return join(resolveDefaultAgentDir(env), "smart-cache-compact.stats.json");
}

/**
 * Classify whether an assistant response's prompt usage reflects a genuine warm-prefix hit.
 * A tiny partial cache match (<10k tokens or <25% of prompt prefix) still bills ~75–100%
 * uncached input and must be treated as a cold miss for breakeven economics.
 */
export function isWarmCacheHit(uncachedInput: number, cacheRead: number): boolean {
	if (!Number.isFinite(cacheRead) || cacheRead < MIN_WARM_CACHE_TOKENS) return false;
	const totalPrefix = Math.max(1, Math.max(0, uncachedInput) + cacheRead);
	return cacheRead / totalPrefix >= MIN_WARM_CACHE_RATIO;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function parseSample(raw: unknown): CachePauseSample | undefined {
	const r = asRecord(raw);
	if (!r) return undefined;
	const gapMin = Number(r["gapMin"]);
	const hit = r["hit"];
	const utcHour = Number(r["utcHour"]);
	const ts = Number(r["ts"]);
	if (
		!Number.isFinite(gapMin) ||
		gapMin < MIN_RECORDED_GAP_MIN ||
		gapMin > MAX_RECORDED_GAP_MIN ||
		typeof hit !== "boolean" ||
		!Number.isFinite(utcHour) ||
		utcHour < 0 ||
		utcHour > 23 ||
		!Number.isFinite(ts) ||
		ts <= 0
	) {
		return undefined;
	}
	return {
		gapMin: Math.round(gapMin * 100) / 100,
		hit,
		utcHour: Math.floor(utcHour),
		ts: Math.floor(ts),
	};
}

function parsePartialConfig(raw: unknown): Partial<SmartCompactConfig> {
	const r = asRecord(raw);
	if (!r) return {};
	const out: Record<string, unknown> = {};
	if (typeof r["enabled"] === "boolean") out["enabled"] = r["enabled"];
	if (typeof r["compactOnProviderSwitch"] === "boolean") {
		out["compactOnProviderSwitch"] = r["compactOnProviderSwitch"];
	}
	if (typeof r["cascadeGuardEnabled"] === "boolean") {
		out["cascadeGuardEnabled"] = r["cascadeGuardEnabled"];
	}
	const numericKeys = [
		"minContextTokens",
		"postCompactReloadTokens",
		"warmTurnIncrementalTokens",
		"defaultPriorTtlMin",
		"fullCredibilityProviderSamples",
		"fullCredibilityBucketSamples",
		"minBucketSamples",
		"maxSamplesPerProvider",
		"compactTimeoutMs",
		"cascadeWindowMin",
		"cascadeMinCount",
		"cascadeCooldownMin",
	] as const;
	for (const k of numericKeys) {
		const v = r[k];
		if (typeof v === "number" && Number.isFinite(v) && v > 0) {
			out[k] = v;
		}
	}
	const maxCascadeCtx = r["cascadeMaxContextTokens"];
	if (typeof maxCascadeCtx === "number" && Number.isFinite(maxCascadeCtx) && maxCascadeCtx >= 0) {
		out["cascadeMaxContextTokens"] = maxCascadeCtx;
	}
	const overrides = asRecord(r["providerTtlOverridesMin"]);
	if (overrides) {
		const cleanOverrides: Record<string, number> = {};
		for (const [prov, val] of Object.entries(overrides)) {
			if (prov.trim() && typeof val === "number" && Number.isFinite(val) && val > 0) {
				cleanOverrides[prov.trim()] = val;
			}
		}
		out["providerTtlOverridesMin"] = cleanOverrides;
	}
	return out as Partial<SmartCompactConfig>;
}

export function mergeEffectiveConfig(partial: Partial<SmartCompactConfig>): SmartCompactConfig {
	return {
		...DEFAULT_SMART_COMPACT_CONFIG,
		...partial,
		providerTtlOverridesMin: {
			...DEFAULT_SMART_COMPACT_CONFIG.providerTtlOverridesMin,
			...(partial.providerTtlOverridesMin ?? {}),
		},
	};
}

export function createEmptyStore(nowMs: number = Date.now()): PersistedStatsStore {
	return {
		schemaVersion: 1,
		bootstrappedAt: null,
		updatedAt: nowMs,
		config: {},
		providers: {},
	};
}

/** Load and validate the persistent stats file; corrupted JSON safely degrades to empty state. */
export function loadStatsStore(
	statsPath: string,
	onWarn?: (msg: string) => void,
): PersistedStatsStore {
	if (!existsSync(statsPath)) return createEmptyStore();
	try {
		const text = readFileSync(statsPath, "utf8");
		const parsed = asRecord(JSON.parse(text));
		if (!parsed) return createEmptyStore();
		const rawProviders = asRecord(parsed["providers"]) ?? {};
		const providers: Record<string, CachePauseSample[]> = {};
		for (const [prov, list] of Object.entries(rawProviders)) {
			if (!prov.trim() || !Array.isArray(list)) continue;
			const valid = list
				.map(parseSample)
				.filter((s): s is CachePauseSample => s !== undefined)
				.sort((a, b) => a.ts - b.ts);
			if (valid.length > 0) providers[prov.trim()] = valid;
		}
		return {
			schemaVersion: 1,
			bootstrappedAt:
				typeof parsed["bootstrappedAt"] === "number" ? parsed["bootstrappedAt"] : null,
			updatedAt:
				typeof parsed["updatedAt"] === "number" ? parsed["updatedAt"] : Date.now(),
			config: parsePartialConfig(parsed["config"]),
			providers,
		};
	} catch (err) {
		onWarn?.(
			`smart-cache-compact: could not parse ${statsPath}, starting fresh (${err instanceof Error ? err.message : String(err)})`,
		);
		return createEmptyStore();
	}
}

/** Atomically persist the store with owner-only permissions (0600). */
export function saveStatsStore(
	statsPath: string,
	store: PersistedStatsStore,
	onWarn?: (msg: string) => void,
): void {
	try {
		mkdirSync(dirname(statsPath), { recursive: true });
		const tmpPath = `${statsPath}.tmp.${process.pid}`;
		const payload = `${JSON.stringify(store, null, 2)}\n`;
		writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(tmpPath, 0o600);
		} catch {
			// Ignore chmod failures on filesystems without POSIX permissions.
		}
		renameSync(tmpPath, statsPath);
	} catch (err) {
		onWarn?.(
			`smart-cache-compact: failed to save ${statsPath} (${err instanceof Error ? err.message : String(err)})`,
		);
	}
}

export function recordPauseObservation(
	store: PersistedStatsStore,
	provider: string,
	sample: CachePauseSample,
	maxSamplesPerProvider: number,
): PersistedStatsStore {
	const valid = parseSample(sample);
	const cleanProvider = provider.trim();
	if (!valid || !cleanProvider) return store;
	const existing = store.providers[cleanProvider] ?? [];
	const cap = Math.max(10, maxSamplesPerProvider);
	const nextList = [...existing, valid].sort((a, b) => a.ts - b.ts).slice(-cap);
	return {
		...store,
		updatedAt: Math.max(Date.now(), valid.ts),
		providers: {
			...store.providers,
			[cleanProvider]: nextList,
		},
	};
}

function collectSessionJsonlFiles(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (name === "changes.jsonl") continue;
		const full = join(dir, name);
		let st;
		try {
			st = lstatSync(full);
		} catch {
			continue;
		}
		if (st.isSymbolicLink()) continue;
		if (st.isDirectory()) {
			collectSessionJsonlFiles(full, out);
		} else if (st.isFile() && name.endsWith(".jsonl")) {
			out.push(full);
		}
	}
	return out;
}

/**
 * Scan historical OMP `.jsonl` session transcripts once to seed empirical cache-pause curves
 * across every provider the user has already used. Deduplicates branched entries globally.
 */
export function scanHistoricalSessionPauses(
	sessionsDir: string,
	maxSamplesPerProvider: number,
): Record<string, CachePauseSample[]> {
	const files = collectSessionJsonlFiles(sessionsDir).sort();
	const seenEntries = new Set<string>();
	const byProvider: Record<string, CachePauseSample[]> = {};

	for (const file of files) {
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		let prev: { ts: number; provider: string; model: string; totalPrefix: number } | null =
			null;

		for (const line of content.split("\n")) {
			if (!line.includes('"type"')) continue;
			let entry: Record<string, unknown> | undefined;
			try {
				entry = asRecord(JSON.parse(line));
			} catch {
				continue;
			}
			if (!entry) continue;

			const etype = String(entry["type"] ?? "");
			const eid = typeof entry["id"] === "string" ? entry["id"] : "";
			const rawTs = typeof entry["timestamp"] === "string" ? entry["timestamp"] : "";
			if (eid) {
				const dedupKey = `${etype}|${eid}|${rawTs}`;
				if (seenEntries.has(dedupKey)) continue;
				seenEntries.add(dedupKey);
			}

			if (etype === "compaction") {
				// A compaction rewrites prefix history, so the immediately following turn is not an idle cache test.
				prev = null;
				continue;
			}
			if (etype !== "message") continue;
			const msg = asRecord(entry["message"]);
			if (!msg || msg["role"] !== "assistant") continue;

			const provider = typeof msg["provider"] === "string" ? msg["provider"].trim() : "";
			const model = typeof msg["model"] === "string" ? msg["model"].trim() : "";
			const usage = asRecord(msg["usage"]);
			if (!provider || !model || !usage || !rawTs) continue;

			const parsedMs = Date.parse(rawTs);
			if (!Number.isFinite(parsedMs)) continue;

			const uncachedIn = Number(usage["input"] ?? 0) || 0;
			const cacheRead = Number(usage["cacheRead"] ?? 0) || 0;
			const totalPrefix = uncachedIn + cacheRead;
			if (totalPrefix < 15_000) continue;

			if (
				prev !== null &&
				prev.provider === provider &&
				prev.model === model &&
				prev.totalPrefix >= MIN_RECORDED_CONTEXT_TOKENS
			) {
				const gapMin = (parsedMs - prev.ts) / 60_000;
				if (gapMin >= MIN_RECORDED_GAP_MIN && gapMin <= MAX_RECORDED_GAP_MIN) {
					const sample: CachePauseSample = {
						gapMin: Math.round(gapMin * 100) / 100,
						hit: isWarmCacheHit(uncachedIn, cacheRead),
						utcHour: new Date(parsedMs).getUTCHours(),
						ts: parsedMs,
					};
					const bucket = byProvider[provider] ?? [];
					bucket.push(sample);
					byProvider[provider] = bucket;
				}
			}
			prev = { ts: parsedMs, provider, model, totalPrefix };
		}
	}

	const cap = Math.max(10, maxSamplesPerProvider);
	for (const prov of Object.keys(byProvider)) {
		byProvider[prov] = (byProvider[prov] ?? []).sort((a, b) => a.ts - b.ts).slice(-cap);
	}
	return byProvider;
}
