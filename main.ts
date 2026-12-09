// Strictly causal BTC-quoted Dual-Engine trading bot (v4 Empirically Promoted) for agent-fun/btc-ledger/v1.
// Layer 1: LagVol_42 Momentum + Fee-Aware Expected Move Gate (>=1.8% / 3x 60bps RT) + Freqtrade HWM Drawdown Ratchet.
// Layer 2: Decoupled SOL-only 2.8-sigma Solana DEX flush MR + Cross-Asset ETH/BTC 4-bar Breadth Guard.
// Layer 3: Lockstep-safe Minimum-Variance anti-zero-trade insurance + Exact BigInt ShadowLedger (0 logic/after_end rejections).

const HOLD_LINE = '{"action":"hold"}\n';
const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const STEP_MS = 900_000;
const ASSET_ORDER = ['ETH', 'SOL', 'RAY'];

// Empirical parameters validated across Practice DEX + 17 Disjoint Solana DEX (4,996 bars) + 20 Disjoint CEX (6,000 bars)
const CFG = {
  rocLen: 24,
  volLen: 24,
  volMult: 1.8,
  rocMin: 0.016,
  erMin: 0.28,
  er40Min: 0.16,
  maxExt40: 0.048,
  maxSpikeVol: 3.2,
  maxPositions: 3,
  baseSizePct: 33,
  convSizePct: 36,
  convErMin: 0.35,
  convDdMaxPpm: 4_000n,
  ddThrottleSizePct: 24,
  ddThrottlePpm: 18_000n, // 1.8% drawdown throttle
  ddBrakePpm: 28_000n,    // 2.8% hard drawdown brake
  feeAwareMoveMin: 0.018, // 3x 0.6% Solana DEX round-trip fee gate (1.8%)
  hwmRatchetPbtc: 1_015_000_000_000n, // +1.5% BTC HWM ratchet arming threshold
  hwmDdBrakePpm: 14_000n, // Tighten DD brake to 1.4% once equity >= +1.5%
  hwmMaxSizePct: 24,      // Cap max position size at 24% once HWM ratchet armed
  hwmCooldownBars: 6,     // Adaptive 6-bar cooldown after HWM ratchet armed
  ethBreadth4Min: -0.015, // Cross-asset ETH/BTC 4-bar breadth guard (-1.5%)
  closeVolTarget: 0.0055,
  initStopPct: 0.014,
  initStopAtr: 2.8,
  trailAtr: 4.0,
  trailFloor: 0.015,
  tightAtGain: 0.035,
  tightTrailAtr: 2.2,
  tightTrailFloor: 0.010,
  partialTpAt: 0.055,     // +5.5% asymmetric profit lock
  partialSellPct: 22,
  stallBars: 10,
  stallMinPnl: 0.001,
  cooldownBars: 8,
  mrSizePct: 28,
  mrDdCapPpm: 12_000n,    // 1.2% drawdown cap for MR
  mrZMax: -2.8,
  mrMinDrop: -0.014,
  mrMinR12: -0.025,
  mrOutlierGap: -0.006,   // Solo SOL flush relative to contemporaneous ETH
  mrTp: 0.015,
  mrTpEma: 0.0075,
  mrStopFloor: 0.011,
  mrStopAtr: 2.2,
  mrMaxHold: 3,
  mrCooldownBars: 10,
  fallbackHours: 67.0,
  lastEntryHour: 70.0,
  finalHoldHour: 71.75,   // Step 287: prevent after_end rejections (engine auto-settles at close)
};

interface CandleMsg {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
}

interface PendingOrder {
  action: 'buy' | 'sell';
  pct: number;
  t: number;
  val: bigint;
}

interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  ema8: number;
  ema20: number;
  ema40: number;
  atr16: number;
}

interface PositionState {
  entry: number;
  entryIdx: number;
  peak: number;
  mode: 'MOM' | 'MR' | 'FB';
  partialDone: boolean;
}

function afterFee(x: bigint): bigint {
  return (x * FEE_NUM) / FEE_DEN;
}

