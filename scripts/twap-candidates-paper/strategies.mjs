import { EPS, fee, round, sweep } from '../../src/restart/math.js';
import { temperatureProbability } from '../../src/restart/calibration.js';
import { recordCausalBinanceBasis } from '../../src/eligible-live/entry-twap-fair-value.js';

export const PROTOCOL_VERSION = 'twap-fair-value-candidates-v3';
export const SLOTS = Object.freeze([90, 60, 50, 40, 30, 20]);
export const SHARES = 5;
export const GAS_USD = 0.05;
export const INITIAL_CASH = 20;
export const DRAWDOWN_ALERT_USD = 10;
export const CONTINUOUS_EVALUATION = true;
export const LEAD_VETO_BPS = 2.0;
export const TEMPERATURE = 1.6;

export const ARM_DEFS = Object.freeze([
    Object.freeze({
        name: 'control_old_live_082_lead',
        description: 'Legacy live baseline: blind fav [90,60,30] ask>=0.72 c5<=0.82 + Binance 5s veto (-2bps), 800ms latency',
        slots: [90, 60, 30],
        latencyMs: 800,
        shares: SHARES,
    }),
    Object.freeze({
        name: 'patched_fav_90_cap078',
        description: 'Patched slot-90 fav: slot [90] ONLY, ask[0.72..0.76], Chainlink spot+TWAP agree + Binance veto, 400ms latency',
        slots: [90],
        latencyMs: 400,
        shares: SHARES,
    }),
    Object.freeze({
        name: 'twap_lockin_only',
        description: 'Pure Closing-TWAP Lock-In [50,40,30,20]: lockedLead>0, pCons(T1.6)-c5>=7%, c5<=0.82, 400ms latency',
        slots: [50, 40, 30, 20],
        latencyMs: 400,
        shares: SHARES,
    }),
    Object.freeze({
        name: 'twap_fairval_live_v1',
        description: 'Active Live Strategy v1: Closing-TWAP Lock7%/Deep10% [50..20] + BnFastLead>=$15 [90,60], c5<=0.82, 400ms latency',
        slots: [90, 60, 50, 40, 30, 20],
        latencyMs: 400,
        shares: SHARES,
    }),
    Object.freeze({
        name: 'twap_fairval_live_slow1200',
        description: 'Active Live Strategy v1 stressed at 1200ms execution latency (measures live RPC/HTTP adverse selection)',
        slots: [90, 60, 50, 40, 30, 20],
        latencyMs: 1200,
        shares: SHARES,
    }),
    Object.freeze({
        name: 'twap_fairval_strict9',
        description: 'High-selectivity TWAP Fair-Value: Closing Lock>=9%/Deep>=12% [50..20] + BnFastLead>=$18/8% [90,60], 400ms latency',
        slots: [90, 60, 50, 40, 30, 20],
        latencyMs: 400,
        shares: SHARES,
    }),
]);

export const ARM_NAMES = Object.freeze(ARM_DEFS.map(a => a.name));

export function computeSigma(spotPoints, now, lookbackMs = 180000, maxGapMs = 5000) {
    if (!Array.isArray(spotPoints) || spotPoints.length < 15) return null;
    const causal = spotPoints.filter(p => p && Number.isFinite(p.value) && p.value > 0 && Number.isFinite(p.at) && p.at <= now);
    const latest = causal.at(-1);
    if (!latest || now - latest.at > maxGapMs) return null;
    const history = causal.filter(p => p.at >= latest.at - lookbackMs && p.at <= latest.at);
    if (history.length < 20 || history.at(-1).at - history[0].at < 120000) return null;
    let variance = 0, elapsed = 0;
    for (let i = 1; i < history.length; i++) {
        const dt = (history[i].at - history[i - 1].at) / 1000;
        if (dt <= 0) continue;
        if (dt * 1000 > maxGapMs) return null;
        variance += (history[i].value - history[i - 1].value) ** 2;
        elapsed += dt;
    }
    return elapsed >= 60 ? round(Math.max(0.5, Math.sqrt(variance / elapsed))) : null;
}

