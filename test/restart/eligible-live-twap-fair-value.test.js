import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { loadEligibleConfig } from '../../src/eligible-live/config.js';
import { EligibleLiveProvider } from '../../src/eligible-live/provider.js';
import { prepareEligibleBinanceLead } from '../../src/eligible-live/entry-cost-cap.js';
import {
    ELIGIBLE_TWAP_FAIR_VALUE_VERSION,
    assertEligibleTwapFairValue,
    assertEligibleTwapFairValueLive,
    evaluateEligibleTwapFairValue,
    prepareEligibleTwapFairValue,
} from '../../src/eligible-live/entry-twap-fair-value.js';
import { loadProfitTakingConfig } from '../../src/laya-live/profit-taking.js';
import { candidateChecks, metadataIdentity } from '../../src/ai-shadow/engine.js';
import { fee, round } from '../../src/restart/math.js';

const hash = v => crypto.createHash('sha256').update(v).digest('hex');

function makeMarket(open = 1_796_000_000_000, refValue = 60000) {
    return {
        slug: `btc-updown-5m-${open / 1000}`,
        conditionId: '0x' + '1'.repeat(64),
        open,
        end: open + 300000,
        tokens: ['tok-up', 'tok-dn'],
        ticks: [0.01, 0.01],
        tick: 0.01,
        minimum: 5,
        accepting: true,
        negRisk: false,
        fee: { rate: 0.25, exponent: 2, takerOnly: true },
        reference: {
            source: 'chainlink_twap_60s',
            open,
            end: open + 300000,
            observedAt: open,
            receivedAt: open + 500,
            value: refValue,
        },
    };
}

function makeBtcFeed({ market, now, openVal = 60000, earlyWindowVal = 60050, latestVal = 60015, stepNoise = 1.5 }) {
    const spot = [];
    const windowStart = market.end - 60000;
    for (let t = now - 185000; t <= now; t += 1000) {
        const noise = ((t / 1000) % 2 === 0 ? 1 : -1) * (stepNoise / 2);
        let base = openVal + 10;
        if (t >= windowStart && t < now - 5000) base = earlyWindowVal;
        else if (t >= now - 5000) base = latestVal;
        spot.push({ at: t, receivedAt: Math.min(now, t + 20), value: round(base + noise) });
    }
    // Compute exact rolling 60s mean so feedDifferenceUsd === 0
    const rStart = now - 60000;
    let prev = spot.findLast(p => p.at <= rStart), curAt = rStart, tot = 0;
    for (const p of spot) {
        if (p.at <= rStart) continue;
        if (p.at > now) break;
        tot += prev.value * (p.at - curAt);
        prev = p;
        curAt = p.at;
    }
    const twapVal = round((tot + prev.value * (now - curAt)) / 60000);
    const openings = new Map([[market.open, { at: market.open, receivedAt: market.open + 500, value: openVal }]]);
    return { spot, twap: { at: now, receivedAt: now, value: twapVal }, openings, rule: { maxGapMs: 5000, maxFeedDifferenceUsd: 3 } };
}

function makeFakeBinance({ now, mid = 60045, ret5sBps = 0.8, ready = true }) {
    return {
        status(t = now) {
            return {
                connected: ready,
                ready,
                at: t - 50,
                mid,
                ageMs: 50,
                ret3sBps: ret5sBps,
                ret5sBps: ready ? ret5sBps : null,
                samples: 100,
                messages: 1000,
            };
        },
    };
}

function makeSnapshot({ config, market, books, btc, binance, seconds, now }) {
    const checks = candidateChecks(market, books, config.ai, 25, now);
    const allowed = checks.flatMap(c => c.order ? [c.order] : []);
    const state = {
        market: market.slug,
        seconds,
        shares: 5,
        entry_cap: 5,
        fee_rate: market.fee.rate,
        fee_exponent: market.fee.exponent,
        allowed: allowed.map(o => o.index === 0 ? 'BUY_UP' : 'BUY_DOWN'),
        limit_cost_up_down: [0, 1].map(idx => {
            const o = allowed.find(x => x.index === idx);
            return o ? [round(o.price * 100), o.cost] : null;
        }),
    };
    const input = JSON.stringify(state);
    const snapshotId = hash(JSON.stringify({ slug: market.slug, seconds, now, input })).slice(0, 24);
    const snapshot = {
        snapshotId,
        market: market.slug,
        slot: seconds,
        at: now,
        observedAt: now - 100,
        provider: 'eligible',
        model: 'deterministic-eligible-v1',
        inferenceAttempted: false,
        entryFilter: config.policy.entryFilter,
        input,
        inputHash: hash(input),
        allowed,
        validation: { at: now - 50, generation: 1, identity: metadataIdentity(market) },
    };
    prepareEligibleBinanceLead(snapshot, binance, config, now);
    prepareEligibleTwapFairValue(snapshot, market, btc, binance, config, now);
    return snapshot;
}

