// The one setup this bot trades: CORE and BTC (or ETH) dumped TOGETHER over the
// last 30 minutes → bet the major bounces over the next 30.
//
// Copied from PeeperBot's fade watch, where it was backtested (540 days, OKX 5m
// candles, entry at the bar close: BTC 56.4%, ETH 57.3% vs 52.6% breakeven at a
// 1.9× payout) and then tracked live. Change these numbers only with a new
// backtest behind them.

import type { Candle } from "./feed.js";

export type Dir = "UP" | "DOWN";
export type FadeSide = "dump" | "pump" | "both";

export interface FadeParams {
  /** Bars in the move being faded (6 × 5m = 30 minutes). */
  windowBars: number;
  /** Bars the position is held (6 × 5m = 30 minutes). */
  holdBars: number;
  /** Minimum lead-asset move over the window (0.015 = 1.5%). */
  leadMovePct: number;
  /** Minimum target move the same way over the window (0.0015 = 0.15%). */
  ownMovePct: number;
  side: FadeSide;
}

export const DEFAULT_FADE_PARAMS: FadeParams = {
  windowBars: 6,
  holdBars: 6,
  leadMovePct: 0.015,
  ownMovePct: 0.0015,
  side: "dump",
};

export interface FadeSignal {
  /** Close time of the signal bar (ms). */
  barClose: number;
  bet: Dir;
  leadPct: number;
  ownPct: number;
  /** Target close at the signal bar — the backtest's entry price. */
  signalClose: number;
}

/**
 * Is the setup live on the most recent CLOSED bar? Bars still forming at `now`
 * are ignored, and the two series are matched on bar time so a missing candle
 * can never pair CORE's bar with a different BTC bar.
 */
export function evaluateFadeSignal(
  lead: readonly Candle[],
  target: readonly Candle[],
  params: FadeParams,
  now: number
): FadeSignal | null {
  const leadByTime = new Map(lead.filter((c) => c.closeTime < now).map((c) => [c.openTime, c]));
  const bars = target.filter((c) => c.closeTime < now && leadByTime.has(c.openTime)).sort((a, b) => a.openTime - b.openTime);
  const w = params.windowBars;
  const last = bars[bars.length - 1];
  const prior = bars[bars.length - 1 - w];
  if (last === undefined || prior === undefined) return null;
  // The window must be contiguous: w bars back must be exactly w bar-lengths ago.
  const barMs = last.closeTime - last.openTime + 1;
  if (last.openTime - prior.openTime !== w * barMs) return null;
  const ownPct = last.close / prior.close - 1;
  const leadPct = leadByTime.get(last.openTime)!.close / leadByTime.get(prior.openTime)!.close - 1;
  const d = ownPct > 0 ? 1 : -1;
  if (params.side !== "both" && (params.side === "dump" ? d !== -1 : d !== 1)) return null;
  if (ownPct * d < params.ownMovePct || leadPct * d < params.leadMovePct) return null;
  return { barClose: last.closeTime, bet: d === 1 ? "DOWN" : "UP", leadPct, ownPct, signalClose: last.close };
}
