// Every rule that stands between a signal and real money. Pure: given the
// config, the ledger and the clock, say yes or no and why. The executor calls
// this before EVERY bet — live or dry-run — so a dry run proves the same rules
// that will guard the live bot.

import type { Dir } from "./signal.js";

export interface RiskConfig {
  /** Master switch. Anything but true = dry run, whatever else is set. */
  liveTrading: boolean;
  /** Kill switch is on (env KILL_SWITCH=1 or the kill file exists). */
  killed: boolean;
  stakeUsd: number;
  maxStakePerTrade: number;
  maxStakePerDay: number;
  /** Stop for the rest of the UTC day after this many settled losses. */
  maxLossesPerDay: number;
  /** Skip a signal found later than this after its bar closed (the edge is in the close). */
  maxLateSec: number;
  /**
   * Live only once the executor's own settled record (dry run included) has at
   * least `minCalls` calls AND its 95% Wilson floor beats `breakeven`. Below
   * that the bot keeps dry-running, whatever LIVE_TRADING says.
   */
  gate?: Gate;
  /** Skip setups at the NY open (weekdays 09:00–10:30 New York): ~breakeven in testing. */
  skipNyOpen?: boolean;
}

export interface Gate {
  minCalls: number;
  breakeven: number;
  /** PeeperBot's fade-watch record (same setup), counted with this bot's own: GATE_RECORD="wins/settled". */
  seed?: { wins: number; settled: number };
}

/** 95% Wilson lower bound on a win rate. */
export function wilsonLower(wins: number, n: number, z = 1.96): number {
  if (n === 0) return 0;
  const p = wins / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return (c - m) / d;
}

export interface GateStatus {
  passed: boolean;
  settled: number;
  wins: number;
  floor: number;
  minCalls: number;
  breakeven: number;
}

/** Has the executor's own record earned live trading? */
export function gateStatus(ledger: readonly LedgerEntry[], gate: Gate): GateStatus {
  const own = ledger.filter((e) => e.stake > 0 && e.result !== undefined);
  const n = own.length + (gate.seed?.settled ?? 0);
  const wins = own.filter((e) => e.result === "won").length + (gate.seed?.wins ?? 0);
  const floor = wilsonLower(wins, n);
  return { passed: n >= gate.minCalls && floor > gate.breakeven, settled: n, wins, floor, minCalls: gate.minCalls, breakeven: gate.breakeven };
}

export function describeGate(g: GateStatus): string {
  const rate = g.settled === 0 ? "—" : `${((g.wins / g.settled) * 100).toFixed(1)}%`;
  return (
    `live gate: ${g.passed ? "PASSED" : "not yet"} · ${g.settled}/${g.minCalls} settled · won ${rate} · ` +
    `95% floor ${(g.floor * 100).toFixed(1)}% vs ${(g.breakeven * 100).toFixed(1)}% needed`
  );
}

/** Weekdays 09:00–10:30 in New York (DST-aware). */
export function inNyOpen(t: number): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(t));
  const get = (k: string): string => parts.find((p) => p.type === k)?.value ?? "";
  if (get("weekday") === "Sat" || get("weekday") === "Sun") return false;
  const min = Number(get("hour")) * 60 + Number(get("minute"));
  return min >= 9 * 60 && min < 10 * 60 + 30;
}

export interface LedgerEntry {
  id: string; // symbol@barClose
  ts: number; // when the bet was placed (or would have been)
  symbol: string;
  bet: Dir;
  stake: number;
  live: boolean;
  entryPrice: number;
  settleAt: number;
  venue: string;
  ref?: string; // venue reference (tx hash) for a live bet
  /** Set once settled: won / lost from price at settle (flat = lost). */
  result?: "won" | "lost";
  settlePrice?: number;
}

export interface Intent {
  id: string;
  symbol: string;
  bet: Dir;
  stake: number;
  barClose: number;
}

export type Verdict = { ok: true; live: boolean } | { ok: false; reason: string };

const DAY = 86_400_000;
const dayStart = (t: number): number => Math.floor(t / DAY) * DAY;

/** Live stake already committed in the current UTC day. */
export function stakedToday(ledger: readonly LedgerEntry[], now: number): number {
  const from = dayStart(now);
  return ledger.filter((e) => e.live && e.ts >= from).reduce((a, e) => a + e.stake, 0);
}

export function lossesToday(ledger: readonly LedgerEntry[], now: number): number {
  const from = dayStart(now);
  return ledger.filter((e) => e.result === "lost" && e.settleAt >= from).length;
}

export function check(intent: Intent, cfg: RiskConfig, ledger: readonly LedgerEntry[], now: number): Verdict {
  if (cfg.killed) return { ok: false, reason: "kill switch is on" };
  if (ledger.some((e) => e.id === intent.id)) return { ok: false, reason: "already handled this bar" };
  // One position per symbol at a time, exactly as the backtest counted trades.
  if (ledger.some((e) => e.symbol === intent.symbol && e.settleAt > now)) return { ok: false, reason: `a ${intent.symbol} position is still open` };
  const lateSec = (now - intent.barClose) / 1000;
  if (lateSec > cfg.maxLateSec) return { ok: false, reason: `signal is ${Math.round(lateSec)}s old (max ${cfg.maxLateSec}s): too late to be the tested trade` };
  if (lossesToday(ledger, now) >= cfg.maxLossesPerDay) return { ok: false, reason: `${cfg.maxLossesPerDay} losses today: stopped until 00:00 UTC` };
  if (!(intent.stake > 0)) return { ok: false, reason: "stake must be positive" };
  // Dry runs skip it too, so the dry-run record is the record of what would go live.
  if (cfg.skipNyOpen === true && inNyOpen(now)) return { ok: false, reason: "NY open window (09:00–10:30 ET): about breakeven in testing" };
  if (!cfg.liveTrading) return { ok: true, live: false };
  if (cfg.gate !== undefined) {
    const g = gateStatus(ledger, cfg.gate);
    // Not a refusal: keep recording dry-run picks until the record earns it.
    if (!g.passed) return { ok: true, live: false };
  }
  if (intent.stake > cfg.maxStakePerTrade) return { ok: false, reason: `stake ${intent.stake} is over MAX_STAKE_PER_TRADE ${cfg.maxStakePerTrade}` };
  if (stakedToday(ledger, now) + intent.stake > cfg.maxStakePerDay) {
    return { ok: false, reason: `MAX_STAKE_PER_DAY ${cfg.maxStakePerDay} would be exceeded` };
  }
  return { ok: true, live: true };
}
