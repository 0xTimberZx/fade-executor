import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evaluateFadeSignal, DEFAULT_FADE_PARAMS } from "./signal.js";
import { check, gateStatus, inNyOpen, wilsonLower, type LedgerEntry, type RiskConfig } from "./risk.js";
import { loadConfig, describe as describeCfg, onlineMessage, type ExecutorConfig } from "./config.js";
import { Executor, Ledger, mfi14, rangePos, type Fetch } from "./executor.js";
import { AlertDispatcher, type Alert, type AlertChannel } from "./alerts.js";
import { NotWiredError, type Venue } from "./venues/types.js";
import { PrdtVenue } from "./venues/onchain.js";
import type { Candle } from "./feed.js";

const BAR = 300_000;
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % BAR); // a 5m boundary

/** 5m candles ending at the bar that closes just before `now`. */
function series(closes: number[], now: number): Candle[] {
  const lastOpen = Math.floor(now / BAR) * BAR - BAR;
  return closes.map((close, i) => {
    const openTime = lastOpen - (closes.length - 1 - i) * BAR;
    return { openTime, open: close, high: close, low: close, close, volume: 1, closeTime: openTime + BAR - 1 };
  });
}

const RISK: RiskConfig = {
  liveTrading: false, killed: false, stakeUsd: 2, maxStakePerTrade: 5, maxStakePerDay: 20, maxLossesPerDay: 3, maxLateSec: 60,
};

describe("signal", () => {
  const now = T0 + 3_000;
  it("fires UP when CORE and BTC dumped together over 30 minutes", () => {
    const lead = series([1, 1, 1, 1, 1, 1, 0.98], now); // −2%
    const btc = series([100, 100, 100, 100, 100, 100, 99.7], now); // −0.3%
    expect(evaluateFadeSignal(lead, btc, DEFAULT_FADE_PARAMS, now)).toMatchObject({ bet: "UP" });
  });

  it("stays quiet when CORE didn't confirm, or on a pump", () => {
    const btc = series([100, 100, 100, 100, 100, 100, 99.7], now);
    expect(evaluateFadeSignal(series([1, 1, 1, 1, 1, 1, 0.995], now), btc, DEFAULT_FADE_PARAMS, now)).toBeNull();
    expect(evaluateFadeSignal(series([1, 1, 1, 1, 1, 1, 1.02], now), series([100, 100, 100, 100, 100, 100, 100.3], now), DEFAULT_FADE_PARAMS, now)).toBeNull();
  });
});

describe("risk rules", () => {
  const intent = { id: "BTCUSDT@1", symbol: "BTCUSDT", bet: "UP" as const, stake: 2, barClose: 1_000_000 };
  const now = 1_010_000;
  const e = (over: Partial<LedgerEntry>): LedgerEntry => ({
    id: "x", ts: now, symbol: "ETHUSDT", bet: "UP", stake: 2, live: true, entryPrice: 1, settleAt: now - 1, venue: "prdt", ...over,
  });

  it("is a dry run unless live trading is on", () => {
    expect(check(intent, RISK, [], now)).toEqual({ ok: true, live: false });
    expect(check(intent, { ...RISK, liveTrading: true }, [], now)).toEqual({ ok: true, live: true });
  });

  it("blocks on the kill switch, a late signal, a repeat bar and an open position", () => {
    expect(check(intent, { ...RISK, killed: true }, [], now)).toMatchObject({ ok: false, reason: "kill switch is on" });
    expect(check(intent, RISK, [], 1_000_000 + 61_000)).toMatchObject({ ok: false });
    expect(check(intent, RISK, [e({ id: "BTCUSDT@1" })], now)).toMatchObject({ ok: false, reason: "already handled this bar" });
    expect(check(intent, RISK, [e({ symbol: "BTCUSDT", settleAt: now + 1 })], now)).toMatchObject({ ok: false });
  });

  it("enforces the per-trade cap, the daily cap and the daily loss stop", () => {
    const live = { ...RISK, liveTrading: true };
    expect(check({ ...intent, stake: 6 }, live, [], now)).toMatchObject({ ok: false });
    expect(check(intent, live, [e({ stake: 19 })], now)).toMatchObject({ ok: false });
    const losses = [1, 2, 3].map((i) => e({ id: `l${i}`, result: "lost" }));
    expect(check(intent, RISK, losses, now)).toMatchObject({ ok: false });
  });
});