export function computeClosingWindowTwap(spotPoints, marketEnd, now, maxGapMs = 5000) {
    const causal = (Array.isArray(spotPoints) ? spotPoints : [])
        .filter(p => p && Number.isFinite(p.value) && p.value > 0 && Number.isFinite(p.at) && p.at <= now);
    const latest = causal.at(-1);
    if (!latest || now - latest.at > maxGapMs) return null;
    const windowStart = marketEnd - 60000;
    let knownSeconds = 0, knownIntegralUsdSeconds = 0;
    if (latest.at > windowStart) {
        const first = causal.findLast(p => p.at <= windowStart);
        if (!first || windowStart - first.at > maxGapMs) return null;
        let val = first.value, cur = windowStart, total = 0;
        for (const p of causal) {
            if (p.at <= windowStart) continue;
            if (p.at > latest.at) break;
            if (p.at - cur > maxGapMs) return null;
            total += val * (p.at - cur);
            val = p.value;
            cur = p.at;
        }
        knownIntegralUsdSeconds = (total + val * (latest.at - cur)) / 1000;
        knownSeconds = (latest.at - windowStart) / 1000;
    }
    const remainingSeconds = Math.max(0.5, (marketEnd - latest.at) / 1000);
    const futureSeconds = knownSeconds > 0 ? Math.max(0.1, 60 - knownSeconds) : 60;
    const leadSeconds = knownSeconds > 0 ? 0 : Math.max(0, remainingSeconds - 60);
    return {
        spotUsd: latest.value,
        spotAt: latest.at,
        knownSeconds: round(knownSeconds),
        knownIntegralUsdSeconds: round(knownIntegralUsdSeconds),
        futureSeconds: round(futureSeconds),
        leadSeconds: round(leadSeconds),
        projectedChainlinkTwap: round((knownIntegralUsdSeconds + latest.value * futureSeconds) / 60),
    };
}

export function extractSideBook(book, feeSchedule, shares = SHARES, gasUsd = GAS_USD) {
    if (!book || !Array.isArray(book.bids) || !Array.isArray(book.asks)) return null;
    const bestBid = book.bids[0]?.price ?? null;
    const bestAsk = book.asks[0]?.price ?? null;
    const spread = bestBid !== null && bestAsk !== null ? round(bestAsk - bestBid) : null;
    const bidSize3 = book.bids.slice(0, 3).reduce((s, l) => s + l.size, 0);
    const askSize3 = book.asks.slice(0, 3).reduce((s, l) => s + l.size, 0);
    const imb3 = bidSize3 + askSize3 > 0 ? round((bidSize3 - askSize3) / (bidSize3 + askSize3)) : 0;
    const limitPrice = bestAsk !== null ? round(Math.min(0.90, bestAsk + 0.01)) : null;
    let c5 = null, limitCostUsd = null, depthShares = 0;
    if (limitPrice !== null && limitPrice > 0 && limitPrice < 1 && feeSchedule) {
        const feeUsd = fee(shares, limitPrice, feeSchedule, false);
        limitCostUsd = round(shares * limitPrice + feeUsd + gasUsd);
        c5 = round(limitCostUsd / shares);
        const sw = sweep(book.asks, shares, limitPrice, 'BUY', feeSchedule);
        depthShares = sw.shares;
    }
    return {
        tokenId: book.tokenId,
        bestBid,
        bestAsk,
        spread,
        imb3,
        limitPrice,
        limitCostUsd,
        c5,
        depthShares,
    };
}

