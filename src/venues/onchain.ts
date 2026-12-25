// PRDT Pro venue. INTENTIONALLY NOT WIRED, and it can't be: PRDT Pro bets are
// placed off-chain on PRDT's servers (its Arbitrum contract, ProBalance, only holds
// deposits; only PRDT's operator moves balances), and PRDT has no public API.
// Older note: on-chain venues were NOT WIRED: placing a real bet needs
// the exact deployed contract, its ABI and entry method confirmed from the
// venue's own docs or verified source, then a test with a few dollars. That is
// a reviewed step, not something to guess. Until then `placeBet` refuses.
//
// The private key is read from the environment only (a gitignored .env locally,
// a GitHub secret in Actions). It is never logged, never written to disk, and
// never needed for a dry run.

import { NotWiredError, type BetRequest, type Venue } from "./types.js";

export interface OnchainConfig {
  rpcUrl: string | undefined;
  privateKey: string | undefined;
  contract: string | undefined;
}

function missing(cfg: OnchainConfig, names: { rpc: string; key: string; contract: string }): string[] {
  const out: string[] = [];
  if (!cfg.rpcUrl) out.push(names.rpc);
  if (!cfg.privateKey) out.push(names.key);
  else if (!/^(0x)?[0-9a-fA-F]{64}$/.test(cfg.privateKey)) out.push(`${names.key} (not a 32-byte hex key)`);
  if (!cfg.contract || !/^0x[0-9a-fA-F]{40}$/.test(cfg.contract)) out.push(names.contract);
  return out;
}

/** PRDT Pro: 30-minute UP/DOWN rounds at a fixed payout. */
export class PrdtVenue implements Venue {
  readonly name = "prdt";
  constructor(private readonly cfg: OnchainConfig) {}

  assertReady(): void {
    const m = missing(this.cfg, { rpc: "PRDT_RPC_URL", key: "WALLET_PRIVATE_KEY", contract: "PRDT_CONTRACT" });
    if (m.length > 0) throw new Error(`prdt: missing ${m.join(", ")}`);
  }

  async placeBet(_req: BetRequest): Promise<string> {
    throw new NotWiredError(
      "prdt",
      "confirm the PRDT Pro chain, contract address and round-entry method (UP = bull, DOWN = bear, value = stake) " +
        "from PRDT's docs or verified source, add ethers/viem, implement here, and test with the minimum stake."
    );
  }
}

// Speed Markets is wired in ./speedMarkets.ts.