describe("config", () => {
  it("defaults to a dry run and needs both switches for live", () => {
    expect(loadConfig({}).risk.liveTrading).toBe(false);
    expect(loadConfig({ LIVE_TRADING: "true" }).risk.liveTrading).toBe(false); // venue still dryrun
    expect(loadConfig({ LIVE_TRADING: "true", VENUE: "prdt" }).risk.liveTrading).toBe(true);
  });

  it("never prints the key", () => {
    const key = "ab".repeat(32);
    expect(describeCfg(loadConfig({ WALLET_PRIVATE_KEY: key }))).not.toContain(key);
  });

  it("says it's online, in which mode, and until when — without the key", () => {
    const key = "cd".repeat(32);
    const msg = onlineMessage(loadConfig({ WALLET_PRIVATE_KEY: key, TELEGRAM_BOT_TOKEN: "123:abc" }), 200, Date.parse("2026-11-24T18:14:00Z"));
    expect(msg).toContain("fade-executor online · DRY RUN");
    expect(msg).toContain("until ~21:34 UTC");
    expect(msg).not.toContain(key);
    expect(msg).not.toContain("123:abc");
    expect(onlineMessage(loadConfig({ KILL_SWITCH: "1" }), undefined)).toContain("KILLED");
  });

  it("refuses an unknown venue", () => {
    expect(() => loadConfig({ VENUE: "weex" })).toThrow(/VENUE/);
  });
});

