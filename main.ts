import {
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

type EntryTag = 'flush' | 'bull' | 'idle';

interface BarPoint {
  o: number;
  h: number;
  l: number;
  c: number;
  effDepthUsd: number;
}

interface SymbolMetrics {
  symbol: string;
  c: number;
  r1: number;
  r2: number;
  r3: number;
  r6: number;
  r12: number;
  vol: number;
  z1: number;
  z2: number;
  dev6: number;
  dev8: number;
  dev12: number;
  effDepthUsd: number;
  recentReturns: number[];
}

interface BasketMetrics {
  r1: number;
  r2: number;
  r3: number;
  r6: number;
  r12: number;
  z1: number;
  dev8: number;
  dev12: number;
}

interface PositionMeta {
  entryDecidedSeq: number;
  entryPrice: number;
  peakPrice: number;
  tag: EntryTag;
}

interface PendingBuy {
  tag: EntryTag;
  decidedSeq: number;
  fallbackPrice: number;
}

interface BuyCandidate {
  symbol: string;
  score: number;
  tag: EntryTag;
  targetWeight: number;
  effDepthUsd: number;
}

const CONFIG = {
  volWindow: 12,
  volPriorObs: 4,
  volPriorSigma: 0.008,
  volFloor: 0.0035,
  twinCorrThreshold: 0.96,
  twinMinObs: 4,

  baseZ1Hurdle: -1.65,
  costZSlopePerBps: 0.012,
  costRefBps: 40.0,
  z2BaseHurdle: -2.05,
  z2SlopeFactor: 0.7,

  basketZ1Threshold: -1.65,
  basketR2Max: -0.011,
  basketDev8Max: -0.009,
  basketSymZ1Max: -1.25,

  r2CostMult: 2.2,
  r2MinFloor: 0.0085,
  dev8CostMult: 1.8,
  dev8MinFloor: 0.007,

  maxOneWayImpactBps: 22.0,
  maxRoundTripCostBps: 82.0,
  maxWeightFrac: 0.242,
  baseConvictionWeight: 0.19,
  convictionWeightSlope: 0.08,
  minOrderUsd: 200.0,

  maxHoldBars: 3,
  bounceR1Min: 0.005,
  bouncePnlMin: 0.007,
  meanRevDev8Exit: 0.003,
  takeProfitPnl: 0.032,
  stopLossPnl: -0.022,
  surgeExtendR1: 0.012,
  surgeExtendDev8Max: -0.005,
  lossCooldownBars: 3,
  lossCooldownTrigger: -0.007,

  bullMinHistoryBars: 13,
  bullR12Enter: 0.035,
  bullR6Enter: 0.005,
  bullDev12Enter: 0.008,
  bullR12Keep: 0.0175,
  bullR6Keep: -0.008,
  bullDev12Keep: -0.004,
  bullMaxRtCostBps: 70.0,
  bullPullbackDev6Max: 0.005,
  bullMaxDev8Enter: 0.022,
  bullPeakTrailDrop: -0.025,
  bullTrailMarketR3Max: -0.008,
  bullBlowoffDev8: 0.042,
  bullBlowoffR1: 0.018,

  idleTriggerBars: 14,
  idleMinHistoryBars: 4,
  idleMinDepthUsd: 2_000_000.0,
  idleR1Max: -0.0025,
  idleDev8Max: -0.002,
  idleWeightFrac: 0.06,
  idleMaxHoldBars: 2,

  buyMaxSlippageBps: 500,
  sellMaxSlippageBps: 800,
} as const;

function scalePrice(raw: string, priceScale: number): number {
  return Number(raw) / 10 ** priceScale;
}

function harmonicDepthUsd(depthRaw: readonly string[]): number {
  if (depthRaw.length === 0) return 0;
  let invSum = 0;
  for (const hop of depthRaw) {
    const usd = Number(hop) / 1_000_000;
    if (!(usd > 0)) return 0;
    invSum += 1 / usd;
  }
  return invSum > 0 ? 1 / invSum : 0;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function smaClose(series: readonly BarPoint[], window: number): number {
  const n = series.length;
  const start = Math.max(0, n - window);
  let sum = 0;
  for (let i = start; i < n; i++) sum += series[i]!.c;
  return sum / Math.max(1, n - start);
}

function logRet(series: readonly BarPoint[], lag: number): number {
  const n = series.length;
  const cur = series[n - 1]!.c;
  const prev = n - 1 >= lag ? series[n - 1 - lag]!.c : series[0]!.o;
  if (!(cur > 0 && prev > 0)) return 0;
  return Math.log(cur / prev);
}

function pearsonCorr(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < CONFIG.twinMinObs) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i]!;
    my += ys[i]!;
  }
  mx /= n;
  my /= n;
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  if (!(vx > 0 && vy > 0)) return 0;
  return cov / Math.sqrt(vx * vy);
}

