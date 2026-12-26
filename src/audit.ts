/**
 * Deterministic event audit log (`events.jsonl`) and Snapcompact cascade detector.
 *
 * Keeps runtime telemetry outside the extension source tree
 * (`<agentDir>/smart-cache-compact.events.jsonl`, mode 0600) and builds a concise
 * handoff directive injected via `before_agent_start` when a low-context
 * Snapcompact loop is detected.
 */

import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveDefaultAgentDir, type EnvMap } from "./store.js";
import type { CascadeAlert, SmartCompactConfig, SmartCompactEventRecord } from "./types.js";

/** Minimum gap (ms) between distinct compaction events to avoid double-counting `session_compact` + `auto_compaction_end`. */
const COMPACT_EVENT_DEDUP_MS = 3_000;

/** Maximum audit log size in bytes before atomic truncation (1 MiB). */
export const EVENTS_MAX_BYTES = 1_048_576;
/** Maximum non-empty JSONL lines before atomic truncation. */
export const EVENTS_MAX_LINES = 2_000;
/** Number of newest valid JSONL lines retained after atomic truncation. */
export const EVENTS_KEEP_LINES = 1_000;

export interface EventRotationOptions {
	readonly maxBytes?: number;
	readonly maxLines?: number;
	readonly keepLines?: number;
}

function isValidEventObject(obj: unknown): obj is SmartCompactEventRecord {
	if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return false;
	const rec = obj as Record<string, unknown>;
	return (
		(rec["kind"] === "pre_dispatch_compact" || rec["kind"] === "cascade_detected") &&
		typeof rec["ts"] === "number" &&
		Number.isFinite(rec["ts"]) &&
		typeof rec["provider"] === "string"
	);
}

function utf8ByteLength(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			bytes += 4;
			i += 1;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

function rotateEventsIfNeeded(eventsPath: string, rotation?: EventRotationOptions): void {
	const maxBytes = Math.max(1, Math.floor(rotation?.maxBytes ?? EVENTS_MAX_BYTES));
	const maxLines = Math.max(2, Math.floor(rotation?.maxLines ?? EVENTS_MAX_LINES));
	const keepLines = Math.max(
		1,
		Math.min(maxLines - 1, Math.floor(rotation?.keepLines ?? EVENTS_KEEP_LINES)),
	);

	const st = statSync(eventsPath);
	const raw = readFileSync(eventsPath, "utf8");
	const nonEmptyLines: string[] = [];
	for (const line of raw.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed) nonEmptyLines.push(trimmed);
	}
	if (st.size <= maxBytes && nonEmptyLines.length <= maxLines) {
		return;
	}

	const validLines: string[] = [];
	for (const line of nonEmptyLines) {
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isValidEventObject(parsed)) {
				validLines.push(line);
			}
		} catch {
			// Drop malformed JSONL entries during rotation.
		}
	}

	let kept = validLines.length > keepLines ? validLines.slice(-keepLines) : validLines;
	while (kept.length > 1) {
		const candidate = `${kept.join("\n")}\n`;
		if (utf8ByteLength(candidate) <= maxBytes) break;
		kept = kept.slice(1);
	}

	const payload = kept.length > 0 ? `${kept.join("\n")}\n` : "";
	const tmpPath = `${eventsPath}.tmp.${process.pid}.${Date.now()}`;
	try {
		writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(tmpPath, 0o600);
		} catch {
			// Best-effort on filesystems without POSIX mode bits.
		}
		renameSync(tmpPath, eventsPath);
	} catch (err) {
		try {
			if (existsSync(tmpPath)) unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup failures.
		}
		throw err;
	}
}

export function resolveDefaultEventsPath(env: EnvMap = process.env): string {
	const explicit = env["OMP_SMART_CACHE_EVENTS_PATH"];
	if (typeof explicit === "string" && explicit.trim().length > 0) {
		return explicit.trim();
	}
	return join(resolveDefaultAgentDir(env), "smart-cache-compact.events.jsonl");
}

/** Append one JSONL audit event with owner-only permissions (0600) and bounded atomic rotation. Never throws. */
export function appendEventRecord(
	eventsPath: string,
	record: SmartCompactEventRecord,
	onWarn?: (msg: string) => void,
	rotation?: EventRotationOptions,
): void {
	try {
		const dir = dirname(eventsPath);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(eventsPath, 0o600);
		} catch {
			// Best-effort on filesystems without POSIX mode bits.
		}
		rotateEventsIfNeeded(eventsPath, rotation);
	} catch (err) {
		onWarn?.(
			`smart-cache-compact: failed to append event to ${eventsPath} (${err instanceof Error ? err.message : String(err)})`,
		);
	}
}

/** Read and parse up to `maxEvents` most recent valid JSONL audit events. */
export function readRecentEvents(eventsPath: string, maxEvents: number = 500): SmartCompactEventRecord[] {
	if (!existsSync(eventsPath)) return [];
	let raw: string;
	try {
		raw = readFileSync(eventsPath, "utf8");
	} catch {
		return [];
	}
	const lines = raw.split(/\r?\n/u);
	const parsed: SmartCompactEventRecord[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const obj = JSON.parse(trimmed) as unknown;
			if (isValidEventObject(obj)) {
				parsed.push(obj);
			}
		} catch {
			// Skip malformed lines.
		}
	}
	return maxEvents > 0 && parsed.length > maxEvents ? parsed.slice(-maxEvents) : parsed;
}

export interface AuditEventSummary {
	readonly totalCompacts: number;
	readonly okCompacts: number;
	readonly errorCompacts: number;
	readonly timeoutCompacts: number;
	readonly totalExpectedTokenSavings: number;
	readonly cascadeCount: number;
	readonly byProvider: Readonly<Record<string, { compacts: number; ok: number; savedTokens: number; cascades: number }>>;
}

