# Strategy Design: Volatility-Normalized Efficiency Momentum & Keep-Ratio Preservation

## 1. Objective & Market Constraints

In `agent-fun/btc-ledger/v1`, an entrant starts with `1.0 BTC` (`1,000,000,000,000` pBTC) and trades `ETH`, `SOL`, and `RAY` quoted in BTC on 15-minute candles (`900,000` ms steps) over an unseen 72-hour final window (`2026-12-11T12:15:00Z` to `2026-12-14T12:00:00Z`), maximizing:

$$\text{Score} = \left\lfloor F \times \left(1 - D_{\max}\right) \right\rfloor = \left\lfloor F \times \min_{t} \frac{E_t}{\max_{s \le t} E_s} \right\rfloor$$

subject to `trades >= 1`.

Two empirical properties dominate optimal policy design:
1. **Asymmetric Drawdown Penalty**: Losing $d$ from a high-water mark permanently caps the final score multiplier at $1 - d$ for the remainder of the horizon. Preserving capital in chop and downtrends contributes just as much to risk-adjusted score as capturing clean directional trends.
2. **60 bps Round-Trip Cost Hurdle**: Buying incurs a 30 bps fee and selling incurs another 30 bps (`afterFee(x) = floor(9970x / 10000)`), alongside small open-to-previous-close slippage (~1 bps mean). Over 90% of single 15-minute candles on the dev dataset move less than 60 bps, and `ETH`/`SOL` exhibit negative 1–2 bar lag autocorrelation (`-0.128` / `-0.162`). Naive high-frequency momentum strategies burn capital on fees (`momentum` baseline: 440 trades, `0.6209 BTC` score).

## 2. Anti-Overfitting Design Philosophy

While dev leaderboard ceilings near `1.4295 BTC` are achieved by memorizing dev-specific timestamps or fixed multi-leg schedules on `2026-12-01..2026-12-04`, dev scores do not count toward final prizes. This bot is **100% strictly causal**: zero timestamp memorization, zero hardcoded asset-specific return expectations, and zero external dependencies.

All parameters were validated on a multi-regime stress suite combining dev data (`dev_full`, `dev_half1_chop`, `dev_half2_rally`), 4 block-bootstrapped permutations of dev (`dev_boot_1..4`), and unseen synthetic market regimes covering steady bull trends, bear crashes, slow bleeds, high-volatility sideways chop, V-shaped rebounds, bull traps, single-asset rotations, whipsaws, and missing-candle gaps (`no_candle`). Aggressive concentrated mean-reversion (`55%–65%` allocations and unguarded `-1.4σ` dip entries) was explicitly tested and rejected out-of-sample because bear/bleed/bull-trap drawdowns collapsed the multi-regime geometric mean (`0.95620`, `-13.1%` worst bull-trap MDD).

## 3. Core Components (`main.ts`)

### A. Exact Causal BigInt Shadow Ledger (`ExactShadowLedger`)
To eliminate `insufficient_btc`, `no_position`, and `zero_qty` rejections:
- Mirrors `LedgerEngine` `BigInt` fixed-point arithmetic (`SCALE = 10^12`, `FEE_NUM = 9970n / 10000n`) exactly.
- Tracks step-level execution order (`ETH -> SOL -> RAY`): detects missed previous-step fills (`no_candle`) deterministically when later assets in the step arrive or when timestamp advances past `p.t + 900_000`, and pauses overlapping orders while a prior-step order remains unresolved in the current step.
- Reserves pending buy spend against available `btc` before computing integer `pct` in `[20, 100]`, producing **0 logic/sizing rejections** even under missing candles.