function quoteUnitsFromUsd(usd: number, quoteScale: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) return 0n;
  return BigInt(Math.floor(usd * 10 ** quoteScale));
}

function usdFromQuoteUnits(units: bigint, quoteScale: number): number {
  return Number(units) / 10 ** quoteScale;
}

class CostDislocationBot {
  private universe: string[] = [];
  private readonly history = new Map<string, BarPoint[]>();
  private readonly posMeta = new Map<string, PositionMeta>();
  private readonly pendingBuyTags = new Map<string, PendingBuy>();
  private readonly cooldownUntil = new Map<string, number>();
  private lastBuySeq = -1;

  onHello(state: BarsState): void {
    this.universe = state.hello.symbols.map((s) => s.symbol).sort();
    for (const sym of this.universe) {
      this.history.set(sym, []);
    }
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.ingestFills(state, batch);
    this.ingestBars(state, batch);

    if (state.warmingUp) {
      return [];
    }

    const metrics = this.computeUniverseMetrics();
    if (metrics.size === 0) {
      return [];
    }

    const basket = this.computeBasketMetrics(metrics);
    const redundant = this.findRedundantTwins(metrics);
    const barCount = this.minBarCount();
    const hasBullHistory = barCount >= CONFIG.bullMinHistoryBars;

    const sustainedBull =
      hasBullHistory &&
      basket.r12 >= CONFIG.bullR12Enter &&
      basket.r6 >= CONFIG.bullR6Enter &&
      basket.dev12 >= CONFIG.bullDev12Enter;

    const keepBull =
      hasBullHistory &&
      basket.r12 >= CONFIG.bullR12Keep &&
      basket.r6 >= CONFIG.bullR6Keep &&
      basket.dev12 >= CONFIG.bullDev12Keep;

    const orders: OrderInput[] = [];
    const selling = new Set<string>();
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // 1. Evaluate exits on all currently open positions
    for (const sym of this.universe) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty <= 0n) {
        this.posMeta.delete(sym);
        continue;
      }
      const m = metrics.get(sym);
      if (!m) continue;

      let meta = this.posMeta.get(sym);
      if (!meta) {
        meta = {
          entryDecidedSeq: Math.max(0, batch.seq - 1),
          entryPrice: m.c,
          peakPrice: m.c,
          tag: 'flush',
        };
        this.posMeta.set(sym, meta);
      }

      if (m.c > meta.peakPrice) {
        meta.peakPrice = m.c;
      }

      const age = batch.seq - meta.entryDecidedSeq;
      const pnl = meta.entryPrice > 0 ? m.c / meta.entryPrice - 1 : 0;
      const drawFromPeak = meta.peakPrice > 0 ? m.c / meta.peakPrice - 1 : 0;

