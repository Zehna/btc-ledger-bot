# Strategy Design: Dual-Engine Causal Regime-Adaptive Architecture (`v3+`)

## 1. Empirical Foundation: Solana DEX Microstructure vs. CEX & PDF v3 Audit

Before upgrading from `v2` (`LagVol_42`), we audited the `BTC_Ledger_v3_Dual_Engine_Blueprint` specification empirically against:
1. Official `288`-step Solana DEX Practice dataset (`2026-12-01..2026-12-04`)
2. **`4,996` historical 15m candles (`52` days, `Oct 17 – Dec 9, 2026`)** fetched directly from make.fun's 4 Solana DEX pools via GeckoTerminal (`cbBTC/USDC` Orca Whirlpool, `WETH/SOL` Orca Whirlpool, `SOL/USDC` Raydium AMM v4, `RAY/USDC` Raydium AMM v4)
3. **`6,000` historical 15m candles (`62` days, `Oct 7 – Dec 9, 2026`)** from `data-api.binance.vision`
4. `9` synthetic stress scenarios (zero-move flat market, bull/bear/chop/bull-trap/V-rebound/SOL rotation/3% missing-candle gaps)

Our quantitative ablation falsified three flawed assumptions in the raw v3 PDF blueprint and isolated four causal upgrades that dominate across both practice and blind out-of-sample Solana DEX windows:
- **Falsified Raw `Conv45%` Sizing**: Jumping to `45%` size on low-drawdown breakouts increased worst drawdown (`1.95%` practice, `0.68%` median DEX) and degraded out-of-sample geometric mean (`0.99253` vs `v2` `0.99326` on 17 disjoint DEX 72h regimes).
- **Falsified Raw Unfiltered `SOL MR`**: Entering `z <= -2.6, r1 <= -1.2%` indiscriminately during market-wide BTC spikes/cascades increased drawdown and added fee churn (`DEX_OOS` fell `-2.8 bps`). Filtering specifically for **idiosyncratic Solana AMM liquidity flushes** (`r_SOL - r_ETH <= -0.6%` when `ETH` is present in the same step, `z <= -2.8`, `r1 <= -1.4%`, `r12 >= -2.5%`) isolates genuine DEX pool overshoots.
- **Fixed Lockstep Bug in PDF Layer 3**: Picking `fbAsset` on the `'RAY'` tick and immediately emitting `buy` on `'RAY'` would mismatch `ExactShadowLedger` whenever `fbAsset` was `'ETH'` or `'SOL'`. Saving `this.fbAsset` and waiting for the next `a === this.fbAsset` tick preserves strict lockstep synchronization (`0` rejections).
- **Eliminated Step-287 `after_end` Rejections**: Suppressing orders at `elapsedHours >= 71.75` lets the closing liquidation settle held inventory at identical `30 bps` fee with zero rejected actions.

---

## 2. Three-Layer Causal Dual-Engine Architecture (`main.ts`)

### Layer 1: Upgraded `LagVol_42` Momentum Core (`main.ts`)
- **Multi-Scale & Long-Horizon Structural Gate (`ER_40 >= 0.16`)**: Retains `n >= 42`, `c > EMA8 > EMA20 > EMA40`, `ROC_8 > 0.2%`, `ROC_40 > 0.5%`, `slope_40 >= 0`, `ER_24 >= 0.28`, `ROC_24 >= max(1.6%, 1.8 * sigma_lag * sqrt(24))`, `ext_40 <= 4.8%`, `barSpike <= 3.2`, while adding a 10-hour structural trend filter (`ER_40 >= 0.16`) to avoid premature chop breakouts.
- **Close-to-Close Volatility-Parity Conviction Sizing & Hard DD Brake**: Because `LedgerCandle.h/l` spans `(alt_high/btc_low .. alt_low/btc_high)` (~2x true ratio range), sizing scales inversely with **close-to-close pre-bar return volatility** `volBase`:
  - Base `33%`, high conviction `36%` (`ddPpm < 4,000n && ER_24 >= 0.35 && ROC_24 >= 1.15 * minRoc`), throttled to `24%` when `ddPpm >= 18,000n`, and hard-blocked at `ddPpm >= 28,000n` (`2.8%`).
  - Final size is volatility-capped via `max(22, min(targetSize, round((0.0055 / volBase) * 33)))` and blocked past `elapsedHours >= 70.0`.
- **10-Bar Early Stall Harvest & `+5.5%` Asymmetric Profit Lock**:
  - Exits stalled momentum trades at `barsHeld >= 10 && pnl < 0.1% && c < EMA20` before rolling over into `-1.4%` stops.
  - Once unrealized gain reaches `+5.5%` (`!partialDone`), banks **`22%` partial profit** directly into `btc` cash while keeping the remaining inventory trailing on the dynamic Chandelier stop (`-max(1.0%, 2.2 * atrPct)`).

### Layer 2: Decoupled `SOL`-Only `2.8σ` Solana DEX Liquidity-Flush Snapback (`MR`)
- Active for `a === 'SOL' && n >= 16 && ddPpm < 12,000n && elapsedHours < 70.0` with no open SOL position (`heldCount < 3`, `availPct >= 21`, contemporaneous `ETH` candle verified present).
- Enters `28%` (`mode = 'MR'`) iff `z1 <= -2.8 && r1 <= -1.4% && r12 >= -2.5% && (r1 - r_ETH <= -0.6%)`.
- Dedicated fast harvest: sells `100%` iff `pnl >= +1.5% || (pnl >= +0.75% && c >= EMA8) || pnl <= -max(1.1%, 2.2 * atrPct) || barsHeld >= 3` (`10`-bar cooldown on losing exits).

### Layer 3: Lockstep-Safe Minimum-Variance Anti-Zero-Trade Insurance (`FB`)
- If `tradesCount === 0 && !hasAnyPending() && fallbackPhase === 0 && elapsedHours >= 67.0`: selects `fbAsset = arg min_{ETH,SOL,RAY} (std16(x) - 0.15 * clamp(r4(x), -0.01, 0.01))` on the `'RAY'` tick, executes `20%` buy on `fbAsset`'s own arrival tick, and sells `100%` on `fbAsset`'s next candle (`>= 2` filled trades, `~0.12%` expected drag).

---

## 3. Empirical Validation Summary

| Strategy Variant | Practice DEX Score | Practice MDD | 17 Disjoint DEX 72h GM | Blind DEX OOS GM (2nd Half) | 20 Disjoint CEX 72h GM | Rejections |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `v2` (`LagVol_42` baseline) | `1.01786` (`5` trades) | `1.952%` | `0.99326` | `0.99295` | `0.98853` | `0` (`after_end` on CEX) |
| `v3 PDF Blueprint` (`exact`) | `1.01786` (`5` trades) | `1.952%` | `0.99253` | `0.99265` | `0.98913` | `1` (`no_candle` on SOL) |
| **`v3+ Upgraded Dual-Engine` (`main.ts`)** | **`1.02203`** (`6` trades) | **`1.589%`** | **`0.99649`** | **`0.99677`** | **`0.99351`** | **`0` across all suites** |
