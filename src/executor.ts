// The loop: wake just after every 5m close, look for the setup, run every risk
// rule, then bet (live) or record what it would have bet (dry run). After each
// position's 30 minutes it scores the result from price, so the daily-loss stop
// and the record work the same way live and dry.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { Candle, Interval } from "./feed.js";
import type { AlertDispatcher } from "./alerts.js";
import type { ExecutorConfig } from "./config.js";
import { evaluateFadeSignal } from "./signal.js";
import { check, describeGate, gateStatus, lossesToday, stakedToday, type LedgerEntry } from "./risk.js";
import type { Venue } from "./venues/types.js";

export type Fetch = (symbol: string, interval: Interval, limit: number, endTime?: number) => Promise<Candle[]>;

const BAR_MS = 5 * 60_000;
const hhmm = (t: number): string => new Date(t).toISOString().slice(11, 16);
const fmt = (x: number): string => x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 1 : 4 });

export class Ledger {
  constructor(private readonly path: string) {}
  read(): LedgerEntry[] {
    try {
      const v = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      return Array.isArray(v) ? (v as LedgerEntry[]) : [];
    } catch {
      return [];
    }
  }
  write(entries: LedgerEntry[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(entries, null, 2));
  }
}

export class Executor {
  private running = false;
  private readonly ledger: Ledger;

  constructor(
    private readonly cfg: ExecutorConfig,
    private readonly venue: Venue | null,
    private readonly dispatcher: AlertDispatcher,
    private readonly fetch: Fetch
  ) {
    this.ledger = new Ledger(cfg.ledgerPath);
  }

  private async notify(symbol: string, text: string, now: number): Promise<void> {
    await this.dispatcher.dispatch({
      symbol, timeframeMin: 30, direction: "NONE", confidence: 0, entryPrice: 0,
      reason: text, strategy: "fade-executor", live: this.cfg.risk.liveTrading, ts: now, kind: "info",
    });
  }

  /** Re-read the kill switch every tick, so creating the kill file stops the next bet. */
  private killed(): boolean {
    return this.cfg.risk.killed || existsSync(this.cfg.killFile);
  }

