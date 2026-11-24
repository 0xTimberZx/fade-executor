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
  if (!cfg.liveTrading) return { ok: true, live: false };
  if (intent.stake > cfg.maxStakePerTrade) return { ok: false, reason: `stake ${intent.stake} is over MAX_STAKE_PER_TRADE ${cfg.maxStakePerTrade}` };
  if (stakedToday(ledger, now) + intent.stake > cfg.maxStakePerDay) {
    return { ok: false, reason: `MAX_STAKE_PER_DAY ${cfg.maxStakePerDay} would be exceeded` };
  }
  return { ok: true, live: true };
}
