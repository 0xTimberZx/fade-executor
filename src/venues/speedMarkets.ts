// Speed Markets (Thales / Overtime) on Arbitrum: the live venue.
//
// Checked against the verified source on Sourcify (2026-12-25):
//   SpeedMarketsAMM proxy 0x02D0123a89Ae6ef27419d5EBb158d1ED4Cf24FA3
//     → implementation 0x1cc7b928ef65a1025b92e0139c3e9551420ca83c ("SpeedMarketsAMM")
//   SpeedMarketsAMMCreator (from the AMM's AddressManager, "SpeedMarketsAMMCreator")
//     → proxy 0x905D1732F7639a402B1E0Ffcc2CeD2270Fc16812, implementation 0xcd51dab5…2dae
//
// How a bet happens:
//   1. Approve the AMM to pull buy-in × (1 + safeBoxImpact + lpFeeWithSkew) of USDC.
//   2. creator.addPendingSpeedMarket({asset, strikeTime: 0, delta: 1800, strikePrice,
//      strikePriceSlippage, direction (0 Up / 1 Down), collateral: 0 = default USDC,
//      buyinAmount, referrer: 0, skewImpact: 0}). This only queues a request.
//   3. Thales' keeper opens it at the Pyth price within maxCreationDelay (30s at the
//      time of writing); otherwise it expires and nothing is pulled.
//   4. A win pays 2 × buy-in to the wallet on resolution (also by the keeper). Flat loses.
// The total cost includes ~13.5% of fees, so a 30-minute bet pays ~1.76x of what you
// spend: breakeven ~56.7%, not 52.6%. This code refuses a bet if the live fees push
// breakeven above SPEED_MAX_BREAKEVEN.
//
// The private key comes from the environment only and is never logged or written.

import {
  createPublicClient, createWalletClient, http, parseAbi, stringToHex, zeroAddress,
  type Address, type Hex, type PublicClient, type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrum } from "viem/chains";
import type { BetRequest, Venue } from "./types.js";

export const SPEED_AMM: Address = "0x02D0123a89Ae6ef27419d5EBb158d1ED4Cf24FA3";
export const DEFAULT_ARB_RPC = "https://arb1.arbitrum.io/rpc";
const ONE = 10n ** 18n;

const AMM_ABI = parseAbi([
  "function addressManager() view returns (address)",
  "function sUSD() view returns (address)",
  "function safeBoxImpact() view returns (uint256)",
  "function getLpFeeWithSkew(bytes32 asset, uint8 direction, uint64 delta) view returns (uint256)",
  "function minBuyinAmount() view returns (uint256)",
  "function maxBuyinAmount() view returns (uint256)",
  "function supportedAsset(bytes32 asset) view returns (bool)",
]);
const AM_ABI = parseAbi(["function getAddress(string name) view returns (address)"]);
const CREATOR_ABI = parseAbi([
  "struct SpeedMarketParams { bytes32 asset; uint64 strikeTime; uint64 delta; uint256 strikePrice; uint256 strikePriceSlippage; uint8 direction; address collateral; uint256 buyinAmount; address referrer; uint256 skewImpact; }",
  "function addPendingSpeedMarket(SpeedMarketParams _params) returns (bytes32 requestId)",
  "function requestIdToMarket(bytes32 requestId) view returns (address)",
  "function maxCreationDelay() view returns (uint64)",
]);
const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
]);

export interface SpeedConfig {
  rpcUrl?: string;
  /** AMM address; defaults to the verified one above. */
  contract?: string;
  privateKey?: string;
  /** The wallet the key must belong to (WALLET_ADDRESS); refuses on a mismatch. */
  wallet?: string;
  /** Refuse if the live cost puts breakeven above this (default 0.58). */
  maxBreakeven?: number;
  /** Strike slippage accepted by the request (default 1%; the contract's minimum is 0.1%). */
  slippage?: number;
  /** How often to check that the keeper opened the bet (ms, default 5000). */
  pollMs?: number;
}

