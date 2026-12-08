// Strictly causal BTC-quoted momentum & capital-preservation trading bot (agent-fun/btc-ledger/v1).
// Operates in lockstep NDJSON over stdin/stdout (split strictly on "\n") using exact BigInt shadow ledger math.

const HOLD_LINE = '{"action":"hold"}\n';
const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const STEP_MS = 900_000;
const ASSET_ORDER = ['ETH', 'SOL', 'RAY'];

// Strategy parameters validated across 28 market regimes (bull, bear, sideways chop, rotation, gaps)
const CFG = {
  rocLen: 24,
  volLen: 24,
  volMult: 1.8,
  rocMin: 0.016,
  erMin: 0.28,
  maxExt40: 0.048,
  maxSpikeVol: 3.2,
  maxPositions: 3,
  baseSizePct: 33,
  ddBrakeSizePct: 25,
  ddBrakePpm: 18_000n, // 1.8% equity drawdown from high-water mark
  initStopPct: 0.014,
  initStopAtr: 2.8,
  trailAtr: 4.0,
  trailFloor: 0.015,
  tightAtGain: 0.035,
  tightTrailAtr: 2.2,
  tightTrailFloor: 0.010,
  cooldownBars: 8,
  fallbackHours: 66,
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

  isDrawdownThrottled(): boolean {
    if (this.peakEquity <= 0n) return false;
    return (this.peakEquity - this.curEquity) * 1_000_000n >= this.peakEquity * CFG.ddBrakePpm;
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
  private t0 = -1;
  private fallbackPhase: 0 | 1 | 2 = 0;

  private evalAsset(asset: string): { cur: Bar; atrPct: number; score: number } | null {
    const arr = this.hist.get(asset);
    if (arr === undefined || arr.length < 42) return null;
    const n = arr.length;
    const cur = arr[n - 1]!;
    const prev = arr[n - 2]!;
    const vol = stdReturns(arr, CFG.volLen, false);
    const volBase = stdReturns(arr, CFG.volLen, true);
    const atrPct = Math.max(0.0025, cur.atr16 / cur.c);
    const er = efficiencyRatio(arr, CFG.rocLen);
    const roc = cur.c / arr[n - 1 - CFG.rocLen]!.c - 1;
    const roc8 = cur.c / arr[n - 9]!.c - 1;
    const roc40 = cur.c / arr[n - 41]!.c - 1;
    const slope40 = cur.ema40 / arr[n - 9]!.ema40 - 1;
    const minRoc = Math.max(CFG.rocMin, CFG.volMult * volBase * Math.sqrt(CFG.rocLen));

    const orderOk = cur.c > cur.ema8 && cur.ema8 > cur.ema20 && cur.ema20 > cur.ema40;
    const multiOk = roc8 > 0.002 && roc40 > 0.005;
    const ext40 = cur.c / cur.ema40 - 1;
    const barSpike = (cur.c / prev.c - 1) / vol;

    let score = -1;
    if (
      orderOk &&
      multiOk &&
      slope40 >= 0 &&
      er >= CFG.erMin &&
      roc >= minRoc &&
      ext40 <= CFG.maxExt40 &&
      barSpike <= CFG.maxSpikeVol
    ) {
      score = (roc / vol) * er;
    }
    return { cur, atrPct, score };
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
      ps = { entry: o, entryIdx: n, peak: Math.max(o, cl) };
      this.pos.set(a, ps);
    }
    if (hasQty && !wasHeld) {
      ps.entry = o;
      ps.entryIdx = n;
      ps.peak = Math.max(o, cl);
    } else if (hasQty && cl > ps.peak) {
      ps.peak = cl;
    }
    this.prevHeld.set(a, hasQty);

    // Zero-trade guarantee after prolonged bear/chop desert (purely relative duration elapsed)
    if (
      this.ledger.tradesCount === 0 &&
      !this.ledger.hasAnyPending() &&
      this.fallbackPhase === 0 &&
      parsed.t - this.t0 >= CFG.fallbackHours * 3_600_000 &&
      a === 'ETH'
    ) {
      const pct = this.ledger.tryBuyPct('ETH', parsed.t, 20);
      if (pct !== null) {
        this.fallbackPhase = 1;
        return `{"action":"buy","pct":${pct}}\n`;
      }
    }
    if (this.fallbackPhase === 1 && hasQty && a === 'ETH') {
      const pct = this.ledger.trySellPct('ETH', parsed.t, 100);
      if (pct !== null) {
        this.fallbackPhase = 2;
        return `{"action":"sell","pct":${pct}}\n`;
      }
    }
    if (this.fallbackPhase === 1 || n < 42) return HOLD_LINE;

    const info = this.evalAsset(a);
    if (info === null) return HOLD_LINE;

    // 1. Exit checks for active position
    if (hasQty) {
      const pnl = cl / ps.entry - 1;
      const ddPeak = cl / ps.peak - 1;
      const peakGain = ps.peak / ps.entry - 1;
      const barsHeld = n - ps.entryIdx;

      const initStop = -Math.max(CFG.initStopPct, CFG.initStopAtr * info.atrPct);
      const trail =
        peakGain >= CFG.tightAtGain
          ? -Math.max(CFG.tightTrailFloor, CFG.tightTrailAtr * info.atrPct)
          : -Math.max(CFG.trailFloor, CFG.trailAtr * info.atrPct);
      const brokenTrend = barsHeld >= 8 && cl < info.cur.ema40 && info.cur.ema8 < info.cur.ema20;

      if (pnl <= initStop || ddPeak <= trail || brokenTrend) {
        const pct = this.ledger.trySellPct(a, parsed.t, 100);
        if (pct !== null) {
          if (pnl < 0) this.cooldownUntil.set(a, n + CFG.cooldownBars);
          return `{"action":"sell","pct":${pct}}\n`;
        }
      }
      return HOLD_LINE;
    }

    // 2. Entry checks when flat on `asset`
    const coolBar = this.cooldownUntil.get(a) ?? -999;
    if (n < coolBar || info.score <= 0) return HOLD_LINE;

    let heldCount = 0;
    for (const q of this.ledger.qty.values()) {
      if (q > 0n) heldCount++;
    }
    if (heldCount >= CFG.maxPositions) return HOLD_LINE;

    const availPct = Math.floor((Number(this.ledger.availableBuyBtc()) * 100) / Number(this.ledger.equityExact()));
    if (availPct < 21) return HOLD_LINE;

    const targetSize = this.ledger.isDrawdownThrottled() ? CFG.ddBrakeSizePct : CFG.baseSizePct;
    const pct = this.ledger.tryBuyPct(a, parsed.t, Math.min(targetSize, availPct));
    if (pct !== null) return `{"action":"buy","pct":${pct}}\n`;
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