      let shouldExit = false;
      if (pnl <= CONFIG.stopLossPnl) {
        shouldExit = true;
      } else if (meta.tag === 'bull') {
        if (!keepBull) {
          shouldExit = true;
        } else if (drawFromPeak <= CONFIG.bullPeakTrailDrop && basket.r3 <= CONFIG.bullTrailMarketR3Max) {
          shouldExit = true;
        } else if (m.dev8 >= CONFIG.bullBlowoffDev8 && m.r1 >= CONFIG.bullBlowoffR1) {
          shouldExit = true;
        }
      } else if (meta.tag === 'idle') {
        if ((age >= 1 && m.r1 >= 0.003) || (age >= 1 && m.dev8 >= 0.001) || age >= CONFIG.idleMaxHoldBars) {
          shouldExit = true;
        }
      } else {
        if (pnl >= CONFIG.takeProfitPnl) {
          shouldExit = true;
        } else if (age >= 1 && m.r1 >= CONFIG.bounceR1Min && pnl >= CONFIG.bouncePnlMin) {
          shouldExit = true;
        } else if (age >= 1 && m.dev8 >= CONFIG.meanRevDev8Exit) {
          shouldExit = true;
        } else if (age >= CONFIG.maxHoldBars) {
          const extendSurge =
            age === CONFIG.maxHoldBars &&
            m.r1 >= CONFIG.surgeExtendR1 &&
            m.dev8 < CONFIG.surgeExtendDev8Max;
          if (!extendSurge) {
            shouldExit = true;
          }
        }
      }