describe("executor", () => {
  class Capture implements AlertChannel {
    readonly name = "capture";
    readonly sent: Alert[] = [];
    async send(a: Alert): Promise<void> {
      this.sent.push(a);
    }
  }

  function setup(over: Partial<ExecutorConfig> = {}, venue: Venue | null = null) {
    const dir = mkdtempSync(join(tmpdir(), "fx-"));
    const cfg: ExecutorConfig = {
      ...loadConfig({}),
      targets: ["BTCUSDT"],
      ledgerPath: join(dir, "ledger.json"),
      killFile: join(dir, "KILL"),
      ...over,
    };
    const ch = new Capture();
    let now = T0 + 3_000;
    let btcClose = 99.7;
    const fetch: Fetch = async (symbol, interval) => {
      if (interval === "1m") return [{ openTime: 0, open: 1, high: 1, low: 1, close: btcClose, volume: 1, closeTime: 1 }];
      return symbol === "COREUSDT" ? series([1, 1, 1, 1, 1, 1, 0.98], now) : series([100, 100, 100, 100, 100, 100, 99.7], now);
    };
    const ex = new Executor(cfg, venue, new AlertDispatcher([ch]), fetch);
    return { ex, ch, dir, cfg, setNow: (t: number) => (now = t), setSettle: (p: number) => (btcClose = p), now: () => now };
  }

  it("records a dry-run bet, never repeats the bar, and scores it after 30 minutes", async () => {
    const t = setup();
    expect(await t.ex.tick(t.now())).toBe(true);
    expect(t.ch.sent[0]!.reason).toContain("DRY RUN: would bet BTCUSDT UP $2");
    expect(await t.ex.tick(t.now() + 1000)).toBe(true); // same bar
    expect(new Ledger(t.cfg.ledgerPath).read()).toHaveLength(1);
    t.setSettle(100.1);
    expect(await t.ex.settle(t.now() + 31 * 60_000 + 90_000)).toBe(1);
    expect(new Ledger(t.cfg.ledgerPath).read()[0]).toMatchObject({ result: "won", settlePrice: 100.1 });
  });

  it("weak-CORE skip: a CORE drop under the line is recorded with no stake and no message", async () => {
    // The default setup's CORE drop is 2%: bet. Raise the line above it to see the skip.
    const t = setup({ skipWeakLead: 0.025 });
    expect(await t.ex.tick(t.now())).toBe(true);
    expect(t.ch.sent).toHaveLength(0);
    const l = new Ledger(t.cfg.ledgerPath).read();
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ stake: 0, live: false, venue: "skipped (weak CORE)" });
    expect(await t.ex.tick(t.now() + 1000)).toBe(true); // same bar: not recorded twice
    expect(new Ledger(t.cfg.ledgerPath).read()).toHaveLength(1);
    expect(await t.ex.settle(t.now() + 31 * 60_000 + 90_000)).toBe(0); // never scored, never counts toward the gate
  });

  it("both skips are on by default; SKIP_WEAK_LEAD and SKIP_TOP_RANGE turn them off", () => {
    expect(loadConfig({}).skipWeakLead).toBeCloseTo(0.0167, 6);
    expect(loadConfig({}).skipTopOfRange).toBe(true);
    expect(loadConfig({ SKIP_TOP_RANGE: "off" }).skipTopOfRange).toBe(false);
    expect(loadConfig({}).skipHighMfi).toBe(true);
    expect(loadConfig({ SKIP_HIGH_MFI: "off" }).skipHighMfi).toBe(false);
    expect(loadConfig({ SKIP_WEAK_LEAD: "on" }).skipWeakLead).toBeCloseTo(0.0167, 6);
    expect(loadConfig({ SKIP_WEAK_LEAD: "off" }).skipWeakLead).toBe(0);
    expect(loadConfig({ SKIP_WEAK_LEAD: "1.6" }).skipWeakLead).toBeCloseTo(0.016, 6);
    expect(() => loadConfig({ SKIP_WEAK_LEAD: "banana" })).toThrow(/SKIP_WEAK_LEAD/);
  });

  it("top-of-range skip: a dump that still closes in the top fifth of 24h is recorded, not bet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fx-top-"));
    const cfg: ExecutorConfig = { ...loadConfig({}), targets: ["BTCUSDT"], ledgerPath: join(dir, "ledger.json"), killFile: join(dir, "KILL") };
    const ch = new Capture();
    const now = T0 + 3_000;
    // BTC spent the day at 80 and rallied to 100, then dipped 0.3%: a fade setup at ~98% up the 24h range.
    const btc = [...Array(290).fill(80), 100, 100, 100, 100, 100, 100, 99.7];
    const core = [...Array(290).fill(1), 1, 1, 1, 1, 1, 1, 0.98];
    const fetch: Fetch = async (symbol, interval, limit) => {
      if (interval === "1m") return [{ openTime: 0, open: 1, high: 1, low: 1, close: 99.7, volume: 1, closeTime: 1 }];
      const c = symbol === "COREUSDT" ? core : btc;
      return series(c, now).slice(-limit);
    };
    const ex = new Executor(cfg, null, new AlertDispatcher([ch]), fetch);
    expect(await ex.tick(now)).toBe(true);
    expect(ch.sent).toHaveLength(0);
    expect(new Ledger(cfg.ledgerPath).read()).toMatchObject([{ stake: 0, venue: "skipped (top of range)" }]);
    // With the skip off, the same setup is bet.
    const dir2 = mkdtempSync(join(tmpdir(), "fx-top-"));
    const ex2 = new Executor({ ...cfg, skipTopOfRange: false, ledgerPath: join(dir2, "l.json"), killFile: join(dir2, "K") }, null, new AlertDispatcher([ch]), fetch);
    expect(await ex2.tick(now)).toBe(true);
    expect(ch.sent[0]!.reason).toContain("DRY RUN: would bet BTCUSDT UP");
  });

  it("high-MFI skip: a dump on buying flow is recorded, not bet; a sold-out one is bet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fx-mfi-"));
    const cfg: ExecutorConfig = { ...loadConfig({}), skipTopOfRange: false, targets: ["BTCUSDT"], ledgerPath: join(dir, "ledger.json"), killFile: join(dir, "KILL") };
    const ch = new Capture();
    const now = T0 + 3_000;
    const core = [...Array(14).fill(1), 1, 1, 1, 1, 1, 1, 0.98];
    const run = async (btc: number[], c: ExecutorConfig) => {
      const fetch: Fetch = async (symbol, interval, limit) => {
        if (interval === "1m") return [{ openTime: 0, open: 1, high: 1, low: 1, close: btc[btc.length - 1]!, volume: 1, closeTime: 1 }];
        return series(symbol === "COREUSDT" ? core : btc, now).slice(-limit);
      };
      return new Executor(c, null, new AlertDispatcher([ch]), fetch).tick(now);
    };
    const bought = [...Array.from({ length: 18 }, (_, i) => 100 + i), 118, 119, 117, 115, 114];
    expect(await run(bought, cfg)).toBe(true);
    expect(ch.sent).toHaveLength(0);
    expect(new Ledger(cfg.ledgerPath).read()).toMatchObject([{ stake: 0, venue: "skipped (high MFI)" }]);
    const dir2 = mkdtempSync(join(tmpdir(), "fx-mfi-"));
    const sold = [...Array.from({ length: 18 }, (_, i) => 140 - i), 122, 121, 120.5, 120.4, 120.1];
    expect(await run(sold, { ...cfg, ledgerPath: join(dir2, "l.json"), killFile: join(dir2, "K") })).toBe(true);
    expect(ch.sent[0]!.reason).toContain("DRY RUN: would bet BTCUSDT UP");
  });

  it("mfi14 reads the flow up to the signal bar", () => {
    const now = T0 + 3_000;
    const up = series(Array.from({ length: 16 }, (_, i) => 100 + i), now);
    expect(mfi14(up, up[up.length - 1]!.closeTime)).toBe(100);
    expect(mfi14(up.slice(-10), up[up.length - 1]!.closeTime)).toBeNull();
  });

  it("rangePos needs a full 24h and measures the close against its high and low", () => {
    const now = T0 + 3_000;
    const c = series([...Array(287).fill(100), 90, 110, 105], now);
    expect(rangePos(c, c[c.length - 1]!.closeTime)).toBeCloseTo(0.75, 6);
    expect(rangePos(c.slice(-100), c[c.length - 1]!.closeTime)).toBeNull();
  });

  it("stops at the kill file, checked every tick", async () => {
    const t = setup();
    writeFileSync(t.cfg.killFile, "x");
    await t.ex.tick(t.now());
    expect(new Ledger(t.cfg.ledgerPath).read()).toHaveLength(0);
    expect(t.ch.sent[0]!.reason).toContain("kill switch is on");
  });

  it("goes live only through the venue, and a failed live bet places nothing and is not retried", async () => {
    const t = setup(
      { risk: { ...loadConfig({}).risk, liveTrading: true, gate: undefined } },
      new PrdtVenue({ rpcUrl: "https://rpc.example", privateKey: "ab".repeat(32), contract: "0x" + "1".repeat(40) })
    );
    await t.ex.tick(t.now());
    expect(t.ch.sent[0]!.reason).toContain("live bet failed");
    expect(t.ch.sent[0]!.reason).toContain("not wired yet");
    const l = new Ledger(t.cfg.ledgerPath).read();
    expect(l[0]).toMatchObject({ live: false, stake: 0 });
    await t.ex.tick(t.now() + 2000);
    expect(t.ch.sent).toHaveLength(1);
  });

  it("the on-chain venues refuse until wired", async () => {
    const v = new PrdtVenue({ rpcUrl: undefined, privateKey: undefined, contract: undefined });
    expect(() => v.assertReady()).toThrow(/PRDT_RPC_URL.*WALLET_PRIVATE_KEY.*PRDT_CONTRACT/);
    await expect(v.placeBet({ symbol: "BTCUSDT", bet: "UP", stakeUsd: 1, holdMin: 30, price: 1 })).rejects.toBeInstanceOf(NotWiredError);
  });
});