export function buildMarketContext({ market, books, btc, binance, seconds, now }) {
    if (!market || !Array.isArray(books) || books.length !== 2) return null;
    const spotPoints = btc?.spot ?? [];
    const sigma = computeSigma(spotPoints, now);
    const binanceStatus = binance ? binance.status(now) : { ready: false, ret3sBps: null, ret5sBps: null, mid: null };
    const openingObj = market.reference?.value > 0 ? market.reference : btc?.openings?.get?.(market.open) ?? null;
    const openingUsd = openingObj?.value > 0 ? round(openingObj.value) : null;
    const twapUsd = btc?.twap && now - btc.twap.at <= 5000 ? round(btc.twap.value) : null;
    const closing = sigma !== null ? computeClosingWindowTwap(spotPoints, market.end, now) : null;

    let twapModel = null;
    if (openingUsd !== null && sigma !== null && closing !== null) {
        const basisInfo = recordCausalBinanceBasis(binance, {
            slug: market.slug,
            slot: seconds,
            binanceMid: binanceStatus?.ready ? binanceStatus.mid : null,
            chainlinkSpot: closing.spotUsd,
        });
        const stdUsd = round(Math.max(0.25, sigma * Math.sqrt(closing.leadSeconds + (closing.futureSeconds ** 3) / (3 * 3600))));
        const bnAdjSpot = closing.spotUsd + basisInfo.binanceLeadUsd;
        const projectedBinanceTwap = round((closing.knownIntegralUsdSeconds + bnAdjSpot * closing.futureSeconds) / 60);
        twapModel = {
            openingUsd,
            spotUsd: round(closing.spotUsd),
            twapUsd,
            sigma,
            stdUsd,
            knownSeconds: closing.knownSeconds,
            projectedChainlinkTwap: closing.projectedChainlinkTwap,
            projectedBinanceTwap,
            twapAdvantageUsd: round(closing.projectedChainlinkTwap - closing.spotUsd),
            binanceLeadUsd: basisInfo.binanceLeadUsd,
            priorBasisSamples: basisInfo.priorSamples,
        };
    }

    const sides = books.map((book, index) => {
        const base = {
            index,
            side: index === 0 ? 'UP' : 'DOWN',
            ...extractSideBook(book, market.fee, SHARES, GAS_USD),
        };
        if (!twapModel || base.c5 === null) return { ...base, model: null };
        const dir = index === 0 ? 1 : -1;
        const projMarginUsd = round(dir * (twapModel.projectedChainlinkTwap - twapModel.openingUsd));
        const bnProjMarginUsd = round(dir * (twapModel.projectedBinanceTwap - twapModel.openingUsd));
        const pChainlink = round(temperatureProbability(projMarginUsd / twapModel.stdUsd, TEMPERATURE));
        const pBinance = round(temperatureProbability(bnProjMarginUsd / twapModel.stdUsd, TEMPERATURE));
        const pConservative = round(0.5 * (pChainlink + pBinance));
        return {
            ...base,
            model: {
                spotAgrees: dir * (twapModel.spotUsd - twapModel.openingUsd) > 0,
                twapAgrees: twapModel.twapUsd !== null ? dir * (twapModel.twapUsd - twapModel.openingUsd) > 0 : false,
                projAgrees: projMarginUsd > 0,
                lockedLeadUsd: round(dir * twapModel.twapAdvantageUsd),
                dirBinanceLeadUsd: round(dir * twapModel.binanceLeadUsd),
                pChainlink,
                pBinance,
                pConservative,
                edgeConservative: round(pConservative - base.c5),
                edgeBinance: round(pBinance - base.c5),
            },
        };
    });

    return {
        slug: market.slug,
        conditionId: market.conditionId,
        open: market.open,
        end: market.end,
        seconds,
        at: now,
        fee: market.fee,
        sigma,
        binance: binanceStatus,
        twapModel,
        sides,
    };
}

function leadVetoReason(ctx, sideIndex) {
    if (!ctx.binance?.ready || !Number.isFinite(ctx.binance.ret5sBps)) return 'binance_feed_not_ready';
    const dir = sideIndex === 0 ? 1 : -1;
    if (dir * ctx.binance.ret5sBps <= -LEAD_VETO_BPS) return 'binance_lead_veto';
    return null;
}

function takerOrder(armDef, s, triggerMode = 'rule') {
    if (s.spread === null || s.spread > 0.02 + EPS) return { action: 'SKIP', reason: 'spread_too_wide' };
    if (s.depthShares < armDef.shares - EPS) return { action: 'SKIP', reason: 'insufficient_ask_depth' };
    return {
        action: s.index === 0 ? 'BUY_UP' : 'BUY_DOWN',
        execution: 'taker',
        triggerMode,
        index: s.index,
        side: s.side,
        tokenId: s.tokenId,
        shares: armDef.shares,
        limitPrice: s.limitPrice,
        signalBestAsk: s.bestAsk,
        signalBestBid: s.bestBid,
        expectedCostPerShare: s.c5,
        latencyMs: armDef.latencyMs,
        reason: null,
    };
}

