/**
 * The callout rewards program: your own log of calls, what tailed them, and what paid.
 *
 * This is bookkeeping, not a feed. Nothing here talks to the app's API — the program's
 * terms (rate, multipliers, reward window, weekly cap) are *your* notes about how the
 * program currently works, held in state/callout-settings.json and editable from the
 * Playbook tab. They are assumptions, not quoted terms, so every number this module
 * derives is an estimate and is labelled as one in the UI.
 *
 * Storage mirrors report.ts: append-only JSONL, folded by id on read. A resolve or an
 * edit appends a patch rather than rewriting the file, so a crash mid-write costs one
 * line instead of the whole log.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
const DIR = process.env.STATE_DIR ?? "state";
const LOG = `${DIR}/callouts.jsonl`;
const SETTINGS = `${DIR}/callout-settings.json`;
export const DEFAULT_SETTINGS = {
    rewardRatePct: 1,
    multipliers: { standard: 1, boosted: 2, promo: 4 },
    promoLabel: "Base projects",
    weeklyCap: 10,
    weeklyWarnAt: 8,
    windowStartHour: 15,
    windowEndHour: 16,
    diamondHitRate: 0.5,
    payOnLossFraction: 0,
    eligibility: { accountVerified: false, funded: false, tradeCount: 0, tradeTarget: 10 },
};
export function loadSettings() {
    if (!existsSync(SETTINGS))
        return DEFAULT_SETTINGS;
    try {
        const raw = JSON.parse(readFileSync(SETTINGS, "utf8"));
        // Shallow merge would drop a nested default when an older file predates a field.
        return {
            ...DEFAULT_SETTINGS, ...raw,
            multipliers: { ...DEFAULT_SETTINGS.multipliers, ...(raw.multipliers ?? {}) },
            eligibility: { ...DEFAULT_SETTINGS.eligibility, ...(raw.eligibility ?? {}) },
        };
    }
    catch {
        return DEFAULT_SETTINGS;
    }
}
export function saveSettings(patch) {
    const cur = loadSettings();
    const next = {
        ...cur, ...patch,
        multipliers: { ...cur.multipliers, ...(patch.multipliers ?? {}) },
        eligibility: { ...cur.eligibility, ...(patch.eligibility ?? {}) },
    };
    mkdirSync(DIR, { recursive: true });
    writeFileSync(SETTINGS, JSON.stringify(next, null, 2));
    return next;
}
export function loadCallouts() {
    if (!existsSync(LOG))
        return [];
    const byId = new Map();
    for (const line of readFileSync(LOG, "utf8").split("\n")) {
        if (!line.trim())
            continue;
        // One truncated line must not blank the log, same as the evaluation log.
        try {
            const row = JSON.parse(line);
            if (!row?.id)
                continue;
            byId.set(row.id, { ...byId.get(row.id), ...row });
        }
        catch { /* skip */ }
    }
    return [...byId.values()].filter((c) => !c.deleted).sort((a, b) => b.calledAt - a.calledAt);
}
const CHAINS = ["solana", "base", "robinhood", "bsc"];
const EDGES = ["standard", "boosted", "promo"];
const OUTCOMES = ["pending", "profit", "loss"];
const str = (v, max) => String(v ?? "").trim().slice(0, max);
const nonNeg = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
/**
 * Everything below arrives over HTTP, so nothing is trusted: enums are whitelisted,
 * numbers are coerced and floored at zero, strings are length-capped, and unknown keys
 * are dropped rather than persisted.
 */
