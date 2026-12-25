import type { Dir } from "../signal.js";

export interface BetRequest {
  symbol: string; // BTCUSDT | ETHUSDT
  bet: Dir;
  stakeUsd: number;
  holdMin: number;
  /** Entry price the signal used (the strike the bet asks for). */
  price: number;
}

export interface Venue {
  readonly name: string;
  /** Throws with a plain reason when the venue is not fully configured. */
  assertReady(): void;
  /** Place one real bet. Returns the venue's reference (e.g. a tx hash). */
  placeBet(req: BetRequest): Promise<string>;
}

export class NotWiredError extends Error {
  constructor(venue: string, steps: string) {
    super(`${venue}: live betting is not wired yet — ${steps}`);
    this.name = "NotWiredError";
  }
}