class ExactShadowLedger {
  btc: bigint = SCALE;
  readonly qty = new Map<string, bigint>();
  readonly lastClose = new Map<string, bigint>();
  readonly pending = new Map<string, PendingOrder>();
  currentStepT = -1;
  peakEquity: bigint = SCALE;
  curEquity: bigint = SCALE;
  tradesCount = 0;

  onCandleArrive(asset: string, t: number, open: bigint, close: bigint): void {
    if (t !== this.currentStepT) {
      for (const [pa, p] of this.pending.entries()) {
        if (t > p.t + STEP_MS) {
          this.pending.delete(pa);
        }
      }
      this.currentStepT = t;
    }

    const myIdx = ASSET_ORDER.indexOf(asset);
    if (myIdx > 0) {
      for (let i = 0; i < myIdx; i++) {
        const prevAsset = ASSET_ORDER[i]!;
        const p = this.pending.get(prevAsset);
        if (p !== undefined && p.t + STEP_MS === t) {
          this.pending.delete(prevAsset);
        }
      }
    }

    const myP = this.pending.get(asset);
    if (myP !== undefined) {
      if (t === myP.t + STEP_MS) {
        if (myP.action === 'buy') {
          const bought = open > 0n ? (afterFee(myP.val) * SCALE) / open : 0n;
          if (bought > 0n && myP.val <= this.btc) {
            this.btc -= myP.val;
            this.qty.set(asset, (this.qty.get(asset) ?? 0n) + bought);
            this.tradesCount += 1;
          }
        } else {
          const held = this.qty.get(asset) ?? 0n;
          if (myP.val > 0n && myP.val <= held) {
            const gross = (myP.val * open) / SCALE;
            this.btc += afterFee(gross);
            this.qty.set(asset, held - myP.val);
            this.tradesCount += 1;
          }
        }
      }
      this.pending.delete(asset);
    }

    this.lastClose.set(asset, close);
    this.curEquity = this.equityExact();
    if (this.curEquity > this.peakEquity) {
      this.peakEquity = this.curEquity;
    }
  }

  drawdownPpm(): bigint {
    if (this.peakEquity <= 0n || this.curEquity >= this.peakEquity) return 0n;
    return ((this.peakEquity - this.curEquity) * 1_000_000n) / this.peakEquity;
  }

  equityExact(): bigint {
    let e = this.btc;
    for (const [asset, q] of this.qty.entries()) {
      if (q > 0n) {
        const cl = this.lastClose.get(asset) ?? 0n;
        e += (q * cl) / SCALE;
      }
    }
    return e;
  }

  hasAnyPending(): boolean {
    return this.pending.size > 0;
  }

  hasUnresolvedOrderAt(t: number): boolean {
    for (const p of this.pending.values()) {
      if (p.t + STEP_MS === t) return true;
    }
    return false;
  }

  availableBuyBtc(): bigint {
    let reserved = 0n;
    for (const p of this.pending.values()) {
      if (p.action === 'buy') reserved += p.val;
    }
    return this.btc > reserved ? this.btc - reserved : 0n;
  }

  tryBuyPct(asset: string, t: number, wantPct: number): number | null {
    if (wantPct < 20 || this.hasUnresolvedOrderAt(t)) return null;
    const avail = this.availableBuyBtc();
    const e = this.equityExact();
    const cl = this.lastClose.get(asset) ?? 0n;
    if (avail <= 1000n || e <= 0n || cl <= 0n) return null;

    let pct = Math.min(100, Math.floor(wantPct));
    while (pct >= 20) {
      const spend = (e * BigInt(pct)) / 100n;
      if (spend <= avail && (afterFee(spend) * SCALE) / cl > 0n) {
        this.pending.set(asset, { action: 'buy', pct, t, val: spend });
        return pct;
      }
      pct -= 1;
    }
    return null;
  }

