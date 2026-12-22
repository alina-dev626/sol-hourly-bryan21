# Low-Water Lantern

![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/alina-dev626/sol-hourly-bryan21/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/alina-dev626/sol-hourly-bryan21/reward.svg)

Entry for the [Solana 1H Bar Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
on [make.fun](https://make.fun). Paper money only; no real funds are traded.

## Strategy

Cash when cold, full size only into a stabilising washout. On hourly
Solana bars, chasing strength is expensive and deep washouts bounce, so
the main rule buys only when a blended "submersion" gauge —
-(0.4·r6 + 0.3·r12 + 0.2·r24) + 0.45·(distance under the 36h high) —
reaches 5%, the close sits at least 5% under that high, the 6h return
is at most -1%, the last hour is not in freefall, and RSI(14) is washed
out at 32 or below. At most four positions of 25% of equity, deepest
submersion first. Exits after 30 bars, at +6%, on a 1.5% trailing
give-back once up 3%, or at -7%, with a 6-bar re-entry cooldown.

A rising-tide exception covers a climbing final window: only when the
median 24h return is above +1.2% with at least 5 of 7 assets green does
it buy shallow pullbacks inside uptrends (r24 > 0.5%, EMA6 > EMA18,
r6 back in [-2.8%, -0.4%]) — the dip inside the trend, never the
extension. Equity 9% under its peak halves new size and raises the
entry bar, and the 8-trade guardrail floor is met by relaxing gates
late in the window rather than churning early. Deterministic, long
only, no leverage.

Local dev-window grade (`grade-local`, process driver): net PnL
+742.48 USDC versus -869.34 USDC for the buy-and-hold baseline,
26 trades over 6 symbols, max drawdown 3.28%, guardrails met,
0 rejected orders, reproduced byte for byte on regrade.

## Layout
- `main.ts` — the bot (Node 22, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored unchanged.

## License
MIT — see [LICENSE](LICENSE).
