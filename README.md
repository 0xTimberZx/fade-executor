# fade-executor

Places the **one** trade with a measured edge from PeeperBot: CORE and BTC (or
ETH) dump together over 30 minutes, then bet the major **bounces** over the
next 30. It does nothing else: no discretionary trades, no other setups, and it
never adds to a losing position.

**Status: dry run.** Speed Markets (Arbitrum) is **wired**: checked against the
contract's verified source and simulated against the live contract. It still
places nothing until you turn it on *and* the live gate passes. PRDT Pro **can't**
be wired: its bets are placed off-chain on PRDT's servers (the Arbitrum
contract, ProBalance, only holds deposits) and PRDT has no public API.

**Speed Markets costs more than it looks.** A win pays 2× the buy-in, but about
13.5% of fees are added on top (LP fee ~11.5% + safe box 2%). On a 30-minute
bet you get **~1.76x what you spend**, so **breakeven is ~56.7%**, not 52.6%.
The gate uses 56.7%; the fade's live record (58.4%, floor 52.6% at 286 calls)
doesn't clear it yet.

## Run it

```bash
npm install
cp .env.example .env        # dry run by default; add Telegram to get pings
npm run status              # config (secrets hidden) + record so far
npm run once                # one pass now
npm run run -- --for 200    # wake after every 5m close for 200 minutes
npm run kill / npm run unkill
npm run test:telegram
```

On GitHub: **Actions → Executor → Run workflow** runs one job (60 minutes by
default, at most 200). It does not restart itself: this repo is private, so its
minutes count against the account's 2,000 included minutes. For an always-on
executor, run `npm run run` on a host you control.

## The setup (unchanged from the backtest)

At a 5m close, CORE is down ≥ 1.5% **and** BTC/ETH is down ≥ 0.15% versus 30
minutes earlier → bet UP for 30 minutes. Backtest (540 days, OKX 5m, entry at
the close): BTC 56.4%, ETH 57.3% vs 52.6% breakeven at a 1.9× payout. One bet
at a time per coin. A signal more than 60s old is skipped: in the backtest,
entering 5 minutes late was roughly breakeven.

**Coins: BTC only** by default, until ETH improves. Set the repository Variable
`TARGETS=BTCUSDT,ETHUSDT` to add ETH back. `GATE_RECORD` should then be the
record of the coins you trade (BTC-only from the fade report while ETH is off).

## Rules on every bet, live or dry

| Rule | Default | Env |
|---|---|---|
| Live needs both switches | off | `LIVE_TRADING=true` **and** `VENUE=speedmarkets` |
| Kill switch, checked every tick | off | `KILL_SWITCH=1`, or `npm run kill` |
| Spend per bet (buy-in + fees) | $3 on Speed Markets (its minimum is ~$2.05) | `STAKE_USD` |
| Max per bet | $5 | `MAX_STAKE_PER_TRADE` |
| Max per UTC day | $20 | `MAX_STAKE_PER_DAY` |
| Stop for the day after N losses | 3 | `MAX_LOSSES_PER_DAY` |
| Skip a late signal | 60s | `MAX_LATE_SEC` |
| Live gate: stay dry until the record earns it | 50+ settled, 95% floor > 56.7% on Speed Markets | `GATE_MIN_CALLS` (can only raise it) · `GATE_RECORD="wins/settled"` adds PeeperBot's fade watch record (same setup) |
| Refuse if live fees push breakeven above | 58% | `SPEED_MAX_BREAKEVEN` |
| Skip the NY open (weekdays 09:00–10:30 ET; ~breakeven in testing) | on | `SKIP_NY_OPEN=off` |
| Hold | 30 minutes only (15 min tested below breakeven) | fixed |

A live bet that fails places nothing and is marked handled, so it can never be
retried into a late entry. Every position is scored from price after its 30
minutes; flat counts as a loss.

## Going live — the checklist

Do not skip steps.

1. **The edge holds live, at this venue's price.** PeeperBot's fade report shows
   the 95% floor above **56.7%** (Speed Markets' breakeven). Copy the record into
   the repository Variable `GATE_RECORD`, e.g. `167/286`. The bot also counts its
   own settled dry runs.
2. **A dedicated wallet on Arbitrum** with only what the bot may lose: USDC
   (native, `0xaf88…5831`) for bets and a little ETH for gas. Never your main
   wallet, never one used on Aave.
3. **The key is only a secret:** `WALLET_PRIVATE_KEY` in GitHub secrets (or a
   gitignored `.env`). Never commit it, paste it in chat, or screenshot it. The
   workflow passes it only when `LIVE_TRADING` is `true`.
4. **Switch on:** repository Variables `LIVE_TRADING=true`, `VENUE=speedmarkets`,
   and `WALLET_ADDRESS` = the fade wallet's public address. The bot refuses to
   bet if the key belongs to any other wallet.
5. **One test bet by hand:** Actions → Executor → Run workflow, `testbet` =
   `BTCUSDT UP 3`. It places one real 30-minute bet (skipping the gate, not the
   caps or kill switch) and messages you the market address. Check it on
   speedmarkets.xyz.
6. **Start tiny:** keep the default caps ($5/bet, $20/day, stop after 3 losses).
   Until the gate passes, runs stay dry whatever the switches say.

How a live bet works: approve exactly this bet's cost to the Speed Markets AMM →
queue a 30-minute request on `SpeedMarketsAMMCreator` → Thales' keeper opens it
at the Pyth price within ~30s, or it expires and no USDC is taken → a win is paid
to the wallet automatically when it resolves.

The bot never trades BrokerForce and never touches any other repo or wallet.
