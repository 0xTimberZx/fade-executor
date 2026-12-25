#!/usr/bin/env tsx
// fade-executor CLI
//   run [--for 200]   wake after every 5m close (dry run unless LIVE_TRADING=true + a venue)
//   once              one pass now
//   status            config (secrets hidden) + ledger summary
//   kill / unkill     create / remove the kill file: no new bets while it exists
//   test              send a test Telegram message
//   testbet --symbol BTCUSDT --bet UP --usd 2 --confirm
//                     ONE real minimum Speed Markets bet by hand (checklist step 3). Needs
//                     LIVE_TRADING=true, VENUE=speedmarkets and the key; skips the live gate
//                     but not the kill switch or MAX_STAKE_PER_TRADE.

import "dotenv/config";
import { unlinkSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig, describe, onlineMessage } from "./config.js";
import { AlertDispatcher, ConsoleChannel, TelegramChannel, type AlertChannel } from "./alerts.js";
import { fetchKlines } from "./feed.js";
import { Executor, type Fetch } from "./executor.js";
import { PrdtVenue } from "./venues/onchain.js";
import { SpeedMarketsVenue } from "./venues/speedMarkets.js";
import type { Venue } from "./venues/types.js";

function flags(argv: string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) m.set(a.slice(2), argv[++i]!);
    else m.set(a.slice(2), "true");
  }
  return m;
}

async function main(): Promise<void> {
  const [, , cmd = "status", ...rest] = process.argv;
  const f = flags(rest);
  const cfg = loadConfig();

  if (cmd === "kill") {
    mkdirSync(dirname(cfg.killFile), { recursive: true });
    writeFileSync(cfg.killFile, new Date().toISOString() + "\n");
    console.log(`Kill switch ON (${cfg.killFile}). No new bets until you run: npm run unkill`);
    return;
  }
  if (cmd === "unkill") {
    if (existsSync(cfg.killFile)) unlinkSync(cfg.killFile);
    console.log("Kill switch file removed. (KILL_SWITCH=1 in the environment still wins.)");
    return;
  }

  const channels: AlertChannel[] = [new ConsoleChannel()];
  if (cfg.telegram.token && cfg.telegram.chatId) channels.push(new TelegramChannel(cfg.telegram.token, cfg.telegram.chatId));
  const dispatcher = new AlertDispatcher(channels);

  if (cmd === "test") {
    await dispatcher.dispatch({
      symbol: "TEST", timeframeMin: 0, direction: "NONE", confidence: 0, entryPrice: 0,
      reason: `TEST from fade-executor.\n${describe(cfg)}`, strategy: "fade-executor", live: false, ts: Date.now(), kind: "info",
    });
    return;
  }

  const onchain = (o: { rpcUrl?: string; contract?: string }) => ({ rpcUrl: o.rpcUrl, contract: o.contract, privateKey: cfg.onchain.privateKey });
  const venue: Venue | null =
    cfg.venue === "prdt" ? new PrdtVenue(onchain(cfg.onchain.prdt)) : cfg.venue === "speedmarkets" ? new SpeedMarketsVenue({ ...onchain(cfg.onchain.speed), maxBreakeven: cfg.onchain.speed.maxBreakeven, wallet: cfg.onchain.wallet }) : null;
  // Refuse to start live with a half-configured venue.
  if (cfg.risk.liveTrading) venue!.assertReady();

  const fetch: Fetch = (symbol, interval, limit, endTime) => fetchKlines({ symbol, interval, limit, ...(endTime === undefined ? {} : { endTime }) });
  const ex = new Executor(cfg, venue, dispatcher, fetch);

  if (cmd === "testbet") {
    if (!cfg.risk.liveTrading || cfg.venue !== "speedmarkets" || venue === null) throw new Error("testbet needs LIVE_TRADING=true and VENUE=speedmarkets");
    if (cfg.risk.killed || existsSync(cfg.killFile)) throw new Error("kill switch is on");
    const symbol = (f.get("symbol") ?? "BTCUSDT").toUpperCase();
    const bet = (f.get("bet") ?? "UP").toUpperCase();
    if (bet !== "UP" && bet !== "DOWN") throw new Error("--bet must be UP or DOWN");
    const usd = Number(f.get("usd") ?? 2);
    if (!(usd > 0) || usd > cfg.risk.maxStakePerTrade) throw new Error(`--usd must be > 0 and at most MAX_STAKE_PER_TRADE ${cfg.risk.maxStakePerTrade}`);
    const last = (await fetch(symbol, "1m", 2)).at(-1)?.close;
    if (last === undefined) throw new Error("no price");
    console.log(`testbet: ${symbol} ${bet} 30m, spend $${usd} at ~${last}`);
    if (f.get("confirm") !== "true") {
      console.log("Add --confirm to place it. Nothing was sent.");
      return;
    }
    const ref = await venue.placeBet({ symbol, bet, stakeUsd: usd, holdMin: 30, price: last });
    console.log(`placed: ${ref}`);
    await dispatcher.dispatch({ symbol, timeframeMin: 30, direction: "NONE", confidence: 0, entryPrice: 0, reason: `🧪 Test bet placed on Speed Markets: ${symbol} ${bet} $${usd}, 30 min.\n${ref}`, strategy: "fade-executor", live: true, ts: Date.now(), kind: "info" });
    return;
  }

  console.log(describe(cfg));
  if (cmd === "status") {
    console.log("\n" + ex.status(Date.now()));
    return;
  }
  if (cmd === "once") {
    if (!(await ex.tick(Date.now()))) console.log("latest 5m bar not printed yet — nothing evaluated");
    return;
  }
  if (cmd === "run") {
    process.on("SIGINT", () => ex.stop());
    process.on("SIGTERM", () => ex.stop());
    const forMin = f.get("for") === undefined ? undefined : Number(f.get("for"));
    // So you can see on your phone that it's alive, in which mode, without opening GitHub.
    await dispatcher.dispatch({
      symbol: "EXECUTOR", timeframeMin: 0, direction: "NONE", confidence: 0, entryPrice: 0,
      reason: onlineMessage(cfg, forMin) + (ex.gateLine() ? `\n${ex.gateLine()}` : ""), strategy: "fade-executor", live: cfg.risk.liveTrading, ts: Date.now(), kind: "info",
    });
    await ex.start(forMin);
    console.log("\n" + ex.status(Date.now()));
    return;
  }
  throw new Error(`unknown command "${cmd}" — use run, once, status, kill, unkill, test or testbet`);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
