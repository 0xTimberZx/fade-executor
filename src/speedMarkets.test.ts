import { describe, expect, it } from "vitest";
import { zeroAddress, type Address } from "viem";
import { SpeedMarketsVenue, SPEED_AMM, assetOf, speedQuote } from "./venues/speedMarkets.js";
import { loadConfig } from "./config.js";
import { gateStatus } from "./risk.js";

const KEY = "0x" + "11".repeat(32);
const ME = "0x00000000000000000000000000000000000000aa" as Address;
const AM = "0x00000000000000000000000000000000000000a1" as Address;
const CREATOR = "0x00000000000000000000000000000000000000c1" as Address;
const USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address;
const MARKET = "0x00000000000000000000000000000000000000d1" as Address;

function fakeChain(o: { balance?: bigint; opened?: boolean; lp?: bigint } = {}) {
  const writes: { fn: string; args: unknown[] }[] = [];
  const pub = {
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: unknown[] }) => {
      const v: Record<string, unknown> = {
        supportedAsset: true, addressManager: AM, getAddress: CREATOR, sUSD: USDC,
        getLpFeeWithSkew: o.lp ?? 115_000_000_000_000_000n, safeBoxImpact: 20_000_000_000_000_000n,
        minBuyinAmount: 1_800_000n, maxBuyinAmount: 131_250_000n, balanceOf: o.balance ?? 100_000_000n,
        allowance: 0n, maxCreationDelay: 0n, requestIdToMarket: o.opened === false ? zeroAddress : MARKET,
      };
      void address; void args;
      return v[functionName];
    },
    simulateContract: async (r: { functionName: string; args: unknown[] }) => ({ result: "0x" + "ab".repeat(32), request: r }),
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const wallet = { writeContract: async (r: { functionName: string; args: unknown[] }) => (writes.push({ fn: r.functionName, args: r.args }), "0x" + "cd".repeat(32)) };
  return { clients: { pub, wallet, account: ME } as never, writes };
}

describe("speed markets venue", () => {
  it("quote: 30m fees make ~1.76x and ~56.7% breakeven", () => {
    const q = speedQuote(2, 0.1149, 0.02);
    expect(q.multiple).toBeCloseTo(1.762, 3);
    expect(q.breakeven).toBeCloseTo(0.567, 3);
    expect(q.cost).toBeLessThanOrEqual(2);
    expect(assetOf("ETHUSDT")).toBe("ETH");
    expect(() => assetOf("SOLUSDT")).toThrow();
  });

  it("approves exactly the cost, queues a 30m request with default USDC, and returns the opened market", async () => {
    const { clients, writes } = fakeChain();
    const v = new SpeedMarketsVenue({ privateKey: KEY, pollMs: 0, wallet: ME }, clients);
    const ref = await v.placeBet({ symbol: "BTCUSDT", bet: "DOWN", stakeUsd: 3, holdMin: 30, price: 87_654.32 });
    expect(ref).toContain(MARKET);
    expect(writes.map((w) => w.fn)).toEqual(["approve", "addPendingSpeedMarket"]);
    const [spender, amount] = writes[0]!.args as [Address, bigint];
    expect(spender).toBe(SPEED_AMM);
    expect(Number(amount)).toBeLessThanOrEqual(3_000_001);
    expect(Number(amount)).toBeGreaterThan(2_990_000);
    const [p] = writes[1]!.args as [Record<string, unknown>];
    expect(p).toMatchObject({ strikeTime: 0n, delta: 1800n, direction: 1, collateral: zeroAddress, strikePrice: 8_765_432_000_000n, referrer: zeroAddress });
  });

  it("refuses: wrong AMM, 15m, too little USDC, buy-in under minimum, fees too high, and says when the keeper didn't open it", async () => {
    expect(() => new SpeedMarketsVenue({ privateKey: KEY, wallet: ME, contract: "0x" + "12".repeat(20) }).assertReady()).toThrow(/verified/);
    expect(() => new SpeedMarketsVenue({}).assertReady()).toThrow(/WALLET_PRIVATE_KEY/);
    expect(() => new SpeedMarketsVenue({ privateKey: KEY }).assertReady()).toThrow(/WALLET_ADDRESS/);
    expect(() => new SpeedMarketsVenue({ privateKey: KEY, wallet: "0x" + "12".repeat(20) }).assertReady()).toThrow(/not WALLET_ADDRESS.*refusing/);
    const bet = { symbol: "BTCUSDT", bet: "UP" as const, stakeUsd: 3, holdMin: 30, price: 1 };
    await expect(new SpeedMarketsVenue({ privateKey: KEY, pollMs: 0, wallet: ME }, fakeChain().clients).placeBet({ ...bet, holdMin: 15 })).rejects.toThrow(/30-minute/);
    await expect(new SpeedMarketsVenue({ privateKey: KEY, pollMs: 0, wallet: ME }, fakeChain({ balance: 1_000_000n }).clients).placeBet(bet)).rejects.toThrow(/wallet has/);
    await expect(new SpeedMarketsVenue({ privateKey: KEY, pollMs: 0, wallet: ME }, fakeChain().clients).placeBet({ ...bet, stakeUsd: 2 })).rejects.toThrow(/minimum/);
    await expect(new SpeedMarketsVenue({ privateKey: KEY, pollMs: 0, wallet: ME }, fakeChain({ lp: 200_000_000_000_000_000n }).clients).placeBet(bet)).rejects.toThrow(/breakeven/);
    await expect(new SpeedMarketsVenue({ privateKey: KEY, pollMs: 0, wallet: ME }, fakeChain({ opened: false }).clients).placeBet(bet)).rejects.toThrow(/no USDC was taken/);
  });

  it("gate: Speed Markets breakeven is 56.7%, and GATE_RECORD adds the fade watch record", () => {
    const c = loadConfig({ VENUE: "speedmarkets", LIVE_TRADING: "true", GATE_RECORD: "167/286" });
    expect(c.risk.gate).toMatchObject({ breakeven: 0.567, seed: { wins: 167, settled: 286 } });
    expect(gateStatus([], c.risk.gate!)).toMatchObject({ settled: 286, passed: false }); // 58.4%, floor ~52.6%
    expect(gateStatus([], { ...c.risk.gate!, seed: { wins: 700, settled: 1000 } }).passed).toBe(true);
    expect(loadConfig({ VENUE: "prdt" }).risk.gate?.breakeven).toBe(0.541);
    expect(c.risk.stakeUsd).toBe(3);
    expect(() => loadConfig({ GATE_RECORD: "300/200" })).toThrow();
  });
});

describe("coins", () => {
  it("trades BTC only by default; TARGETS adds ETH back", () => {
    expect(loadConfig({}).targets).toEqual(["BTCUSDT"]);
    expect(loadConfig({ TARGETS: "BTCUSDT,ETHUSDT" }).targets).toEqual(["BTCUSDT", "ETHUSDT"]);
  });
});
