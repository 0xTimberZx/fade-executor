# fade-executor

Places the **one** trade with a measured edge from PeeperBot: CORE and BTC (or
ETH) dump together over 30 minutes, then bet the major **bounces** over the
next 30. It does nothing else: no discretionary trades, no other setups, and it
never adds to a losing position.

**Status: dry run only.** The live bet functions for PRDT Pro and Speed Markets
are deliberately **not wired**. They refuse with a clear message until the
venue's contract is confirmed and tested. See "Going live" below.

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

## Rules on every bet, live or dry

| Rule | Default | Env |
|---|---|---|
| Live needs both switches | off | `LIVE_TRADING=true` **and** `VENUE=prdt\|speedmarkets` |
| Kill switch, checked every tick | off | `KILL_SWITCH=1`, or `npm run kill` |
| Stake per bet | $2 | `STAKE_USD` |
| Max per bet | $5 | `MAX_STAKE_PER_TRADE` |
| Max per UTC day | $20 | `MAX_STAKE_PER_DAY` |
| Stop for the day after N losses | 3 | `MAX_LOSSES_PER_DAY` |
| Skip a late signal | 60s | `MAX_LATE_SEC` |
| Live gate: stay dry until the record earns it | 50+ settled, 95% floor > 52.6% | `GATE_MIN_CALLS` (can only raise it) |
| Skip the NY open (weekdays 09:00–10:30 ET; ~breakeven in testing) | on | `SKIP_NY_OPEN=off` |
| Hold | 30 minutes only (15 min tested below breakeven) | fixed |

A live bet that fails places nothing and is marked handled, so it can never be
retried into a late entry. Every position is scored from price after its 30
minutes; flat counts as a loss.

## Going live — the checklist

Do not skip steps.

1. **The edge holds live.** PeeperBot's `fadewatch --report` shows 50+ settled
   calls with the win rate clearly above 52.6%.
2. **The dry run matches.** This bot's dry-run record over the same days agrees
   with the fade watch's.
3. **The venue is wired and reviewed.** Confirm the chain, contract address and
   bet method for PRDT Pro or Speed Markets from the venue's own docs or
   verified source. Implement `placeBet` in `src/venues/onchain.ts`, then place
   one minimum bet by hand through the code.
4. **A dedicated wallet** funded with only what the bot may lose. Never your
   main wallet, and never one used on Aave.
5. **The key is only a secret:** `WALLET_PRIVATE_KEY` in a gitignored `.env`
   or in GitHub secrets. Never commit it, paste it in chat, or screenshot it.
   The workflow passes it only when `LIVE_TRADING` is `true`.
6. **Start tiny:** keep the default caps for the first weeks.

The bot never trades BrokerForce and never touches any other repo or wallet.