describe("live gate, NY open and hold", () => {
  const intent = { id: "BTCUSDT@1", symbol: "BTCUSDT", bet: "UP" as const, stake: 2, barClose: 1_000_000 };
  const now = 1_010_000;
  const gate = { minCalls: 50, breakeven: 0.526 };
  const settled = (wins: number, losses: number): LedgerEntry[] =>
    Array.from({ length: wins + losses }, (_, i) => ({
      id: `s${i}`, ts: 0, symbol: "ETHUSDT", bet: "UP" as const, stake: 2, live: false, entryPrice: 1,
      settleAt: -86_400_000, venue: "dryrun", result: i < wins ? ("won" as const) : ("lost" as const),
    }));

  it("computes the Wilson floor", () => {
    expect(wilsonLower(0, 0)).toBe(0);
    expect(wilsonLower(31, 55)).toBeCloseTo(0.433, 2); // the live fade record today
  });

  it("stays a dry run until 50+ settled calls have a floor above breakeven", () => {
    const live = { ...RISK, liveTrading: true, gate };
    expect(check(intent, live, [], now)).toEqual({ ok: true, live: false });
    expect(check(intent, live, settled(31, 24), now)).toEqual({ ok: true, live: false }); // 56% but floor 43%
    expect(gateStatus(settled(31, 24), gate)).toMatchObject({ passed: false, settled: 55 });
    const strong = settled(240, 160); // 60% over 400: floor ~55%
    expect(gateStatus(strong, gate).passed).toBe(true);
    expect(check(intent, live, strong, now)).toEqual({ ok: true, live: true });
  });

  it("a gate can only be raised from the environment, never lowered", () => {
    expect(loadConfig({ GATE_MIN_CALLS: "10" }).risk.gate).toEqual(gate);
    expect(loadConfig({ GATE_MIN_CALLS: "200" }).risk.gate?.minCalls).toBe(200);
  });

  it("skips the NY open on weekdays, in winter and summer time", () => {
    expect(inNyOpen(Date.parse("2026-11-25T14:30:00Z"))).toBe(true); // Wed 09:30 EST
    expect(inNyOpen(Date.parse("2026-11-25T15:30:00Z"))).toBe(false); // 10:30 EST
    expect(inNyOpen(Date.parse("2026-07-15T13:15:00Z"))).toBe(true); // Wed 09:15 EDT
    expect(inNyOpen(Date.parse("2026-11-28T14:30:00Z"))).toBe(false); // Saturday
    const t = Date.parse("2026-11-25T14:30:00Z");
    const v = check({ ...intent, barClose: t - 5_000 }, { ...RISK, skipNyOpen: true }, [], t);
    expect(v).toMatchObject({ ok: false });
    expect(check({ ...intent, barClose: t - 5_000 }, { ...RISK, skipNyOpen: false }, [], t)).toEqual({ ok: true, live: false });
  });

  it("describes the rules and the gate in the config summary, without the key", () => {
    const text = describeCfg(loadConfig({ LIVE_TRADING: "true", VENUE: "speedmarkets" }));
    expect(text).toContain("once the live gate passes");
    expect(text).toContain("30-minute bets only");
    expect(text).toContain("skips the NY open");
  });
});