      if (shouldExit) {
        const estVal = state.value(sym, pos.qty);
        if (estVal >= minNotional) {
          orders.push({
            side: 'sell',
            symbol: sym,
            qty: pos.qty,
            max_slippage_bps: CONFIG.sellMaxSlippageBps,
          });
          selling.add(sym);
          if (pnl < CONFIG.lossCooldownTrigger && meta.tag !== 'idle') {
            this.cooldownUntil.set(sym, batch.seq + CONFIG.lossCooldownBars);
          }
          this.posMeta.delete(sym);
        }
      }
    }

    // 2. Evaluate primary cost-adjusted dislocation & sustained-bull pullback entries
    const equityUsd = usdFromQuoteUnits(state.equity, state.hello.capital.quote_scale);
    const baseFeeSlipRtBps = 2 * (state.hello.fees.fee_bps + state.hello.fees.slippage_bps);
    const basketShock =
      barCount >= 2 &&
      basket.z1 <= CONFIG.basketZ1Threshold &&
      basket.r2 <= CONFIG.basketR2Max &&
      basket.dev8 <= CONFIG.basketDev8Max;

    const candidates: BuyCandidate[] = [];

    for (const sym of this.universe) {
      const held = (state.positions.get(sym)?.qty ?? 0n) > 0n;
      if (held || selling.has(sym) || redundant.has(sym)) continue;
      if (batch.seq < (this.cooldownUntil.get(sym) ?? -1)) continue;

      const m = metrics.get(sym);
      if (!m || !(m.effDepthUsd > 0)) continue;

      const maxByDepthUsd = m.effDepthUsd * (CONFIG.maxOneWayImpactBps / 10_000);
      const estAmtUsd = Math.min(equityUsd * CONFIG.maxWeightFrac, maxByDepthUsd);
      if (estAmtUsd < CONFIG.minOrderUsd) continue;

      const estImpactBps = (estAmtUsd / m.effDepthUsd) * 10_000;
      const rtCostBps = baseFeeSlipRtBps + 2 * estImpactBps;
      if (rtCostBps > CONFIG.maxRoundTripCostBps) continue;

      const rtFrac = rtCostBps / 10_000;
      const r2Floor = -Math.max(CONFIG.r2MinFloor, rtFrac * CONFIG.r2CostMult);
      const dev8Floor = -Math.max(CONFIG.dev8MinFloor, rtFrac * CONFIG.dev8CostMult);

      const costExcess = Math.max(0, rtCostBps - CONFIG.costRefBps);
      const z1Hurdle = CONFIG.baseZ1Hurdle - costExcess * CONFIG.costZSlopePerBps;
      const z2Hurdle = CONFIG.z2BaseHurdle - costExcess * (CONFIG.costZSlopePerBps * CONFIG.z2SlopeFactor);

      const sig1h = barCount >= 2 && m.z1 <= z1Hurdle && m.r2 <= r2Floor && m.dev8 <= dev8Floor;
      const sig2h =
        barCount >= 3 && m.z2 <= z2Hurdle && m.r1 <= -0.004 && m.dev8 <= dev8Floor * 1.15;
      const sigBasket =
        basketShock &&
        m.z1 <= CONFIG.basketSymZ1Max &&
        m.r2 <= r2Floor * 0.85 &&
        m.dev8 <= dev8Floor * 0.85;
      const sigBull =
        sustainedBull &&
        rtCostBps <= CONFIG.bullMaxRtCostBps &&
        (m.dev6 <= CONFIG.bullPullbackDev6Max || m.r1 <= 0) &&
        m.dev8 <= CONFIG.bullMaxDev8Enter;

      if (sig1h || sig2h || sigBasket) {
        const ex1 = sig1h ? z1Hurdle - m.z1 : -1;
        const ex2 = sig2h ? z2Hurdle - m.z2 : -1;
        const exB = sigBasket ? CONFIG.basketZ1Threshold - basket.z1 : -1;
        const conviction = Math.max(ex1, ex2, exB);
        const wTarget = Math.min(
          CONFIG.maxWeightFrac,
          CONFIG.baseConvictionWeight + Math.max(0, conviction) * CONFIG.convictionWeightSlope,
        );
        candidates.push({
          symbol: sym,
          score: conviction + 2.0 - rtCostBps / 100,
          tag: 'flush',
          targetWeight: wTarget,
          effDepthUsd: m.effDepthUsd,
        });
      } else if (sigBull) {
        candidates.push({
          symbol: sym,
          score: 1.0 - m.dev6 * 30 - rtCostBps / 100,
          tag: 'bull',
          targetWeight: CONFIG.maxWeightFrac,
          effDepthUsd: m.effDepthUsd,
        });
      }
    }

    // 3. Quiet-market adaptive pullback controller (relative idle-bar count, start-offset invariant)
    let openNonSelling = 0;
    for (const sym of this.universe) {
      if ((state.positions.get(sym)?.qty ?? 0n) > 0n && !selling.has(sym)) {
        openNonSelling++;
      }
    }

    if (
      candidates.length === 0 &&
      openNonSelling === 0 &&
      barCount >= CONFIG.idleMinHistoryBars &&
      batch.seq - this.lastBuySeq >= CONFIG.idleTriggerBars
    ) {
      let bestIdle: { score: number; sym: string; depth: number } | null = null;
      for (const sym of this.universe) {
        if (redundant.has(sym) || selling.has(sym)) continue;
        if (batch.seq < (this.cooldownUntil.get(sym) ?? -1)) continue;
        const m = metrics.get(sym);
        if (!m) continue;
        if (
          m.effDepthUsd >= CONFIG.idleMinDepthUsd &&
          m.r1 <= CONFIG.idleR1Max &&
          m.dev8 <= CONFIG.idleDev8Max
        ) {
          const score = -m.z1 + m.effDepthUsd / 1e7;
          if (
            bestIdle === null ||
            score > bestIdle.score ||
            (score === bestIdle.score && sym < bestIdle.sym)
          ) {
            bestIdle = { score, sym, depth: m.effDepthUsd };
          }
        }
      }
      if (bestIdle !== null) {
        candidates.push({
          symbol: bestIdle.sym,
          score: 0.1,
          tag: 'idle',
          targetWeight: CONFIG.idleWeightFrac,
          effDepthUsd: bestIdle.depth,
        });
      }
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
    });

    // 4. Size and emit buy orders cleanly within cash, weight, depth, and order caps
    let availCash = state.cash;
    const maxPositions = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minBuyQuote = quoteUnitsFromUsd(CONFIG.minOrderUsd, state.hello.capital.quote_scale);
    let projectedOpen = openNonSelling;

    for (const cand of candidates) {
      if (orders.length >= maxOrders || projectedOpen >= maxPositions) break;

      const maxDepthUsd = cand.effDepthUsd * (CONFIG.maxOneWayImpactBps / 10_000);
      const desiredUsd = Math.min(equityUsd * cand.targetWeight, maxDepthUsd);
      let notional = quoteUnitsFromUsd(desiredUsd, state.hello.capital.quote_scale);

      const safeRoom = (state.weightRoom(cand.symbol) * 97n) / 100n;
      const safeCash = (availCash * 995n) / 1000n;
      if (notional > safeRoom) notional = safeRoom;
      if (notional > safeCash) notional = safeCash;

      // Double-check live SDK impact estimate stays bounded
      const sdkImpact = state.impactBps(cand.symbol, notional);
      if (sdkImpact !== null && sdkImpact > BigInt(Math.ceil(CONFIG.maxOneWayImpactBps + 2))) {
        notional = (notional * BigInt(Math.floor(CONFIG.maxOneWayImpactBps))) / sdkImpact;
      }

      if (notional < minBuyQuote || notional < minNotional) continue;

      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: notional,
        max_slippage_bps: CONFIG.buyMaxSlippageBps,
      });

      availCash -= notional;
      projectedOpen++;
      this.lastBuySeq = batch.seq;
      const fallbackPrice = metrics.get(cand.symbol)?.c ?? 0;
      this.pendingBuyTags.set(cand.symbol, {
        tag: cand.tag,
        decidedSeq: batch.seq,
        fallbackPrice,
      });
    }

    return orders;
  }

  private ingestFills(state: BarsState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const pending = this.pendingBuyTags.get(fill.symbol);
        this.pendingBuyTags.delete(fill.symbol);
        if (fill.status === 'filled') {
          const symInfo = state.symbols.get(fill.symbol);
          const execPrice = symInfo
            ? scalePrice(fill.price, symInfo.price_scale)
            : (pending?.fallbackPrice ?? 0);
          const decidedSeq = pending ? pending.decidedSeq : Math.max(0, batch.seq - 1);
          const prev = this.posMeta.get(fill.symbol);
          if (!prev) {
            this.posMeta.set(fill.symbol, {
              entryDecidedSeq: decidedSeq,
              entryPrice: execPrice,
              peakPrice: execPrice,
              tag: pending?.tag ?? 'flush',
            });
          } else {
            prev.entryPrice = execPrice;
            prev.peakPrice = Math.max(prev.peakPrice, execPrice);
          }
        }
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        if ((state.positions.get(fill.symbol)?.qty ?? 0n) <= 0n) {
          this.posMeta.delete(fill.symbol);
        }
      }
    }
  }

  private ingestBars(state: BarsState, batch: Batch): void {
    for (const bar of batch.bars) {
      const symInfo = state.symbols.get(bar.symbol);
      if (!symInfo) continue;
      const arr = this.history.get(bar.symbol);
      if (!arr) continue;
      arr.push(this.parseBar(bar, symInfo.price_scale));
      if (arr.length > 48) {
        arr.shift();
      }
    }
  }

  private parseBar(bar: Bar, priceScale: number): BarPoint {
    return {
      o: scalePrice(bar.o, priceScale),
      h: scalePrice(bar.h, priceScale),
      l: scalePrice(bar.l, priceScale),
      c: scalePrice(bar.c, priceScale),
      effDepthUsd: harmonicDepthUsd(bar.c_depth),
    };
  }

  private minBarCount(): number {
    let minLen = Number.POSITIVE_INFINITY;
    for (const sym of this.universe) {
      const len = this.history.get(sym)?.length ?? 0;
      if (len < minLen) minLen = len;
    }
    return Number.isFinite(minLen) ? minLen : 0;
  }

  private computeUniverseMetrics(): Map<string, SymbolMetrics> {
    const out = new Map<string, SymbolMetrics>();
    for (const sym of this.universe) {
      const arr = this.history.get(sym);
      if (!arr || arr.length === 0) continue;
      const n = arr.length;
      const cur = arr[n - 1]!;
      const r1 = logRet(arr, 1);
      const r2 = logRet(arr, 2);
      const r3 = logRet(arr, 3);
      const r6 = logRet(arr, 6);
      const r12 = logRet(arr, 12);

      const retCount = Math.min(n - 1, CONFIG.volWindow);
      const recentReturns: number[] = [];
      let sqSum = 0;
      if (retCount >= 1) {
        for (let i = n - retCount; i < n; i++) {
          const prevC = arr[i - 1]!.c;
          const curC = arr[i]!.c;
          const r = prevC > 0 && curC > 0 ? Math.log(curC / prevC) : 0;
          recentReturns.push(r);
          sqSum += r * r;
        }
      } else {
        recentReturns.push(r1);
      }

      const rawVol =
        retCount >= 2
          ? Math.sqrt(
              (sqSum + CONFIG.volPriorObs * CONFIG.volPriorSigma * CONFIG.volPriorSigma) /
                (retCount + CONFIG.volPriorObs),
            )
          : CONFIG.volPriorSigma;
      const vol = Math.max(rawVol, CONFIG.volFloor);

      const dev6 = Math.log(cur.c / Math.max(smaClose(arr, 6), 1e-18));
      const dev8 = Math.log(cur.c / Math.max(smaClose(arr, 8), 1e-18));
      const dev12 = Math.log(cur.c / Math.max(smaClose(arr, 12), 1e-18));

      out.set(sym, {
        symbol: sym,
        c: cur.c,
        r1,
        r2,
        r3,
        r6,
        r12,
        vol,
        z1: r1 / vol,
        z2: r2 / (vol * Math.SQRT2),
        dev6,
        dev8,
        dev12,
        effDepthUsd: cur.effDepthUsd,
        recentReturns,
      });
    }
    return out;
  }

  private computeBasketMetrics(metrics: Map<string, SymbolMetrics>): BasketMetrics {
    const list = [...metrics.values()];
    return {
      r1: meanOf(list.map((m) => m.r1)),
      r2: meanOf(list.map((m) => m.r2)),
      r3: meanOf(list.map((m) => m.r3)),
      r6: meanOf(list.map((m) => m.r6)),
      r12: meanOf(list.map((m) => m.r12)),
      z1: meanOf(list.map((m) => m.z1)),
      dev8: meanOf(list.map((m) => m.dev8)),
      dev12: meanOf(list.map((m) => m.dev12)),
    };
  }

  private findRedundantTwins(metrics: Map<string, SymbolMetrics>): Set<string> {
    const redundant = new Set<string>();
    const syms = [...metrics.keys()].sort();
    for (let i = 0; i < syms.length; i++) {
      for (let j = i + 1; j < syms.length; j++) {
        const a = metrics.get(syms[i]!)!;
        const b = metrics.get(syms[j]!)!;
        const corr = pearsonCorr(a.recentReturns, b.recentReturns);
        if (corr > CONFIG.twinCorrThreshold) {
          if (a.effDepthUsd < b.effDepthUsd) {
            redundant.add(a.symbol);
          } else {
            redundant.add(b.symbol);
          }
        }
      }
    }
    return redundant;
  }
}

const bot = new CostDislocationBot();

await runBars({
  onHello(state) {
    bot.onHello(state);
  },
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