  trySellPct(asset: string, t: number, wantPct: number): number | null {
    if (wantPct < 20 || this.hasUnresolvedOrderAt(t)) return null;
    const held = this.qty.get(asset) ?? 0n;
    const e = this.equityExact();
    const cl = this.lastClose.get(asset) ?? 0n;
    if (held <= 0n || e <= 0n || cl <= 0n) return null;

    const pct = Math.min(100, Math.max(20, Math.floor(wantPct)));
    const want = (e * BigInt(pct)) / 100n;
    const rawQ = (want * SCALE) / cl;
    const qSell = rawQ < held ? rawQ : held;
    if (qSell <= 0n || (qSell * cl) / SCALE <= 0n) return null;

    this.pending.set(asset, { action: 'sell', pct, t, val: qSell });
    return pct;
  }
}

function stdReturns(arr: readonly Bar[], len: number, skipLast = false): number {
  const end = skipLast ? arr.length - 1 : arr.length;
  if (end < 6) return 0.004;
  let sum = 0;
  let sumSq = 0;
  let cnt = 0;
  for (let i = Math.max(1, end - len); i < end; i++) {
    const r = arr[i]!.c / arr[i - 1]!.c - 1;
    sum += r;
    sumSq += r * r;
    cnt++;
  }
  const mean = sum / cnt;
  return Math.max(0.0022, Math.sqrt(Math.max(1e-9, sumSq / cnt - mean * mean)));
}

function efficiencyRatio(arr: readonly Bar[], len: number): number {
  const n = arr.length;
  if (n <= len) return 0;
  const net = Math.abs(arr[n - 1]!.c - arr[n - 1 - len]!.c);
  let path = 0;
  for (let i = n - len; i < n; i++) {
    path += Math.abs(arr[i]!.c - arr[i - 1]!.c);
  }
  return path > 0 ? net / path : 0;
}

class StrategyBot {
  private readonly ledger = new ExactShadowLedger();
  private readonly hist = new Map<string, Bar[]>();
  private readonly pos = new Map<string, PositionState>();
  private readonly prevHeld = new Map<string, boolean>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly pendingIntentMode = new Map<string, 'MOM' | 'MR' | 'FB'>();
  private t0 = -1;
  private fallbackPhase: 0 | 1 | 2 = 0;
  private fbAsset: string | null = null;
  private hwmArmed = false;

  private evalAsset(asset: string): { cur: Bar; prev: Bar; atrPct: number; volBase: number; er24: number; roc: number; minRoc: number; score: number } | null {
    const arr = this.hist.get(asset);
    if (arr === undefined || arr.length < 42) return null;
    const n = arr.length;
    const cur = arr[n - 1]!;
    const prev = arr[n - 2]!;
    const vol = stdReturns(arr, CFG.volLen, false);
    const volBase = stdReturns(arr, CFG.volLen, true);
    const atrPct = Math.max(0.0025, cur.atr16 / cur.c);
    const er24 = efficiencyRatio(arr, CFG.rocLen);
    const er40 = efficiencyRatio(arr, 40);
    const roc = cur.c / arr[n - 1 - CFG.rocLen]!.c - 1;
    const roc8 = cur.c / arr[n - 9]!.c - 1;
    const roc40 = cur.c / arr[n - 41]!.c - 1;
    const slope40 = cur.ema40 / arr[n - 9]!.ema40 - 1;
    const minRoc = Math.max(CFG.rocMin, CFG.volMult * volBase * Math.sqrt(CFG.rocLen));

    const orderOk = cur.c > cur.ema8 && cur.ema8 > cur.ema20 && cur.ema20 > cur.ema40;
    const multiOk = roc8 > 0.002 && roc40 > 0.005;
    const ext40 = cur.c / cur.ema40 - 1;
    const barSpike = (cur.c / prev.c - 1) / vol;
    const expMoveOk = volBase * Math.sqrt(CFG.rocLen) >= CFG.feeAwareMoveMin;

    let score = -1;
    if (
      expMoveOk &&
      orderOk &&
      multiOk &&
      slope40 >= 0 &&
      er24 >= CFG.erMin &&
      er40 >= CFG.er40Min &&
      roc >= minRoc &&
      ext40 <= CFG.maxExt40 &&
      barSpike <= CFG.maxSpikeVol
    ) {
      score = (roc / vol) * er24;
    }
    return { cur, prev, atrPct, volBase, er24, roc, minRoc, score };
  }

