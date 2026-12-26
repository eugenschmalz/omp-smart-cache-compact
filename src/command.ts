/**
 * `/cache-ttl` interactive command handler and status formatter.
 *
 * Extracted from `index.ts` to keep every module cohesive and strictly under 300 lines.
 */

import { readRecentEvents, summarizeAuditEvents } from "./audit.js";
import { mergeEffectiveConfig, scanHistoricalSessionPauses } from "./store.js";
import {
	computeBreakevenProb,
	computeEffectiveTtlMin,
	summarizeProviderBuckets,
	utcBucketOf,
} from "./survival.js";
import {
	type CachePauseSample,
	type OmpExtensionAPI,
	type OmpExtensionContext,
	type PersistedStatsStore,
	UTC_BUCKET_LABELS,
	UTC_BUCKETS,
} from "./types.js";

export function formatTokensShort(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(Math.round(n));
}

export function parseTokenCountArg(raw: string): number | null {
	const m = /^(\d+(?:\.\d+)?)\s*(k|m)?$/iu.exec(raw.trim());
	if (!m) return null;
	const base = Number(m[1]);
	const unit = (m[2] ?? "").toLowerCase();
	const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
	const val = Math.round(base * mult);
	return Number.isFinite(val) && val >= 20_000 ? val : null;
}

export interface CommandDeps {
	readonly pi: OmpExtensionAPI;
	readonly sessionsDir: string;
	readonly eventsPath: string;
	readonly nowFn: () => number;
	getStore(): PersistedStatsStore;
	setStore(next: PersistedStatsStore): void;
	getLiveContextTokens(ctx: OmpExtensionContext): number;
}

