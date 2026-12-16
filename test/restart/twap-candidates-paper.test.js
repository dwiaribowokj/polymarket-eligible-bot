import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BinanceLeadFeed } from '../../scripts/strategy-candidates-paper/binance-feed.mjs';
import { ARM_DEFS, buildMarketContext, evaluateArm } from '../../scripts/twap-candidates-paper/strategies.mjs';
import { TwapCandidatePaperStore } from '../../scripts/twap-candidates-paper/store.mjs';
import { TwapCandidatesEngine } from '../../scripts/twap-candidates-paper/runner.mjs';

function makeMarket(open = 1_796_100_000_000) {
    return {
        slug: `btc-updown-5m-${open / 1000}`,
        conditionId: '0x' + 'b'.repeat(64),
        open,
        end: open + 300000,
        tokens: ['tok-up', 'tok-dn'],
        fee: { rate: 0.25, exponent: 2, takerOnly: true },
        minimum: 5,
        accepting: true,
        negRisk: false,
    };
}

function makeBtc(market, now, openVal = 60000, earlyWindowVal = 60050, latestVal = 60010) {
    const spot = [];
    const wStart = market.end - 60000;
    for (let t = now - 180000; t <= now; t += 1000) {
        const jitter = ((t / 1000) % 2 === 0 ? 1 : -1) * 0.8;
        const base = t >= wStart && t < now - 4000 ? earlyWindowVal : t >= now - 4000 ? latestVal : openVal + 10;
        spot.push({ at: t, value: base + jitter });
    }
    return {
        spot,
        twap: { at: now, value: earlyWindowVal - 5 },
        openings: new Map([[market.open, { at: market.open, receivedAt: market.open + 300, value: openVal }]]),
    };
}

test('TwapCandidatePaperStore never stops arms at $10 drawdown (continuousEvaluation = true)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twap-v3-'));
    try {
        const store = new TwapCandidatePaperStore({ directory: dir, startAt: 1_796_000_000_000 });
        for (let i = 0; i < 4; i++) {
            const slug = `btc-updown-5m-${1796000000 + i * 300}`;
            const cid = `0x${String(i + 1).padStart(64, '0')}`;
            const id = store.createOrder({
                arm: 'twap_fairval_live_v1',
                slug,
                conditionId: cid,
                marketEnd: 1_796_000_300_000 + i * 300000,
                slotSeconds: 30,
                triggerMode: 'twap_lock_in',
                latencyMs: 400,
                index: 0,
                side: 'UP',
                tokenId: 'tok-up',
                shares: 5,
                price: 0.72,
                createdAt: 1_796_000_270_000 + i * 300000,
                activeAt: 1_796_000_270_400 + i * 300000,
                status: 'pending_taker',
            });
            store.finalizeOrder(id, {
                status: 'filled',
                filledShares: 5,
                notionalUsd: 3.55,
                feeUsd: 0.06,
                gasUsd: 0.05,
                closedAt: 1_796_000_270_400 + i * 300000,
            });
            store.settleMarket({
                conditionId: cid,
                slug,
                marketEnd: 1_796_000_300_000 + i * 300000,
                payout: [0, 1], // 4 consecutive losses = -$14.64 drawdown (> $10!)
                outcome: 'DOWN',
                resolvedAt: 1_796_000_310_000 + i * 300000,
            });
        }
        const rep = store.report();
        const armRep = rep.arms.twap_fairval_live_v1;
        assert.equal(armRep.completed, 4);
        assert.ok(armRep.maxDrawdown > 14);
        assert.ok(armRep.firstAlert10DdAt !== null);
        assert.equal(armRep.stoppedAt, null);
        // Must STILL allow entry on market #5 without stopping bias!
        assert.equal(store.armCanEnter('twap_fairval_live_v1', 'btc-updown-5m-1796009900', 3.8).ok, true);
        store.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('TwapCandidatesEngine executes per-arm latency (400ms vs 1200ms) and settles TWAP lock-in trades', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twap-eng-v3-'));
    try {
        const market = makeMarket();
        let now = market.end - 30000;
        let currentBooks = [
            { tokenId: 'tok-up', bids: [{ price: 0.58, size: 40 }], asks: [{ price: 0.60, size: 40 }] },
            { tokenId: 'tok-dn', bids: [{ price: 0.39, size: 40 }], asks: [{ price: 0.40, size: 40 }] },
        ];
        const binance = new BinanceLeadFeed({ clock: () => now });
        binance.start = () => {};
        binance.ingest({ at: now - 5000, bid: 60040, ask: 60040, mid: 60040 });
        binance.ingest({ at: now, bid: 60045, ask: 60045, mid: 60045 });

        const btc = makeBtc(market, now);
        const store = new TwapCandidatePaperStore({ directory: dir, startAt: now });
        let payout = null;
        const engine = new TwapCandidatesEngine({
            client: {
                btc,
                startBtcFeed() {},
                btcStatus() { return { ready: true, spot: 60010, twap: 60045 }; },
                async market() { return { ...market }; },
                async payout() { return payout; },
                close() {},
            },
            books: {
                watch() {},
                snapshot() { return currentBooks; },
                status() { return { connected: true }; },
                close() {},
            },
            binance,
            store,
            clock: () => now,
        });

        await engine.tick();
        // Fast arms (400ms) and slow1200 arm (1200ms) queued!
        assert.ok(engine.pendingTakers.some(o => o.arm === 'twap_fairval_live_v1'));
        assert.ok(engine.pendingTakers.some(o => o.arm === 'twap_fairval_live_slow1200'));

        // At +500ms, fast 400ms arm fills at 0.60, while 1200ms arm is STILL pending!
        now += 500;
        await engine.tick();
        assert.equal(engine.pendingTakers.some(o => o.arm === 'twap_fairval_live_v1'), false);
        assert.equal(engine.pendingTakers.some(o => o.arm === 'twap_fairval_live_slow1200'), true);

        // Before 1200ms arrives, price runs away to 0.72 -> slow1200 arm gets no_fill (realistic latency adverse selection!)
        currentBooks = [
            { tokenId: 'tok-up', bids: [{ price: 0.70, size: 40 }], asks: [{ price: 0.72, size: 40 }] },
            { tokenId: 'tok-dn', bids: [{ price: 0.27, size: 40 }], asks: [{ price: 0.28, size: 40 }] },
        ];
        now += 800;
        await engine.tick();
        assert.equal(engine.pendingTakers.length, 0);

        payout = [1, 0];
        now = market.end + 10000;
        await engine.tick();
        const rep = store.report({ now });
        assert.equal(rep.arms.twap_fairval_live_v1.wins, 1);
        assert.ok(rep.arms.twap_fairval_live_v1.netPnl > 1.8);
        assert.equal(rep.arms.twap_fairval_live_slow1200.filled, 0);
        assert.equal(rep.arms.twap_fairval_live_slow1200.unfilledCanceled, 1);
        engine.close();
        store.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