/** Pure: what a bet of `spendUsd` costs and pays at these fees. */
export function speedQuote(spendUsd: number, lpFee: number, safeBox: number): { buyin: number; cost: number; payout: number; multiple: number; breakeven: number } {
  const k = 1 + lpFee + safeBox;
  const buyin = Math.floor((spendUsd / k) * 1e6) / 1e6;
  const cost = buyin * k;
  return { buyin, cost, payout: 2 * buyin, multiple: 2 / k, breakeven: k / 2 };
}

export const assetOf = (symbol: string): "BTC" | "ETH" => {
  const a = symbol.replace(/USDT?$|USDC$/, "");
  if (a !== "BTC" && a !== "ETH") throw new Error(`speedmarkets: ${symbol} is not BTC or ETH`);
  return a;
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class SpeedMarketsVenue implements Venue {
  readonly name = "speedmarkets";
  constructor(
    private readonly cfg: SpeedConfig,
    /** For tests. */
    private readonly clients?: { pub: PublicClient; wallet: WalletClient; account: Address }
  ) {}

  assertReady(): void {
    const m: string[] = [];
    if (!this.cfg.privateKey) m.push("WALLET_PRIVATE_KEY");
    else if (!/^(0x)?[0-9a-fA-F]{64}$/.test(this.cfg.privateKey)) m.push("WALLET_PRIVATE_KEY (not a 32-byte hex key)");
    if (this.cfg.contract && !/^0x[0-9a-fA-F]{40}$/.test(this.cfg.contract)) m.push("SPEED_MARKETS_AMM (not an address)");
    if (this.cfg.contract && this.cfg.contract.toLowerCase() !== SPEED_AMM.toLowerCase()) m.push(`SPEED_MARKETS_AMM (only the verified ${SPEED_AMM} is allowed)`);
    if (!this.cfg.wallet || !/^0x[0-9a-fA-F]{40}$/.test(this.cfg.wallet)) m.push("WALLET_ADDRESS (the fade wallet's public address)");
    if (m.length > 0) throw new Error(`speedmarkets: missing ${m.join(", ")}`);
    if (!this.clients) {
      const key = (this.cfg.privateKey!.startsWith("0x") ? this.cfg.privateKey! : `0x${this.cfg.privateKey!}`) as Hex;
      const derived = privateKeyToAccount(key).address;
      if (derived.toLowerCase() !== this.cfg.wallet!.toLowerCase()) {
        throw new Error(`speedmarkets: WALLET_PRIVATE_KEY is for ${derived}, not WALLET_ADDRESS ${this.cfg.wallet}: refusing`);
      }
    }
  }

  private connect(): { pub: PublicClient; wallet: WalletClient; account: Address } {
    if (this.clients) return this.clients;
    const key = (this.cfg.privateKey!.startsWith("0x") ? this.cfg.privateKey! : `0x${this.cfg.privateKey!}`) as Hex;
    const account = privateKeyToAccount(key);
    const transport = http(this.cfg.rpcUrl ?? DEFAULT_ARB_RPC);
    return {
      pub: createPublicClient({ chain: arbitrum, transport }) as PublicClient,
      wallet: createWalletClient({ chain: arbitrum, transport, account }),
      account: account.address,
    };
  }

  async placeBet(req: BetRequest): Promise<string> {
    this.assertReady();
    if (req.holdMin !== 30) throw new Error(`speedmarkets: only 30-minute bets (asked ${req.holdMin})`);
    if (!(req.price > 0)) throw new Error("speedmarkets: no entry price");
    const { pub, wallet, account } = this.connect();
    const asset = stringToHex(assetOf(req.symbol), { size: 32 });
    const direction = req.bet === "UP" ? 0 : 1;
    const delta = BigInt(req.holdMin * 60);

    const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []): Promise<T> =>
      pub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;

    if (!(await read<boolean>(SPEED_AMM, AMM_ABI, "supportedAsset", [asset]))) throw new Error(`speedmarkets: ${assetOf(req.symbol)} not supported right now`);
    const am = await read<Address>(SPEED_AMM, AMM_ABI, "addressManager");
    const creator = await read<Address>(am, AM_ABI, "getAddress", ["SpeedMarketsAMMCreator"]);
    const usdc = await read<Address>(SPEED_AMM, AMM_ABI, "sUSD");
    const [lpRaw, sbRaw, minB, maxB] = await Promise.all([
      read<bigint>(SPEED_AMM, AMM_ABI, "getLpFeeWithSkew", [asset, direction, delta]),
      read<bigint>(SPEED_AMM, AMM_ABI, "safeBoxImpact"),
      read<bigint>(SPEED_AMM, AMM_ABI, "minBuyinAmount"),
      read<bigint>(SPEED_AMM, AMM_ABI, "maxBuyinAmount"),
    ]);
    const q = speedQuote(req.stakeUsd, Number(lpRaw) / 1e18, Number(sbRaw) / 1e18);
    const maxBe = this.cfg.maxBreakeven ?? 0.58;
    if (q.breakeven > maxBe) throw new Error(`speedmarkets: fees put breakeven at ${(q.breakeven * 100).toFixed(1)}% (> ${(maxBe * 100).toFixed(1)}% allowed)`);
    const buyin = BigInt(Math.round(q.buyin * 1e6));
    if (buyin < minB) throw new Error(`speedmarkets: buy-in $${q.buyin.toFixed(2)} is under the minimum $${(Number(minB) / 1e6).toFixed(2)}: raise STAKE_USD`);
    if (buyin > maxB) throw new Error(`speedmarkets: buy-in over the maximum $${(Number(maxB) / 1e6).toFixed(2)}`);
    // Same rounding as the contract, plus 1 unit.
    const cost = (buyin * (ONE + sbRaw + lpRaw)) / ONE + 1n;
    const bal = await read<bigint>(usdc, ERC20_ABI, "balanceOf", [account]);
    if (bal < cost) throw new Error(`speedmarkets: wallet has $${(Number(bal) / 1e6).toFixed(2)} USDC, needs $${(Number(cost) / 1e6).toFixed(2)}`);

    // Exact approval for this bet only, never unlimited.
    const allowance = await read<bigint>(usdc, ERC20_ABI, "allowance", [account, SPEED_AMM]);
    if (allowance < cost) {
      const h = await wallet.writeContract({ chain: arbitrum, account, address: usdc, abi: ERC20_ABI, functionName: "approve", args: [SPEED_AMM, cost] });
      const r = await pub.waitForTransactionReceipt({ hash: h });
      if (r.status !== "success") throw new Error(`speedmarkets: approve failed (${h})`);
    }

    const params = {
      asset, strikeTime: 0n, delta, strikePrice: BigInt(Math.round(req.price * 1e8)),
      strikePriceSlippage: BigInt(Math.round((this.cfg.slippage ?? 0.01) * 1e18)), direction,
      collateral: zeroAddress, buyinAmount: buyin, referrer: zeroAddress, skewImpact: 0n,
    } as const;
    const sim = await pub.simulateContract({ chain: arbitrum, account, address: creator, abi: CREATOR_ABI, functionName: "addPendingSpeedMarket", args: [params] });
    const requestId = sim.result as Hex;
    const hash = await wallet.writeContract(sim.request as never);
    const rcpt = await pub.waitForTransactionReceipt({ hash });
    if (rcpt.status !== "success") throw new Error(`speedmarkets: request reverted (${hash})`);

    // The keeper opens it within maxCreationDelay or it expires (nothing is pulled).
    const waitSec = Number(await read<bigint>(creator, CREATOR_ABI, "maxCreationDelay")) + 20;
    const poll = this.cfg.pollMs ?? 5000;
    for (let waited = 0; waited < waitSec * 1000; waited += poll > 0 ? poll : 1000) {
      await sleep(poll);
      const market = await read<Address>(creator, CREATOR_ABI, "requestIdToMarket", [requestId]);
      if (market !== zeroAddress) return `${market} (tx ${hash})`;
    }
    throw new Error(`speedmarkets: request ${hash} was not opened within ${waitSec}s, so it expired and no USDC was taken (gas only)`);
  }
}