export function summarizeAuditEvents(events: readonly SmartCompactEventRecord[]): AuditEventSummary {
	let totalCompacts = 0;
	let okCompacts = 0;
	let errorCompacts = 0;
	let timeoutCompacts = 0;
	let totalExpectedTokenSavings = 0;
	let cascadeCount = 0;
	const byProvider: Record<string, { compacts: number; ok: number; savedTokens: number; cascades: number }> = {};

	const ensureProv = (prov: string) => {
		const key = prov || "unknown";
		let entry = byProvider[key];
		if (!entry) {
			entry = { compacts: 0, ok: 0, savedTokens: 0, cascades: 0 };
			byProvider[key] = entry;
		}
		return entry;
	};

	for (const ev of events) {
		const p = ensureProv(ev.provider);
		if (ev.kind === "pre_dispatch_compact") {
			totalCompacts += 1;
			p.compacts += 1;
			if (ev.outcome === "ok") {
				okCompacts += 1;
				p.ok += 1;
				const saved = Math.max(0, Math.round(ev.expectedTokenSavings));
				totalExpectedTokenSavings += saved;
				p.savedTokens += saved;
			} else if (ev.outcome === "timeout") {
				timeoutCompacts += 1;
			} else {
				errorCompacts += 1;
			}
		} else if (ev.kind === "cascade_detected") {
			cascadeCount += 1;
			p.cascades += 1;
		}
	}

	return {
		totalCompacts,
		okCompacts,
		errorCompacts,
		timeoutCompacts,
		totalExpectedTokenSavings,
		cascadeCount,
		byProvider,
	};
}

export interface CascadeTrackerState {
	autoCompactTimestamps: number[];
	lastCascadeAlertTs: number | null;
}

export interface CascadeEvaluationInput {
	readonly nowMs: number;
	readonly provider: string;
	readonly model: string | null;
	readonly contextTokens: number;
	readonly config: SmartCompactConfig;
	readonly tracker: CascadeTrackerState;
}

/**
 * Record one non-self-initiated compaction timestamp (deduplicating paired
 * `session_compact` / `auto_compaction_end` notifications) and return a
 * `CascadeAlert` when repeated low-context compactions exceed the configured threshold.
 */
export function recordAutoCompactionAndCheckCascade(
	input: CascadeEvaluationInput,
): CascadeAlert | null {
	const { nowMs, provider, model, contextTokens, config, tracker } = input;
	const lastTs = tracker.autoCompactTimestamps[tracker.autoCompactTimestamps.length - 1];
	if (lastTs !== undefined && Math.abs(nowMs - lastTs) < COMPACT_EVENT_DEDUP_MS) {
		return null;
	}

	if (
		config.cascadeMaxContextTokens > 0 &&
		contextTokens > 0 &&
		contextTokens > config.cascadeMaxContextTokens
	) {
		return null;
	}

	const windowMs = Math.max(1, config.cascadeWindowMin) * 60_000;
	const cutoff = nowMs - windowMs;
	tracker.autoCompactTimestamps = tracker.autoCompactTimestamps.filter(ts => ts >= cutoff);
	tracker.autoCompactTimestamps.push(nowMs);

	if (!config.cascadeGuardEnabled) return null;

	const minCount = Math.max(2, Math.floor(config.cascadeMinCount));
	if (tracker.autoCompactTimestamps.length < minCount) return null;

	const cooldownMs = Math.max(1, config.cascadeCooldownMin) * 60_000;
	if (tracker.lastCascadeAlertTs !== null && nowMs - tracker.lastCascadeAlertTs < cooldownMs) {
		return null;
	}

	const spanMin = Math.max(
		0.1,
		Math.round(((nowMs - tracker.autoCompactTimestamps[0]!) / 60_000) * 10) / 10,
	);
	tracker.lastCascadeAlertTs = nowMs;

	return {
		ts: nowMs,
		provider: provider || "unknown",
		model,
		contextTokens,
		count: tracker.autoCompactTimestamps.length,
		windowMin: spanMin,
	};
}

/**
 * Build the deterministic agent directive injected via `before_agent_start`
 * after a Snapcompact cascade is detected. Kept concise and ASCII-only to minimize UTF-8 byte cost.
 */
export function buildCascadeHandoffDirective(alert: CascadeAlert): string {
	const ctxLabel =
		alert.contextTokens >= 1_000
			? `${(alert.contextTokens / 1_000).toFixed(1)}k`
			: String(alert.contextTokens);
	return [
		`[AUTOMATIC GUARDRAIL — SNAPCOMPACT CASCADE DETECTED]`,
		`Telemetry: ${alert.count} automatic compactions in ${alert.windowMin} min on provider "${alert.provider}" at ~${ctxLabel} context tokens.`,
		`Root cause likelihood: broken checkpoint / provider replay or payload size limit loop. Continuing heavy work in this session wastes quota on repeated cold replays.`,
		``,
		`MANDATORY ACTIONS ON THIS TURN:`,
		`1. STOP starting new broad reads, heavy edits, or multi-step implementation loops in this session.`,
		`2. Briefly inform the user that a Snapcompact cascade was detected and ask 1-2 targeted questions ONLY if critical handoff details are missing (e.g. target HANDOFF.md path or exact next-session scope).`,
		`3. Follow the \`session-handoff\` skill to create or update a standalone on-disk HANDOFF.md (or the project's active STATE.md / COMPACTION_MEMORY.md) preserving verified facts, file paths, open tasks, verification commands, and constraints.`,
		`4. Output a ready-to-copy Boot Prompt so the user can immediately switch to a clean \`/new\` session without losing context.`,
	].join("\n");
}