export function registerCacheTtlCommand(deps: CommandDeps): void {
	const { pi, sessionsDir, eventsPath, nowFn } = deps;

	const notify = (
		ctx: OmpExtensionContext,
		text: string,
		level: "info" | "warning" | "error" = "info",
	): void => {
		if (ctx.hasUI) ctx.ui?.notify(text, level);
	};

	pi.registerCommand("cache-ttl", {
		description:
			"Inspect or configure adaptive per-provider & UTC time-of-day prompt-cache TTL and cold-cache snapcompact",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sub = (tokens[0] ?? "status").toLowerCase();
			const store = deps.getStore();
			const cfg = mergeEffectiveConfig(store.config);

			if (sub === "help") {
				const help = [
					"Smart Cache Compact — Commands:",
					"  /cache-ttl                             Show live per-provider & UTC TTL table + audit summary",
					"  /cache-ttl log [N]                     Show last N recorded compaction/cascade events (default 10)",
					"  /cache-ttl on | off                    Enable or disable automatic cold-cache snapcompact",
					"  /cache-ttl cascade on | off            Enable or disable Snapcompact cascade handoff guard",
					"  /cache-ttl min-tokens <N|Nk>           Set minimum context trigger (e.g. 100k, 120000)",
					"  /cache-ttl override <prov> <min|auto>  Pin or clear manual TTL minutes for a provider",
					"  /cache-ttl reseed                      Re-scan historical session logs to refresh curves",
				].join("\n");
				pi.sendMessage?.(
					{
						customType: "smart-cache-compact",
						content: help,
						display: true,
						excludeFromContext: true,
					},
					{ triggerTurn: false },
				);
				notify(ctx, help, "info");
				return;
			}

			if (sub === "on" || sub === "off") {
				const enabled = sub === "on";
				deps.setStore({
					...store,
					updatedAt: nowFn(),
					config: { ...store.config, enabled },
				});
				notify(ctx, `Smart Cache Compact: ${enabled ? "ON" : "OFF"}`, "info");
				return;
			}

			if (sub === "cascade") {
				const mode = (tokens[1] ?? "").toLowerCase();
				if (mode !== "on" && mode !== "off") {
					notify(ctx, "Usage: /cache-ttl cascade on | off", "warning");
					return;
				}
				const cascadeGuardEnabled = mode === "on";
				deps.setStore({
					...store,
					updatedAt: nowFn(),
					config: { ...store.config, cascadeGuardEnabled },
				});
				notify(ctx, `Smart Cache Compact Cascade Guard: ${cascadeGuardEnabled ? "ON" : "OFF"}`, "info");
				return;
			}

			if (sub === "log") {
				const requested = Number(tokens[1] ?? "10");
				const limit = Number.isFinite(requested) && requested > 0 ? Math.min(50, Math.floor(requested)) : 10;
				const allEvents = readRecentEvents(eventsPath, 500);
				const summary = summarizeAuditEvents(allEvents);
				const recent = allEvents.slice(-limit).reverse();
				const logLines: string[] = [
					`📋 Smart Cache Compact Audit Log (${eventsPath})`,
					`Totals: ${summary.totalCompacts} pre-dispatch (${summary.okCompacts} ok, ${summary.errorCompacts} err, ${summary.timeoutCompacts} timeout) | Est. saved: ~${formatTokensShort(summary.totalExpectedTokenSavings)} tok | Cascades: ${summary.cascadeCount}`,
					"",
				];
				if (recent.length === 0) {
					logLines.push("No recorded events yet.");
				} else {
					for (const ev of recent) {
						const stamp = ev.iso.slice(0, 19).replace("T", " ");
						if (ev.kind === "pre_dispatch_compact") {
							logLines.push(
								`• [${stamp}Z] COMPACT ${ev.outcome.toUpperCase()} | ${ev.provider} | ctx=${formatTokensShort(ev.contextTokens)} | gap=${ev.gapMin.toFixed(1)}m | reason=${ev.reason} | estSave=~${formatTokensShort(Math.max(0, ev.expectedTokenSavings))}`,
							);
						} else {
							logLines.push(
								`• [${stamp}Z] CASCADE | ${ev.provider} | ${ev.cascadeCount}x in ${ev.windowMin}m at ctx=${formatTokensShort(ev.contextTokens)} | hookInjected=${ev.hookInjected}`,
							);
						}
					}
				}
				pi.sendMessage?.(
					{
						customType: "smart-cache-compact",
						content: logLines.join("\n"),
						display: true,
						excludeFromContext: true,
					},
					{ triggerTurn: false },
				);
				notify(ctx, `Smart Cache Compact: ${allEvents.length} audit event(s) recorded.`, "info");
				return;
			}

			if (sub === "min-tokens") {
				const parsed = parseTokenCountArg(tokens[1] ?? "");
				if (parsed === null) {
					notify(ctx, "Usage: /cache-ttl min-tokens <number >= 20000, e.g. 100k>", "warning");
					return;
				}
				deps.setStore({
					...store,
					updatedAt: nowFn(),
					config: { ...store.config, minContextTokens: parsed },
				});
				notify(
					ctx,
					`Smart Cache Compact: minContextTokens set to ${formatTokensShort(parsed)}`,
					"info",
				);
				return;
			}

			if (sub === "override") {
				const targetProv = tokens[1]?.trim();
				const valSpec = tokens[2]?.trim().toLowerCase();
				if (!targetProv || !valSpec) {
					notify(ctx, "Usage: /cache-ttl override <provider> <minutes|auto>", "warning");
					return;
				}
				const nextOverrides = { ...(store.config.providerTtlOverridesMin ?? {}) };
				if (valSpec === "auto" || valSpec === "clear") {
					delete nextOverrides[targetProv];
				} else {
					const mins = Number(valSpec);
					if (!Number.isFinite(mins) || mins <= 0 || mins > 360) {
						notify(ctx, "Override minutes must be between 1 and 360, or 'auto'.", "warning");
						return;
					}
					nextOverrides[targetProv] = mins;
				}
				deps.setStore({
					...store,
					updatedAt: nowFn(),
					config: { ...store.config, providerTtlOverridesMin: nextOverrides },
				});
				notify(ctx, `Smart Cache Compact: ${targetProv} TTL -> ${valSpec}`, "info");
				return;
			}

			if (sub === "reseed") {
				const seeded = scanHistoricalSessionPauses(sessionsDir, cfg.maxSamplesPerProvider);
				const merged: Record<string, CachePauseSample[]> = { ...store.providers };
				for (const [prov, list] of Object.entries(seeded)) {
					const combined = [...(merged[prov] ?? []), ...list];
					const byKey = new Map<string, CachePauseSample>();
					for (const s of combined) byKey.set(`${s.ts}:${s.gapMin}:${s.hit}`, s);
					merged[prov] = [...byKey.values()]
						.sort((a, b) => a.ts - b.ts)
						.slice(-cfg.maxSamplesPerProvider);
				}
				deps.setStore({
					...store,
					bootstrappedAt: nowFn(),
					updatedAt: nowFn(),
					providers: merged,
				});
				const total = Object.values(merged).reduce((acc, l) => acc + l.length, 0);
				notify(
					ctx,
					`Smart Cache Compact: reseeded ${total} samples across ${Object.keys(merged).length} provider(s).`,
					"info",
				);
				return;
			}

			const nowMs = nowFn();
			const utcHour = new Date(nowMs).getUTCHours();
			const activeBucket = utcBucketOf(utcHour);
			const liveCtx = Math.max(cfg.minContextTokens, deps.getLiveContextTokens(ctx));
			const breakevenPct = Math.round(computeBreakevenProb(liveCtx, cfg) * 100);

			const knownProviders = new Set<string>(Object.keys(store.providers));
			if (ctx.model?.provider) knownProviders.add(ctx.model.provider);

			const recentEvents = readRecentEvents(eventsPath, 500);
			const auditSummary = summarizeAuditEvents(recentEvents);
			const lines: string[] = [
				`📸 Smart Cache Compact: ${cfg.enabled ? "ON" : "OFF"} | Cascade Guard: ${cfg.cascadeGuardEnabled ? `ON (${cfg.cascadeMinCount}x/${cfg.cascadeWindowMin}m <=${formatTokensShort(cfg.cascadeMaxContextTokens)})` : "OFF"}`,
				`Trigger >= ${formatTokensShort(cfg.minContextTokens)} | Ref Context: ${formatTokensShort(liveCtx)} (Breakeven P*=${breakevenPct}%) | Window: ${UTC_BUCKET_LABELS[activeBucket]} (${String(utcHour).padStart(2, "0")}:00 UTC)`,
				`Audit Log: ${auditSummary.totalCompacts} pre-dispatch (${auditSummary.okCompacts} ok, ${auditSummary.errorCompacts + auditSummary.timeoutCompacts} failed) | Est. saved: ~${formatTokensShort(auditSummary.totalExpectedTokenSavings)} tok | Cascades: ${auditSummary.cascadeCount}`,
				"",
			];

			if (knownProviders.size === 0) {
				lines.push(`No provider samples yet (prior default TTL: ${cfg.defaultPriorTtlMin}m).`);
			} else {
				for (const prov of [...knownProviders].sort()) {
					const samples = store.providers[prov] ?? [];
					const hits = samples.filter(s => s.hit).length;
					const hitPct = samples.length > 0 ? ((hits / samples.length) * 100).toFixed(1) : "—";
					const nowTtl = computeEffectiveTtlMin(samples, utcHour, liveCtx, cfg, prov);
					const overrideTag =
						cfg.providerTtlOverridesMin[prov] !== undefined ? " [manual override]" : "";
					const buckets = summarizeProviderBuckets(prov, samples, liveCtx, cfg);
					const bucketSummary = UTC_BUCKETS.map(
						b => `${b.replace("utc_", "")}h:${buckets[b].ttlMin.toFixed(0)}m(n=${buckets[b].samples})`,
					).join(" | ");
					lines.push(
						`• ${prov}${overrideTag}: Now TTL = ${nowTtl.toFixed(1)}m | samples=${samples.length} (warm=${hitPct}%)`,
						`    UTC windows -> ${bucketSummary}`,
					);
				}
			}

			pi.sendMessage?.(
				{
					customType: "smart-cache-compact",
					content: lines.join("\n"),
					display: true,
					excludeFromContext: true,
				},
				{ triggerTurn: false },
			);
			notify(
				ctx,
				`Smart Cache Compact [${cfg.enabled ? "ON" : "OFF"}]: ${knownProviders.size} provider(s) tracked (window ${UTC_BUCKET_LABELS[activeBucket]}).`,
				"info",
			);
		},
	});
}