export function normalize(input, base) {
    const id = str(input.id, 64) || base?.id || `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const pick = (allowed, v, dflt) => allowed.includes(v) ? v : dflt;
    const calledAt = Number(input.calledAt);
    return {
        id,
        at: base?.at ?? Date.now(),
        calledAt: Number.isFinite(calledAt) && calledAt > 0 ? calledAt : base?.calledAt ?? Date.now(),
        token: {
            symbol: str(input.symbol ?? base?.token.symbol, 24) || "—",
            address: str(input.address ?? base?.token.address, 96) || undefined,
        },
        chain: pick(CHAINS, input.chain, base?.chain ?? "solana"),
        mcapAtCallUsd: nonNeg(input.mcapAtCallUsd ?? base?.mcapAtCallUsd) || undefined,
        entryUsd: nonNeg(input.entryUsd ?? base?.entryUsd) || undefined,
        edge: pick(EDGES, input.edge, base?.edge ?? "standard"),
        tailVolumeUsd: nonNeg(input.tailVolumeUsd ?? base?.tailVolumeUsd),
        tailers: Array.isArray(input.tailers)
            ? input.tailers.map((t) => str(t, 48)).filter(Boolean).slice(0, 40)
            : base?.tailers ?? [],
        reciprocal: input.reciprocal === undefined ? base?.reciprocal ?? false : Boolean(input.reciprocal),
        outcome: pick(OUTCOMES, input.outcome, base?.outcome ?? "pending"),
        notes: str(input.notes ?? base?.notes, 400) || undefined,
    };
}
function append(row) {
    mkdirSync(DIR, { recursive: true });
    appendFileSync(LOG, JSON.stringify(row) + "\n");
}
export function createCallout(input) {
    const row = normalize(input);
    append(row);
    return row;
}
export function updateCallout(input) {
    const id = str(input.id, 64);
    const base = loadCallouts().find((c) => c.id === id);
    if (!base)
        return null;
    const row = normalize({ ...input, id }, base);
    append(row);
    return row;
}
export function deleteCallout(id) {
    if (!loadCallouts().some((c) => c.id === id))
        return false;
    append({ id, deleted: true });
    return true;
}
/** Monday 00:00 local. The cap is per week, and a Sunday-start week would mis-bucket it. */
export function weekStart(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d.getTime();
}
export const multiplierFor = (c, s) => s.multipliers[c.edge] ?? 1;
/**
 * What a call is worth, on the model in settings. Pending rows are projected at full
 * value because the next-day check hasn't run yet — projected and earned are kept apart
 * everywhere so an unresolved week never reads as money already banked.
 */
export function estimate(c, s) {
    const gross = c.tailVolumeUsd * (s.rewardRatePct / 100) * multiplierFor(c, s);
    if (c.outcome === "profit")
        return gross;
    if (c.outcome === "loss")
        return gross * s.payOnLossFraction;
    return gross;
}
export const inWindow = (ts, s) => {
    const h = new Date(ts).getHours();
    return h >= s.windowStartHour && h < s.windowEndHour;
};
/**
 * Patterns that make a real account look like a farm. Both are about the shape of who
 * tails you, not about volume: a closed reciprocal loop and a single handle on nearly
 * every call are the two things you can see from your own log before anyone flags them.
 */
function farmRisk(rows) {
    const flags = [];
    const recip = rows.filter((c) => c.reciprocal);
    if (recip.length)
        flags.push({
            name: "cross-tailed calls",
            detail: `${recip.length} call${recip.length === 1 ? "" : "s"} marked reciprocal — you tailed a handle that tails you. This is the pattern that reads as a farm.`,
        });
    const recent = rows.slice(0, 10);
    const counts = new Map();
    for (const c of recent)
        for (const t of new Set(c.tailers))
            counts.set(t, (counts.get(t) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top && recent.length >= 4 && top[1] / recent.length >= 0.7)
        flags.push({
            name: "tail concentration",
            detail: `${top[0]} tailed ${top[1]} of your last ${recent.length} calls (${Math.round(top[1] / recent.length * 100)}%). Widen the distribution list.`,
        });
    return flags;
}
export function calloutStats(rows, s) {
    const wk = weekStart(Date.now());
    const thisWeek = rows.filter((c) => c.calledAt >= wk);
    const resolved = rows.filter((c) => c.outcome !== "pending");
    const wins = resolved.filter((c) => c.outcome === "profit");
    const hitRate = resolved.length ? wins.length / resolved.length : null;
    const earned = resolved.reduce((n, c) => n + estimate(c, s), 0);
    const projected = rows.filter((c) => c.outcome === "pending").reduce((n, c) => n + estimate(c, s), 0);
    const e = s.eligibility;
    const gates = [
        { name: "official account", passed: e.accountVerified, detail: e.accountVerified ? "verified" : "not confirmed yet" },
        { name: "funds deposited", passed: e.funded, detail: e.funded ? "funded" : "deposit before calling" },
        { name: "real trade history", passed: e.tradeCount >= e.tradeTarget, detail: `${e.tradeCount} of ${e.tradeTarget} trades` },
    ];
    const flags = farmRisk(rows);
    const capOk = thisWeek.length <= s.weeklyCap;
    // Diamond needs performance *and* restraint: a good hit rate on a spammed week, or a
    // thin week of calls that never resolved, is not evidence of either.
    const pot = hitRate === null ? "unknown"
        : hitRate >= s.diamondHitRate && capOk && !flags.length ? "diamond" : "degen";
    return {
        total: rows.length,
        thisWeek: thisWeek.length,
        weekStart: wk,
        capOk,
        resolved: resolved.length,
        pending: rows.length - resolved.length,
        wins: wins.length,
        hitRate,
        tailVolumeUsd: rows.reduce((n, c) => n + c.tailVolumeUsd, 0),
        earnedUsd: earned,
        projectedUsd: projected,
        avgTailUsd: rows.length ? rows.reduce((n, c) => n + c.tailVolumeUsd, 0) / rows.length : 0,
        pot,
        flags,
        gates,
        eligible: gates.every((g) => g.passed),
        windowOpen: inWindow(Date.now(), s),
    };
}
//# sourceMappingURL=callouts.js.map