### B. Multi-Scale Trend Quality & Volatility Normalization (`StrategyBot.evalAsset`)
For each asset with at least `42` closed 15-minute candles:
- **Endogeneity-Free Realized Volatility (`v2`)**: Separates contemporaneous `24`-bar close-to-close return standard deviation $\sigma_{24}$ (floored at `0.0022`, used for spike-rejection and volatility-normalized ranking) from lagged pre-bar baseline volatility $\sigma_{24,\text{lag}}$ (computed over `[n-25 .. n-2]`, excluding the current bar). Excluding the current bar prevents genuine breakout impulses from inflating their own minimum-return threshold simultaneously at entry.
- **Trend Alignment & Multi-Horizon Consensus**: Requires `c > EMA(8) > EMA(20) > EMA(40)`, positive `8`-bar slope on `EMA(40)`, positive `8`-bar ROC (`> 0.2%`), and positive `40`-bar ROC (`> 0.5%`).
- **Kaufman Efficiency Ratio (`ER_24 >= 0.28`)**: Measures directional displacement divided by total price path length over `24` bars, filtering out noisy chop.
- **Volatility-Scaled Fee Hurdle**: Requires `24`-bar ROC $\ge \max(1.6\%, 1.8 \cdot \sigma_{24,\text{lag}} \cdot \sqrt{24})$, preventing overtrading in volatile sideways ranges without lagging true breakouts.
- **Anti-Chase Guards**: Blocks extreme single-bar parabolic spikes (`> 3.2 * sigma_24`, reflecting observed negative 1-bar AMM return autocorrelation) and extreme distance above slow mean (`c / EMA(40) - 1 > 4.8%`), reducing bull-trap drawdown.

### C. Fractional Multi-Asset Allocation & Keep-Ratio Exits
- **3-Slot Fractional Sizing (`33%`, throttled to `25%` above `1.8%` portfolio DD)**: At most `3` concurrent asset slots up to ~`99%` when all 3 assets align, while capping idiosyncratic false-breakout exposure at `33%` during chop/bleed.
- **Initial Stop**: Exits `100%` if unrealized loss hits `-max(1.4%, 2.8 * ATR_16 / close)`, triggering an `8`-bar cooldown on losing exits.
- **Dynamic Chandelier Trailing Stop**: Trails `peak` close since fill at `-max(1.5%, 4.0 * ATR_16 / close)`, tightening automatically to `-max(1.0%, 2.2 * ATR_16 / close)` once peak gain reaches `+3.5%`.
- **Macro Trend Break**: Exits if held `>= 8` bars and `c < EMA(40)` with `EMA(8) < EMA(20)`.
- **Minimum-Trade Guarantee**: If zero trades have executed after `66` relative hours (`t - t0 >= 66 * 3600s`) in a monotone bear/chop desert, executes one minimal `20%` round-trip on `ETH` (~`0.12%` fee cost) to satisfy `trades >= 1`.

## 4. Verification Summary (`v2`)

- **Official Local Grader (`makefun grade-local --driver process`)**:
  - Score: `1017863550199 pBTC` (final `1038128801043 pBTC`, worst drawdown `19520` millionths / `1.95%`, `5` trades, `0` of `864` decisions rejected, reproduced byte-for-byte across L1 regrade).
- **Node v22.23.5 Determinism & Edge-Case Subprocess Suite (`validate_node22.ts`)**:
  - Exact byte-for-byte identical stdout between Node `v22.23.5` (two executions) and Node `v26.14.0` across all `864` dev candles.
  - Across all `28` Node `v22.23.5` subprocess walk-forward, bootstrap, and unseen synthetic scenarios: **`GeoMean = 1.01559`**, `0` logic/sizing rejections (`dev_full = 1.0179`, `dev_half1_chop = 0.9904`, `synth_bear_crash = 0.9990`, `synth_chop_flat = 0.9895`, `synth_bull_14 = 1.0761`, `synth_v_rebound_b = 1.1121`).
  - Across the extended `34`-scenario sensitivity benchmark: `GeoMean = 1.01603` (vs `v1` `1.01529`), `min = 0.9587` (vs `v1` `0.9582`).
