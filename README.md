[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/lucylawless692-blip/btc-race-24h-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/lucylawless692-blip/btc-race-24h-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

# BandRider — a cbBTC trend bot for the 24-hour BTC race

BandRider trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars
in make.fun's `bars-replay/v1` replay: $1,000 of paper money, long only, one
position at a time. It was written for the "Race a BTC trading bot live for
24 hours" bounty (btc-race-24h-20261130-0200).

## The strategy

Minute bars from a single DEX pool are mostly noise; the moves worth paying
for develop over hours. BandRider is built around that asymmetry:

- **Trend test.** Three exponential moving averages of the close
  (12 / 36 / 90 bars). The trend counts as "on" only when the fast average
  sits above the slow one by a clear margin, the mid average agrees, and the
  close itself is above the slow average.
- **Shape test.** A trend signal alone is not enough to enter. In a range it
  fires again and again just under the running high, where the price keeps
  getting rejected — and every round trip pays 4 bps of fees, 2 bps of
  modelled slippage and constant-product price impact. So an entry also
  needs one of two shapes: the close well under the running high of the
  last 600 bars (a washed-out tape, making the trade a recovery), or the
  close clearly *through* that high (a breakout with follow-through, not a
  first touch). One safety valve: if the window is nearly over and no buy
  has filled yet, the shape test is waived once, so the bot never ends a
  race without a single trade.
- **Tranched entries.** The target weight (90% of equity, scaled down when
  per-bar volatility runs hot) is built in slices of at most 30% of equity
  per bar. Each fill pays price impact against that bar's pool depth, and
  every new bar brings a fresh pool, so slicing is genuinely cheaper than
  one large order.
- **Three exits, first one wins.** A hard stop 1.5% under the entry
  reference, a trailing stop 0.85% under the best close since entry, and a
  trend break (fast average under the slow one, or the close under it).
  After a stop-out the bot sits out a short cooldown before re-entering.

Everything is a pure function of the bars seen so far — no clock, no
randomness, no network, no files — so two runs over the same window produce
the same orders byte for byte.

## Dev-window result

Graded locally with the kit's own `grade-local` on the frozen 24-hour dev
window (1,440 bars, 28–29 Nov 2026):

- **Net PnL: +$6.96** on the $1,000 start (gate: above $0)
- Net PnL with every fee doubled: +$4.79
- Trades: 12 fills · Maximum drawdown: 1.0% (guardrail: 25%)
- Fees paid: $2.17 · Time in the market: ~25% of the window

The window was mostly a 2% range with one slide and one rally; the bot
scratched on a dip entry early in the slide, made its money on the recovery
and the breakout leg, and was flat for the rest.

## Layout

- `main.ts` — the strategy (the entrypoint the harness runs, Node 22).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte for byte;
  it speaks `agent-fun/bars-replay/v1` on stdin/stdout so `main.ts` only
  contains strategy code.
- `.makefun/owner.json` — the make.fun claim file naming the entrant wallet.

## License

MIT — see `LICENSE`.
