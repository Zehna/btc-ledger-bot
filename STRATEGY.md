# Strategy Design: Dual-Engine Causal Regime-Adaptive Architecture (`v4`)

## 1. Empirical Foundation: Vectorized & QuantStats Offline Audit (`v3+` -> `v4`)

Using an offline Python + TypeScript exact-ledger verification harness (`dex_cex_cache.json`: 4,996 Solana DEX 15m bars from make.fun's 4 pools + 6,000 Binance 15m CEX bars + Official Practice DEX + 9 synthetic stress scenarios), we tested three causal `v4` risk/execution modules individually and jointly against `v3+` (`cccc9b5`):

1. **Fee-Aware Expected Move Gate (`volBase * sqrt(24) >= 1.8%`)**: Blocks momentum entries during ultra-quiet sideways compression where 1-sigma expected 6h move does not clear `3 × 0.6%` Solana DEX round-trip friction (`60 bps`).
2. **Freqtrade-Style HWM Drawdown Ratchet (`peakEquity >= 1.015 BTC`)**: Once equity reaches `+1.5%`, dynamically ratchets the hard drawdown brake from `2.8%` to `1.4%`, caps position size at `24%`, and tightens loss cooldown to `6` bars—locking in gains while preventing late-window giveback.
3. **Cross-Asset ETH/BTC 4-Bar Breadth Guard (`r4_ETH >= -1.5%`)**: Blocks `SOL` `2.8σ` liquidity-flush mean-reversion if `ETH/BTC` also fell `> 1.5%` over the prior 4 bars, separating idiosyncratic Solana AMM flushes from correlated market-wide selloffs.

---

## 2. Empirical Validation Summary (`v4` vs `v3+`)

| Strategy Variant | Practice DEX | 17 Disjoint DEX (Med / P10 / GM) | 41 Rolling DEX (Med / P10 / GM) | 20 Disjoint CEX (Med / P10 / GM) | 37 Combined (Med / P10 / GM) | Avg MDD / Ulcer / CDaR95 | Rejections |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `v3+` (`cccc9b5`) | `1.02203` | `0.99718 / 0.98642 / 0.99649` | `0.99682 / 0.98599 / 0.99562` | `0.99700 / 0.97525 / 0.99351` | `0.99700 / 0.97762 / 0.99488` | `0.617% / 0.288% / 0.549%` | `0` |
| **`v4` (Promoted)** | **`1.02595`** | **`0.99721 / 0.98642 / 0.99753`** | **`0.99699 / 0.98599 / 0.99638`** | **`0.99733 / 0.98698 / 0.99648`** | **`0.99728 / 0.98696 / 0.99696`** | **`0.445% / 0.208% / 0.382%`** | **`0`** |

Key takeaways:
- **Median Score**: Improves on Practice (`+39.2 bps`), DEX17 (`0.99718 -> 0.99721`), DEX41 (`0.99682 -> 0.99699`), CEX20 (`0.99700 -> 0.99733`), and 37-Window Combined (`0.99700 -> 0.99728`).
- **Tail Protection (`P10` & QuantStats)**: 37-Window Combined `P10` jumps **`+93.4 bps`** (`0.97762 -> 0.98696`), CEX20 `P10` jumps **`+117.3 bps`** (`0.97525 -> 0.98698`), while Avg MaxDD (`0.617% -> 0.445%`), Ulcer Index (`0.288% -> 0.208%`), and CDaR95 (`0.549% -> 0.382%`) all drop by **~28–30%**.
- **Strict Determinism & Zero Rejections**: `0` logic or `after_end` rejections across Practice, DEX17, DEX41, CEX20, CEX49, and all 9 synthetic stress scenarios.