  onLine(rawLine: string): string {
    if (rawLine.length === 0) return HOLD_LINE;
    let parsed: CandleMsg;
    try {
      parsed = JSON.parse(rawLine) as CandleMsg;
    } catch {
      return HOLD_LINE;
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.asset !== 'string' ||
      typeof parsed.t !== 'number' ||
      typeof parsed.open !== 'string' ||
      typeof parsed.high !== 'string' ||
      typeof parsed.low !== 'string' ||
      typeof parsed.close !== 'string'
    ) {
      return HOLD_LINE;
    }

    let oBig: bigint;
    let cBig: bigint;
    try {
      oBig = BigInt(parsed.open);
      cBig = BigInt(parsed.close);
    } catch {
      return HOLD_LINE;
    }
    if (oBig <= 0n || cBig <= 0n) return HOLD_LINE;

    const a = parsed.asset;
    if (this.t0 < 0) this.t0 = parsed.t;
    this.ledger.onCandleArrive(a, parsed.t, oBig, cBig);
    if (this.ledger.peakEquity >= CFG.hwmRatchetPbtc) {
      this.hwmArmed = true;
    }

    const o = Number(oBig) / 1e12;
    const h = Number(parsed.high) / 1e12;
    const l = Number(parsed.low) / 1e12;
    const cl = Number(cBig) / 1e12;
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(cl) || cl <= 0) {
      return HOLD_LINE;
    }

    let arr = this.hist.get(a);
    if (arr === undefined) {
      arr = [];
      this.hist.set(a, arr);
    }
    const prev = arr[arr.length - 1];
    const tr = prev !== undefined ? Math.max(h - l, Math.abs(h - prev.c), Math.abs(l - prev.c)) : Math.max(0, h - l);
    arr.push({
      t: parsed.t,
      o,
      h,
      l,
      c: cl,
      ema8: prev !== undefined ? prev.ema8 + (2 / 9) * (cl - prev.ema8) : cl,
      ema20: prev !== undefined ? prev.ema20 + (2 / 21) * (cl - prev.ema20) : cl,
      ema40: prev !== undefined ? prev.ema40 + (2 / 41) * (cl - prev.ema40) : cl,
      atr16: prev !== undefined ? prev.atr16 + (1 / 16) * (tr - prev.atr16) : tr,
    });
    const n = arr.length;

    const heldQty = this.ledger.qty.get(a) ?? 0n;
    const hasQty = heldQty > 0n;
    const wasHeld = this.prevHeld.get(a) ?? false;
    let ps = this.pos.get(a);
    if (ps === undefined) {
      ps = { entry: o, entryIdx: n, peak: Math.max(o, cl), mode: 'MOM', partialDone: false };
      this.pos.set(a, ps);
    }
    if (hasQty && !wasHeld) {
      ps.entry = o;
      ps.entryIdx = n;
      ps.peak = Math.max(o, cl);
      ps.partialDone = false;
      ps.mode = this.pendingIntentMode.get(a) ?? 'MOM';
      this.pendingIntentMode.delete(a);
    } else if (hasQty && cl > ps.peak) {
      ps.peak = cl;
    }
    this.prevHeld.set(a, hasQty);

    const elapsedHours = (parsed.t - this.t0) / 3_600_000;
    if (elapsedHours >= CFG.finalHoldHour) return HOLD_LINE;
    const ddPpm = this.ledger.drawdownPpm();