test('loadEligibleConfig configures closing-twap-fair-value-v1, fast execution latency 0, and profit threshold $20', () => {
    const cfg = loadEligibleConfig({
        ELIGIBLE_CONTINUOUS_TRADING: 'true',
        ELIGIBLE_ENTRY_TWAP_FAIR_VALUE: 'true',
        ELIGIBLE_ENTRY_COST_CAP_MAX: '0.82',
        ELIGIBLE_FAST_EXECUTION: 'true',
        LAYA_PROFIT_TAKING_ENABLED: 'true',
        LAYA_PROFIT_TRIGGER: 'wallet_balance',
        LAYA_PROFIT_THRESHOLD_USD: '20',
        LAYA_PROFIT_LOSS_PROTECTION_ENABLED: 'false',
        LAYA_PROFIT_RECIPIENT: '0x' + '2'.repeat(40),
        PROXY_WALLET_ADDRESS: '0x' + '3'.repeat(40),
    });
    assert.equal(cfg.policy.entryFilter.version, ELIGIBLE_TWAP_FAIR_VALUE_VERSION);
    assert.equal(cfg.policy.entryFilter.maxCostPerShare, 0.82);
    assert.deepEqual(cfg.policy.execution.slots, [90, 60, 50, 40, 30, 20]);
    assert.equal(cfg.policy.execution.latencyMs, 0);
    assert.equal(cfg.policy.execution.minEntryPrice, 0.45);
    assert.equal(cfg.policy.execution.lastMinEntryPrice, 0.45);
    assert.equal(cfg.profitTaking.thresholdUsd, 20);
    assert.equal(cfg.profitTaking.retainUsd, 15);
    assert.equal(cfg.profitTaking.lossProtection, undefined);

    assert.throws(() => loadEligibleConfig({
        ELIGIBLE_ENTRY_TWAP_FAIR_VALUE: 'true',
        ELIGIBLE_ENTRY_COST_CAP: 'true',
    }), /eligible_entry_filters_conflict/);

    const pt20WithLp = loadProfitTakingConfig({
        LAYA_PROFIT_TAKING_ENABLED: 'false',
        LAYA_PROFIT_TRIGGER: 'wallet_balance',
        LAYA_PROFIT_THRESHOLD_USD: '20',
        LAYA_PROFIT_LOSS_PROTECTION_ENABLED: 'true',
    });
    assert.deepEqual(pt20WithLp.lossProtection, { beforeTradeMinUsd: 19, afterLossMinUsd: 15, amountUsd: 5 });
});