  /** One pass at a 5m close. Returns false if the bar hasn't printed yet (caller retries). */
  async tick(now: number): Promise<boolean> {
    const limit = this.cfg.params.windowBars + 4;
    // The top-of-range skip needs the coin's last 24 hours (288 bars) too.
    const tLimit = Math.max(limit, this.cfg.skipTopOfRange ? RANGE_BARS + 4 : 0, this.cfg.skipHighMfi ? MFI_BARS + 6 : 0);
    const [lead, ...targets] = await Promise.all([this.cfg.lead, ...this.cfg.targets].map((s, i) => this.fetch(s, "5m", i === 0 ? limit : tLimit)));
    const expectedClose = Math.floor(now / BAR_MS) * BAR_MS - 1;
    const fresh = (cs: readonly Candle[]): boolean => cs.some((c) => c.closeTime === expectedClose);
    if (!fresh(lead!) || !targets.every(fresh)) return false;

    const holdMs = this.cfg.params.holdBars * BAR_MS;
    for (let k = 0; k < this.cfg.targets.length; k++) {
      const symbol = this.cfg.targets[k]!;
      const candles = targets[k]!;
      const sig = evaluateFadeSignal(lead!, candles, this.cfg.params, now);
      if (sig === null) continue;
      const ledger = this.ledger.read();
      const pos = this.cfg.skipTopOfRange ? rangePos(candles, sig.barClose) : null;
      const mfiNow = this.cfg.skipHighMfi ? mfi14(candles, sig.barClose) : null;
      const why =
        this.cfg.skipWeakLead > 0 && Math.abs(sig.leadPct) < this.cfg.skipWeakLead
          ? { venue: "skipped (weak CORE)", log: `CORE fell ${(Math.abs(sig.leadPct) * 100).toFixed(2)}%, under the ${(this.cfg.skipWeakLead * 100).toFixed(2)}% line` }
          : pos !== null && pos >= TOP_OF_RANGE
            ? { venue: "skipped (top of range)", log: `${(pos * 100).toFixed(0)}% up the 24h range (top fifth)` }
            : mfiNow !== null && mfiNow >= MFI_HIGH
              ? { venue: "skipped (high MFI)", log: `5m MFI(14) ${mfiNow.toFixed(0)}, still buying flow` }
              : null;
      if (why !== null) {
        // Not bet. Record the bar (stake 0) so it is handled once and, like the alerts,
        // the same dump can't fire a later bet inside this call's 30 minutes.
        const id = `${symbol}@${sig.barClose}`;
        if (!ledger.some((x) => x.id === id) && !ledger.some((x) => x.symbol === symbol && x.settleAt > now)) {
          const px = candles[candles.length - 1]?.close ?? sig.signalClose;
          this.ledger.write([...ledger, { id, ts: now, symbol, bet: sig.bet, stake: 0, live: false, entryPrice: px, settleAt: now + holdMs, venue: why.venue }]);
          console.log(`[executor] ${symbol} setup at ${hhmm(sig.barClose + 1)} UTC skipped: ${why.log}`);
        }
        continue;
      }
      const intent = { id: `${symbol}@${sig.barClose}`, symbol, bet: sig.bet, stake: this.cfg.risk.stakeUsd, barClose: sig.barClose };
      const verdict = check(intent, { ...this.cfg.risk, killed: this.killed() }, ledger, now);
      if (!verdict.ok) {
        console.log(`[executor] ${symbol} setup at ${hhmm(sig.barClose + 1)} UTC skipped: ${verdict.reason}`);
        if (verdict.reason !== "already handled this bar" && !verdict.reason.includes("still open")) {
          await this.notify(symbol, `⛔ ${symbol} fade setup skipped: ${verdict.reason}.`, now);
        }
        continue;
      }
      const entryPrice = candles[candles.length - 1]?.close ?? sig.signalClose;
      const entry: LedgerEntry = {
        id: intent.id, ts: now, symbol, bet: sig.bet, stake: intent.stake, live: verdict.live,
        entryPrice, settleAt: now + holdMs, venue: verdict.live ? this.venue?.name ?? "none" : "dryrun",
      };
      if (verdict.live) {
        try {
          if (this.venue === null) throw new Error("no venue configured");
          // The tested edge is a 30-minute hold; at 15 minutes it is below breakeven.
          if (holdMs !== 30 * 60_000) throw new Error(`hold is ${holdMs / 60_000} min: only 30-minute bets are allowed`);
          this.venue.assertReady();
          entry.ref = await this.venue.placeBet({ symbol, bet: sig.bet, stakeUsd: intent.stake, holdMin: holdMs / 60_000, price: entryPrice });
        } catch (err) {
          // Record the bar as handled (stake 0, not live) so a failure is never retried into a late entry.
          this.ledger.write([...ledger, { ...entry, live: false, stake: 0, venue: `${entry.venue} (failed)` }]);
          console.error(`[executor] ${symbol} live bet FAILED: ${(err as Error).message}`);
          await this.notify(symbol, `❗ ${symbol} live bet failed — nothing was placed.\n${(err as Error).message}`, now);
          continue;
        }
      }
      this.ledger.write([...ledger, entry]);
      const lateSec = Math.round((now - sig.barClose) / 1000);
      const gated = this.cfg.risk.liveTrading && !verdict.live && this.cfg.risk.gate !== undefined;
      const head = verdict.live
        ? `🤖 BOT BET ${symbol} ${sig.bet} $${intent.stake} on ${entry.venue}`
        : `🧪 DRY RUN${gated ? " (live gate not passed yet)" : ""}: would bet ${symbol} ${sig.bet} $${intent.stake}`;
      const text =
        `${head}\n` +
        `CORE ${(sig.leadPct * 100).toFixed(2)}% and ${symbol} ${(sig.ownPct * 100).toFixed(2)}% over 30m — fading the dump.\n` +
        `entry ${fmt(entryPrice)} · settles ${hhmm(entry.settleAt)} UTC · ${lateSec}s after the close` +
        (entry.ref ? `\nref ${entry.ref}` : "");
      console.log(`[executor] ${text.replace(/\n/g, " | ")}`);
      await this.notify(symbol, text, now);
    }
    await this.settle(now);
    return true;
  }

  /** Score positions whose 30 minutes are up, from the last 1m close at or before settle. */
  async settle(now: number): Promise<number> {
    const ledger = this.ledger.read();
    let n = 0;
    for (const e of ledger) {
      if (e.result !== undefined || e.stake === 0 || e.settleAt + 90_000 > now) continue;
      const page = await this.fetch(e.symbol, "1m", 3, e.settleAt);
      const done = page.filter((c) => c.closeTime < e.settleAt);
      const px = done[done.length - 1]?.close;
      if (px === undefined) continue;
      e.settlePrice = px;
      e.result = (e.bet === "UP" ? px > e.entryPrice : px < e.entryPrice) ? "won" : "lost";
      n++;
      const losses = lossesToday(ledger, now);
      await this.notify(
        e.symbol,
        `${e.result === "won" ? "✅" : "❌"} ${e.live ? "" : "(dry run) "}${e.symbol} ${e.bet} ${e.result}: ${fmt(e.entryPrice)} → ${fmt(px)}` +
          (e.result === "lost" && losses >= this.cfg.risk.maxLossesPerDay ? `\nDaily loss stop reached (${losses}) — no more bets until 00:00 UTC.` : ""),
        now
      );
    }
    if (n > 0) this.ledger.write(ledger);
    return n;
  }