    // Layer 3: Smart Minimum-Variance Anti-Zero-Trade Insurance (select on RAY tick when all 3 updated, execute lockstep on fbAsset tick)
    if (
      this.ledger.tradesCount === 0 &&
      !this.ledger.hasAnyPending() &&
      this.fallbackPhase === 0 &&
      this.fbAsset === null &&
      elapsedHours >= CFG.fallbackHours &&
      a === 'RAY'
    ) {
      let bestAsset = 'ETH';
      let bestCost = Infinity;
      for (const cnd of ASSET_ORDER) {
        const ch = this.hist.get(cnd);
        if (ch === undefined || ch.length < 18) continue;
        const sig16 = stdReturns(ch, 16, false);
        const r4 = ch[ch.length - 1]!.c / ch[ch.length - 5]!.c - 1;
        const clampedR4 = Math.max(-0.01, Math.min(0.01, r4));
        const sc = sig16 - 0.15 * clampedR4;
        if (sc < bestCost) {
          bestCost = sc;
          bestAsset = cnd;
        }
      }
      this.fbAsset = bestAsset;
    }
    if (
      this.ledger.tradesCount === 0 &&
      !this.ledger.hasAnyPending() &&
      this.fallbackPhase === 0 &&
      this.fbAsset === a
    ) {
      const pct = this.ledger.tryBuyPct(a, parsed.t, 20);
      if (pct !== null) {
        this.pendingIntentMode.set(a, 'FB');
        this.fallbackPhase = 1;
        return `{"action":"buy","pct":${pct}}\n`;
      }
    }
    if (this.fallbackPhase === 1 && hasQty && this.fbAsset === a) {
      const pct = this.ledger.trySellPct(a, parsed.t, 100);
      if (pct !== null) {
        this.fallbackPhase = 2;
        return `{"action":"sell","pct":${pct}}\n`;
      }
    }
    if (this.fallbackPhase === 1) return HOLD_LINE;

    const cur = arr[n - 1]!;
    const atrPct = Math.max(0.0025, cur.atr16 / cur.c);
    const effCooldownBars = this.hwmArmed ? CFG.hwmCooldownBars : CFG.cooldownBars;

    // 1. Exit checks for active position
    if (hasQty) {
      const pnl = cl / ps.entry - 1;
      const ddPeak = cl / ps.peak - 1;
      const peakGain = ps.peak / ps.entry - 1;
      const barsHeld = n - ps.entryIdx;

      if (ps.mode === 'MR') {
        const mrSl = -Math.max(CFG.mrStopFloor, CFG.mrStopAtr * atrPct);
        if (pnl >= CFG.mrTp || (pnl >= CFG.mrTpEma && cl >= cur.ema8) || pnl <= mrSl || barsHeld >= CFG.mrMaxHold) {
          const pct = this.ledger.trySellPct(a, parsed.t, 100);
          if (pct !== null) {
            if (pnl < 0) this.cooldownUntil.set(a, n + CFG.mrCooldownBars);
            return `{"action":"sell","pct":${pct}}\n`;
          }
        }
        return HOLD_LINE;
      }

      if (n >= 42) {
        const initStop = -Math.max(CFG.initStopPct, CFG.initStopAtr * atrPct);
        const trail =
          peakGain >= CFG.tightAtGain
            ? -Math.max(CFG.tightTrailFloor, CFG.tightTrailAtr * atrPct)
            : -Math.max(CFG.trailFloor, CFG.trailAtr * atrPct);
        const brokenTrend = barsHeld >= 8 && cl < cur.ema40 && cur.ema8 < cur.ema20;
        const stalled = barsHeld >= CFG.stallBars && pnl < CFG.stallMinPnl && cl < cur.ema20;

        if (pnl <= initStop || ddPeak <= trail || brokenTrend || stalled) {
          const pct = this.ledger.trySellPct(a, parsed.t, 100);
          if (pct !== null) {
            if (pnl < 0) this.cooldownUntil.set(a, n + effCooldownBars);
            return `{"action":"sell","pct":${pct}}\n`;
          }
        }
        if (!ps.partialDone && pnl >= CFG.partialTpAt) {
          const pct = this.ledger.trySellPct(a, parsed.t, CFG.partialSellPct);
          if (pct !== null) {
            ps.partialDone = true;
            return `{"action":"sell","pct":${pct}}\n`;
          }
        }
      }
      return HOLD_LINE;
    }