test('closing-twap-fair-value-v1 selects mispriced BUY_UP even when both sides are in [0.45, 0.55] allowed band', async () => {
    const cfg = loadEligibleConfig({
        ELIGIBLE_CONTINUOUS_TRADING: 'true',
        ELIGIBLE_ENTRY_TWAP_FAIR_VALUE: 'true',
        ELIGIBLE_FAST_EXECUTION: 'true',
    });
    const market = makeMarket();
    const now = market.end - 30000; // Slot 30s -> 30s of closing TWAP already locked in!
    // Early window locked in +$50 above open, latest spot dipped to +$15 -> lockedLead > 0 and high fair value ~99%, while book ask is mispriced at 0.52!
    const btc = makeBtcFeed({ market, now, openVal: 60000, earlyWindowVal: 60055, latestVal: 60012, stepNoise: 2.0 });
    const binance = makeFakeBinance({ now, mid: 60040, ret5sBps: 0.5, ready: true });
    // Both UP (0.51/0.52) and DOWN (0.48/0.49) are >= 0.45, so allowed.length === 2!
    const books = [
        { tokenId: 'tok-up', timestamp: now - 50, fetchedAt: now - 40, bids: [{ price: 0.51, size: 30 }], asks: [{ price: 0.52, size: 30 }] },
        { tokenId: 'tok-dn', timestamp: now - 50, fetchedAt: now - 40, bids: [{ price: 0.48, size: 30 }], asks: [{ price: 0.49, size: 30 }] },
    ];
    const snapshot = makeSnapshot({ config: cfg, market, books, btc, binance, seconds: 30, now });
    assert.equal(snapshot.allowed.length, 2);

    const provider = new EligibleLiveProvider(cfg.ai, {}, () => {}, { clock: () => now });
    const decision = await provider.predict('eligible', snapshot);
    assert.equal(decision.status, 'ok');
    assert.equal(decision.action, 'BUY_UP');
    assert.equal(decision.entryFilter.pass, true);
    assert.equal(decision.entryFilter.metrics.triggerMode, 'twap_lock_in');
    assert.ok(decision.entryFilter.metrics.lockedLeadUsd > 0);
    assert.ok(decision.entryFilter.metrics.edgeConservative >= 0.07);

    const spec = { ...snapshot.allowed[0], kind: 'taker' };
    const asserted = assertEligibleTwapFairValue({ snapshot, config: cfg, now: now + 100, market, spec, decision });
    assert.equal(asserted.pass, true);
    const liveOk = assertEligibleTwapFairValueLive({ market, btc, binanceLead: binance, config: cfg, spec, snapshot, now: now + 100 });
    assert.ok(liveOk.pConservative > liveOk.breakEvenProbability + 0.03);
});

test('closing-twap-fair-value-v1 rejects pre-window blind favorites without $15 fast Binance lead and vetoes adverse Binance move', async () => {
    const cfg = loadEligibleConfig({
        ELIGIBLE_CONTINUOUS_TRADING: 'true',
        ELIGIBLE_ENTRY_TWAP_FAIR_VALUE: 'true',
    });
    const market = makeMarket();
    const now90 = market.end - 90000; // Slot 90s -> knownSeconds === 0
    const btc90 = makeBtcFeed({ market, now: now90, openVal: 60000, earlyWindowVal: 60015, latestVal: 60015, stepNoise: 3.0 });
    const binance90 = makeFakeBinance({ now: now90, mid: 60045, ret5sBps: 0.5, ready: true });
    const books90 = [
        { tokenId: 'tok-up', timestamp: now90 - 50, fetchedAt: now90 - 40, bids: [{ price: 0.75, size: 30 }], asks: [{ price: 0.76, size: 30 }] },
        { tokenId: 'tok-dn', timestamp: now90 - 50, fetchedAt: now90 - 40, bids: [{ price: 0.23, size: 30 }], asks: [{ price: 0.24, size: 30 }] },
    ];
    const snap90 = makeSnapshot({ config: cfg, market, books: books90, btc: btc90, binance: binance90, seconds: 90, now: now90 });
    const verdict90 = evaluateEligibleTwapFairValue(snap90, cfg, now90);
    assert.equal(verdict90.pass, false);
    assert.equal(verdict90.reason, 'pre_window_no_fast_lead');

    // Now test Binance 5s adverse lead veto (-3 bps) during closing window
    const now30 = market.end - 30000;
    const btc30 = makeBtcFeed({ market, now: now30, openVal: 60000, earlyWindowVal: 60050, latestVal: 60015, stepNoise: 2.0 });
    const binanceAdverse = makeFakeBinance({ now: now30, mid: 60040, ret5sBps: -3.1, ready: true });
    const snapAdv = makeSnapshot({ config: cfg, market, books: [
        { tokenId: 'tok-up', timestamp: now30 - 50, fetchedAt: now30 - 40, bids: [{ price: 0.60, size: 30 }], asks: [{ price: 0.61, size: 30 }] },
        { tokenId: 'tok-dn', timestamp: now30 - 50, fetchedAt: now30 - 40, bids: [{ price: 0.38, size: 30 }], asks: [{ price: 0.39, size: 30 }] },
    ], btc: btc30, binance: binanceAdverse, seconds: 30, now: now30 });
    const verdictAdv = evaluateEligibleTwapFairValue(snapAdv, cfg, now30);
    assert.equal(verdictAdv.pass, false);
    assert.equal(verdictAdv.reason, 'binance_lead_veto');
});