function evaluateFairValueRule(armDef, ctx, { minLockEdge = 0.07, minDeepEdge = 0.10, minFastLeadUsd = 15, minFastLeadEdge = 0.06 } = {}) {
    if (!ctx.twapModel) return { action: 'SKIP', reason: 'twap_model_warming' };
    const inClosing = ctx.twapModel.knownSeconds >= 5;
    const passing = [];
    let lastReason = inClosing ? 'twap_edge_insufficient' : 'pre_window_no_fast_lead';

    for (const s of ctx.sides) {
        if (s.bestAsk === null || s.c5 === null || !s.model) continue;
        if (!s.model.projAgrees) continue;
        if (s.bestAsk < 0.45 - EPS) { lastReason = 'ask_below_045'; continue; }
        if (s.c5 > 0.82 + EPS) { lastReason = 'entry_cost_above_cap'; continue; }
        const veto = leadVetoReason(ctx, s.index);
        if (veto) { lastReason = veto; continue; }

        let mode = null;
        if (inClosing) {
            if (s.model.lockedLeadUsd > 0 && s.model.edgeConservative >= minLockEdge - EPS) mode = 'twap_lock_in';
            else if (s.model.spotAgrees && s.model.edgeConservative >= minDeepEdge - EPS) mode = 'closing_deep_value';
        } else if (minFastLeadUsd !== null && ctx.twapModel.priorBasisSamples >= 5
            && s.model.dirBinanceLeadUsd >= minFastLeadUsd - EPS
            && s.model.spotAgrees && s.model.edgeBinance >= minFastLeadEdge - EPS) {
            mode = 'binance_fast_lead';
        }
        if (mode) passing.push({ s, mode });
    }
    if (passing.length !== 1) return { action: 'SKIP', reason: passing.length > 1 ? 'ambiguous_sides' : lastReason };
    return takerOrder(armDef, passing[0].s, passing[0].mode);
}

export function evaluateArm(armDef, ctx) {
    if (!armDef.slots.includes(ctx.seconds)) return { action: 'SKIP', reason: 'slot_not_enabled' };

    if (armDef.name === 'control_old_live_082_lead') {
        const matches = ctx.sides.filter(x => x.bestAsk !== null && x.bestAsk >= 0.72 - EPS && x.c5 !== null && x.c5 <= 0.82 + EPS);
        if (matches.length !== 1) return { action: 'SKIP', reason: 'no_eligible_favorite_in_cap' };
        const veto = leadVetoReason(ctx, matches[0].index);
        if (veto) return { action: 'SKIP', reason: veto };
        return takerOrder(armDef, matches[0], 'blind_fav_082');
    }

    if (armDef.name === 'patched_fav_90_cap078') {
        if (!ctx.twapModel) return { action: 'SKIP', reason: 'twap_model_warming' };
        const matches = ctx.sides.filter(x => x.bestAsk !== null && x.bestAsk >= 0.72 - EPS && x.bestAsk <= 0.76 + EPS && x.c5 !== null && x.c5 <= 0.80 + EPS);
        if (matches.length !== 1) return { action: 'SKIP', reason: 'no_fav_in_072_076' };
        const s = matches[0];
        if (!s.model?.spotAgrees || !s.model?.twapAgrees) return { action: 'SKIP', reason: 'btc_direction_disagrees' };
        const veto = leadVetoReason(ctx, s.index);
        if (veto) return { action: 'SKIP', reason: veto };
        return takerOrder(armDef, s, 'patched_fav_90');
    }

    if (armDef.name === 'twap_lockin_only') {
        return evaluateFairValueRule(armDef, ctx, { minLockEdge: 0.07, minDeepEdge: 9.99, minFastLeadUsd: null });
    }

    if (armDef.name === 'twap_fairval_live_v1' || armDef.name === 'twap_fairval_live_slow1200') {
        return evaluateFairValueRule(armDef, ctx, { minLockEdge: 0.07, minDeepEdge: 0.10, minFastLeadUsd: 15, minFastLeadEdge: 0.06 });
    }

    if (armDef.name === 'twap_fairval_strict9') {
        return evaluateFairValueRule(armDef, ctx, { minLockEdge: 0.09, minDeepEdge: 0.12, minFastLeadUsd: 18, minFastLeadEdge: 0.08 });
    }

    throw new Error(`unknown_arm_${armDef.name}`);
}