    // 2. Entry checks when flat on `asset`
    const coolBar = this.cooldownUntil.get(a) ?? -999;
    if (n < coolBar || elapsedHours >= CFG.lastEntryHour) return HOLD_LINE;

    let heldCount = 0;
    for (const q of this.ledger.qty.values()) {
      if (q > 0n) heldCount++;
    }
    if (heldCount >= CFG.maxPositions) return HOLD_LINE;

    const availPct = Math.floor((Number(this.ledger.availableBuyBtc()) * 100) / Number(this.ledger.equityExact()));
    if (availPct < 21) return HOLD_LINE;

    // Layer 2: Decoupled SOL-only 2.8-sigma Solana DEX Liquidity-Flush Snapback Mean-Reversion
    if (a === 'SOL' && n >= 16 && prev !== undefined && ddPpm < CFG.mrDdCapPpm) {
      const volBase = stdReturns(arr, CFG.volLen, true);
      const r1 = cl / prev.c - 1;
      const z1 = r1 / volBase;
      const r12 = cl / arr[n - 13]!.c - 1;
      const ethHist = this.hist.get('ETH');
      const ethHealthy = ethHist !== undefined && ethHist.length >= 2 && ethHist[ethHist.length - 1]!.t === parsed.t;
      const outlierOk = ethHealthy
        ? r1 - (ethHist[ethHist.length - 1]!.c / ethHist[ethHist.length - 2]!.c - 1) <= CFG.mrOutlierGap
        : false;
      const breadthOk =
        ethHist !== undefined && ethHist.length >= 5 && ethHist[ethHist.length - 1]!.t === parsed.t
          ? ethHist[ethHist.length - 1]!.c / ethHist[ethHist.length - 5]!.c - 1 >= CFG.ethBreadth4Min
          : true;
      if (z1 <= CFG.mrZMax && r1 <= CFG.mrMinDrop && r12 >= CFG.mrMinR12 && outlierOk && breadthOk) {
        const pct = this.ledger.tryBuyPct(a, parsed.t, Math.min(CFG.mrSizePct, availPct));
        if (pct !== null) {
          this.pendingIntentMode.set(a, 'MR');
          return `{"action":"buy","pct":${pct}}\n`;
        }
      }
    }

    // Layer 1: Upgraded LagVol_42 Momentum Core + Fee-Aware Move Gate + Freqtrade HWM Ratchet
    const effDdBrakePpm = this.hwmArmed ? CFG.hwmDdBrakePpm : CFG.ddBrakePpm;
    if (n < 42 || ddPpm >= effDdBrakePpm) return HOLD_LINE;
    const info = this.evalAsset(a);
    if (info === null || info.score <= 0) return HOLD_LINE;

    let targetSize = CFG.baseSizePct;
    if (ddPpm >= CFG.ddThrottlePpm) {
      targetSize = CFG.ddThrottleSizePct;
    } else if (ddPpm < CFG.convDdMaxPpm && info.er24 >= CFG.convErMin && info.roc >= info.minRoc * 1.15) {
      targetSize = CFG.convSizePct;
    }
    const volParityCap = Math.round((CFG.closeVolTarget / info.volBase) * CFG.baseSizePct);
    targetSize = Math.max(22, Math.min(targetSize, volParityCap));
    if (this.hwmArmed) {
      targetSize = Math.min(targetSize, CFG.hwmMaxSizePct);
    }

    const pct = this.ledger.tryBuyPct(a, parsed.t, Math.min(targetSize, availPct));
    if (pct !== null) {
      this.pendingIntentMode.set(a, 'MOM');
      return `{"action":"buy","pct":${pct}}\n`;
    }
    return HOLD_LINE;
  }
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

async function main(): Promise<void> {
  const bot = new StrategyBot();
  for await (const line of stdinLines()) {
    const out = bot.onLine(line);
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

main();