  status(now: number): string {
    const ledger = this.ledger.read().filter((e) => e.stake > 0);
    const settled = ledger.filter((e) => e.result !== undefined);
    const won = settled.filter((e) => e.result === "won").length;
    const live = settled.filter((e) => e.live);
    const liveWon = live.filter((e) => e.result === "won").length;
    const rate = (w: number, n: number): string => (n === 0 ? "—" : `${((w / n) * 100).toFixed(1)}%`);
    return [
      `positions ${ledger.length} · settled ${settled.length} · won ${won} (${rate(won, settled.length)})`,
      `live: ${live.length} settled, ${rate(liveWon, live.length)} won · staked today $${stakedToday(ledger, now)} · losses today ${lossesToday(ledger, now)}`,
      `kill switch: ${this.killed() ? "ON" : "off"}`,
      ...(this.cfg.risk.gate ? [describeGate(gateStatus(ledger, this.cfg.risk.gate))] : []),
      ...(this.cfg.risk.gate?.seed ? [`  (includes the fade watch record ${this.cfg.risk.gate.seed.wins}/${this.cfg.risk.gate.seed.settled} from GATE_RECORD)`] : []),
    ].join("\n");
  }

  /** One line on whether the record has earned live trading, or null without a gate. */
  gateLine(): string | null {
    return this.cfg.risk.gate ? describeGate(gateStatus(this.ledger.read(), this.cfg.risk.gate)) : null;
  }

  async start(forMinutes?: number): Promise<void> {
    this.running = true;
    const deadline = forMinutes === undefined ? Infinity : Date.now() + forMinutes * 60_000;
    while (this.running && Date.now() < deadline) {
      const wake = (Math.floor(Date.now() / BAR_MS) + 1) * BAR_MS + this.cfg.wakeOffsetSec * 1000;
      while (this.running && Date.now() < Math.min(wake, deadline)) await sleep(Math.min(1000, wake - Date.now()));
      if (!this.running || Date.now() >= deadline) break;
      for (let attempt = 0; attempt < 5 && this.running; attempt++) {
        try {
          if (await this.tick(Date.now())) break;
        } catch (err) {
          console.error("[executor] tick failed:", (err as Error).message);
        }
        await sleep(4000);
      }
    }
  }

  stop(): void {
    this.running = false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

/** Bars in the 24h range (288 × 5m), and the share of it that counts as the top. Same as the alerts. */
export const RANGE_BARS = 288;
export const TOP_OF_RANGE = 0.8;

/** Where the signal bar's close sits in the last 24h of 5m bars (0 = low, 1 = high); null without a full 24h. */
export function rangePos(candles: readonly Candle[], barClose: number): number | null {
  const sorted = [...candles].sort((a, b) => a.openTime - b.openTime);
  const i = sorted.findIndex((c) => c.closeTime === barClose);
  if (i < RANGE_BARS - 1) return null;
  let low = Infinity, high = -Infinity;
  for (let k = i - RANGE_BARS + 1; k <= i; k++) {
    low = Math.min(low, sorted[k]!.low);
    high = Math.max(high, sorted[k]!.high);
  }
  return high > low ? (sorted[i]!.close - low) / (high - low) : null;
}

/** 5m MFI(14) at or above this: the coin dumped while money was still flowing in. Same as the alerts. */
export const MFI_HIGH = 60;
export const MFI_BARS = 14;

/** MFI(14) over the bars up to and including the signal bar; null without 15 bars or any flow. */
export function mfi14(candles: readonly Candle[], barClose: number, n = MFI_BARS): number | null {
  const past = [...candles].filter((c) => c.closeTime <= barClose).sort((a, b) => a.openTime - b.openTime).slice(-(n + 1));
  if (past.length < n + 1) return null;
  let pos = 0, neg = 0;
  for (let k = 1; k < past.length; k++) {
    const b = past[k]!, a = past[k - 1]!;
    const tp = (b.high + b.low + b.close) / 3, prev = (a.high + a.low + a.close) / 3;
    if (tp > prev) pos += tp * b.volume;
    else if (tp < prev) neg += tp * b.volume;
  }
  if (pos + neg === 0) return null;
  return neg === 0 ? 100 : 100 - 100 / (1 + pos / neg);
}
