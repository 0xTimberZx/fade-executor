import { existsSync } from "node:fs";
import { DEFAULT_FADE_PARAMS, type FadeParams } from "./signal.js";
import type { RiskConfig } from "./risk.js";

export type VenueName = "dryrun" | "prdt" | "speedmarkets";

export interface ExecutorConfig {
  lead: string;
  targets: string[];
  params: FadeParams;
  /** Don't bet calls whose lead fell less than this (fraction; 0 = bet all). Same as the fade alerts' skip. */
  skipWeakLead: number;
  /** Don't bet calls whose signal bar closed in the top fifth of the coin's last 24h range. */
  skipTopOfRange: boolean;
  /** Don't bet calls whose coin's 5m MFI(14) at the signal bar is 60+ (a dump on buying flow). */
  skipHighMfi: boolean;
  risk: RiskConfig;
  venue: VenueName;
  ledgerPath: string;
  killFile: string;
  /** Seconds after each 5m close to wake (the exchange needs a moment to print the bar). */
  wakeOffsetSec: number;
  telegram: { token?: string; chatId?: string };
  onchain: {
    prdt: { rpcUrl?: string; contract?: string };
    speed: { rpcUrl?: string; contract?: string; maxBreakeven?: number };
    privateKey?: string;
    wallet?: string;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ExecutorConfig {
  const raw = (k: string): string | undefined => {
    const v = env[k];
    return v === undefined || v.trim() === "" ? undefined : v.trim();
  };
  const num = (k: string, d: number): number => {
    const v = raw(k);
    if (v === undefined) return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${k} must be a non-negative number, got "${v}"`);
    return n;
  };
  const killFile = raw("KILL_FILE") ?? "./data/KILL";
  const venueRaw = (raw("VENUE") ?? "dryrun").toLowerCase();
  if (venueRaw !== "dryrun" && venueRaw !== "prdt" && venueRaw !== "speedmarkets") {
    throw new Error(`VENUE must be dryrun, prdt or speedmarkets, got "${venueRaw}"`);
  }
  const venue = venueRaw as VenueName;
  // Breakeven at each venue's real payout: Speed Markets ~1.76x after its ~13.5% fees
  // on a 30-minute bet (read from the contract 2026-12-25), PRDT Pro 1.85x.
  const breakeven = venue === "speedmarkets" ? 0.567 : venue === "prdt" ? 0.541 : 0.526;
  const rec = raw("GATE_RECORD");
  let seed: { wins: number; settled: number } | undefined;
  if (rec !== undefined) {
    const m = /^(\d+)\s*\/\s*(\d+)$/.exec(rec);
    if (m === null || Number(m[1]) > Number(m[2])) throw new Error(`GATE_RECORD must be "wins/settled" from the fade watch report, got "${rec}"`);
    seed = { wins: Number(m[1]), settled: Number(m[2]) };
  }
  return {
    lead: (raw("LEAD") ?? "COREUSDT").toUpperCase(),
    // BTC only by default (owner's call, 2026-12-27) until ETH improves; TARGETS=BTCUSDT,ETHUSDT adds it back.
    targets: (raw("TARGETS") ?? "BTCUSDT").toUpperCase().split(",").map((s) => s.trim()).filter(Boolean),
    params: { ...DEFAULT_FADE_PARAMS },
    // Both skips on (owner's call, 2026-12-30), for the executor only: the alerts send weak-CORE
    // calls. At Speed Markets' 1.76x the BTC backtest (PeeperBot reports/fade-current-settings-2026-12-30.txt,
    // 2 years) lost $65 per $10 stake betting every call, +$42 skipping the top of the range, +$374 skipping both.
    // SKIP_WEAK_LEAD=off / SKIP_TOP_RANGE=off bet those calls again.
    skipWeakLead: skipWeakLeadFrom(raw("SKIP_WEAK_LEAD")),
    skipTopOfRange: (raw("SKIP_TOP_RANGE") ?? "on").toLowerCase() !== "off",
    // 5m MFI(14) 60+ skip (2027-01-01, matching the alerts): in the BTC backtest at 1.76x on top of
    // both skips, +$374 → +$470 per $10 stake over 2 years. SKIP_HIGH_MFI=off bets them again.
    skipHighMfi: (raw("SKIP_HIGH_MFI") ?? "on").toLowerCase() !== "off",
    risk: {
      // Live only when explicitly "true" AND a real venue is chosen.
      liveTrading: raw("LIVE_TRADING") === "true" && venue !== "dryrun",
      killed: raw("KILL_SWITCH") === "1" || existsSync(killFile),
      // Speed Markets needs a buy-in of at least $1.80 after ~13.5% fees: about $2.05 spent.
      stakeUsd: num("STAKE_USD", venue === "speedmarkets" ? 3 : 2),
      maxStakePerTrade: num("MAX_STAKE_PER_TRADE", 5),
      maxStakePerDay: num("MAX_STAKE_PER_DAY", 20),
      maxLossesPerDay: num("MAX_LOSSES_PER_DAY", 3),
      maxLateSec: num("MAX_LATE_SEC", 60),
      // The agreed standard before real money: 50+ settled calls, 95% floor above
      // the venue's breakeven. GATE_RECORD adds the fade watch's record (same setup).
      gate: { minCalls: Math.max(50, num("GATE_MIN_CALLS", 50)), breakeven, ...(seed ? { seed } : {}) },
      skipNyOpen: (raw("SKIP_NY_OPEN") ?? "on").toLowerCase() !== "off",
    },
    venue,
    ledgerPath: raw("LEDGER_PATH") ?? "./data/ledger.json",
    killFile,
    wakeOffsetSec: num("WAKE_OFFSET_SEC", 3),
    telegram: { token: raw("TELEGRAM_BOT_TOKEN"), chatId: raw("TELEGRAM_CHAT_ID") },
    onchain: {
      prdt: { rpcUrl: raw("PRDT_RPC_URL"), contract: raw("PRDT_CONTRACT") },
      speed: { rpcUrl: raw("SPEED_RPC_URL"), contract: raw("SPEED_MARKETS_AMM"), maxBreakeven: raw("SPEED_MAX_BREAKEVEN") ? num("SPEED_MAX_BREAKEVEN", 0.58) : undefined },
      privateKey: raw("WALLET_PRIVATE_KEY"),
      wallet: raw("WALLET_ADDRESS"),
    },
  };
}

/** A description of the config that is safe to print: no key, no token. */
export function describe(cfg: ExecutorConfig): string {
  const r = cfg.risk;
  return [
    `mode: ${r.killed ? "KILLED" : r.liveTrading ? `LIVE on ${cfg.venue} once the live gate passes (dry run until then)` : "DRY RUN"}`,
    `setup: ${cfg.lead} ≥ ${(cfg.params.leadMovePct * 100).toFixed(2)}% + ${cfg.targets.join("/")} ≥ ${(cfg.params.ownMovePct * 100).toFixed(2)}% dump over 30m → bet UP for 30m`,
    [cfg.skipWeakLead > 0 ? `skips CORE drops under ${(cfg.skipWeakLead * 100).toFixed(2)}%` : "bets weak CORE drops", cfg.skipTopOfRange ? "skips the top of the 24h range" : "bets the top of the 24h range", cfg.skipHighMfi ? "skips 5m MFI 60+" : "bets 5m MFI 60+"].join(" · "),
    `stake $${r.stakeUsd} · max $${r.maxStakePerTrade}/trade · $${r.maxStakePerDay}/day · stop after ${r.maxLossesPerDay} losses/day · skip if >${r.maxLateSec}s late`,
    `rules: 30-minute bets only · ${r.skipNyOpen ? "skips the NY open (09:00–10:30 ET)" : "trades the NY open"}` +
      (r.gate ? ` · live needs ${r.gate.minCalls}+ settled calls with a 95% floor above ${(r.gate.breakeven * 100).toFixed(1)}%` : ""),
    `wallet: ${cfg.onchain.wallet ?? "WALLET_ADDRESS not set"} · key: ${cfg.onchain.privateKey ? "set (hidden)" : "not set"} · telegram: ${cfg.telegram.token && cfg.telegram.chatId ? "on" : "off"}`,
  ].join("\n");
}

/** The one-line "I'm alive" ping sent when a run starts. No key, no token. */
export function onlineMessage(cfg: ExecutorConfig, forMinutes: number | undefined, now = Date.now()): string {
  const r = cfg.risk;
  const mode = r.killed ? "KILLED — no bets" : r.liveTrading ? `LIVE on ${cfg.venue} (after the live gate)` : "DRY RUN";
  const until =
    forMinutes === undefined ? "until stopped" : `until ~${new Date(now + forMinutes * 60_000).toISOString().slice(11, 16)} UTC`;
  return (
    `🟢 fade-executor online · ${mode}\n` +
    `watching ${cfg.targets.join("/")} with ${cfg.lead} · $${r.stakeUsd}/bet · max $${r.maxStakePerDay}/day · stop after ${r.maxLossesPerDay} losses\n` +
    `${until}`
  );
}

/** SKIP_WEAK_LEAD: unset/"on" = 1.67%, a percent ("1.6"), or "off"/"0" to bet every call. */
export function skipWeakLeadFrom(v: string | undefined): number {
  if (v === undefined || v.trim() === "") return 0.0167;
  if (/^(off|no|false|0+(\.0*)?)$/i.test(v.trim())) return 0;
  if (/^(on|yes|true)$/i.test(v.trim())) return 0.0167;
  const n = Number(v.trim().replace(/%$/, ""));
  if (Number.isFinite(n) && n > 0 && n < 10) return n / 100;
  throw new Error(`SKIP_WEAK_LEAD must be on, off, or a percent like 1.67; got "${v}"`);
}
