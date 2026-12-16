import { createHash } from 'node:crypto';
import { EPS, round } from '../restart/math.js';
import { temperatureProbability } from '../restart/calibration.js';
import { OperationalError } from '../restart/network.js';
import { ELIGIBLE_BINANCE_LEAD_VETO } from './binance-lead.js';
import { calculateFullFillEntryCost } from './entry-cost-cap.js';

export const ELIGIBLE_TWAP_FAIR_VALUE_VERSION = 'closing-twap-fair-value-v1';
const BASIS = 'full_fill_at_frozen_limit';
const ACTIONS = ['BUY_UP', 'BUY_DOWN'];
const LEAD_CONTEXT_KEYS = ['source', 'at', 'ready', 'connected', 'mid', 'ageMs', 'ret5sBps', 'samples', 'messages'];

export const ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS = Object.freeze({
    version: ELIGIBLE_TWAP_FAIR_VALUE_VERSION,
    basis: BASIS,
    minAskPrice: 0.45,
    maxCostPerShare: 0.82,
    temperature: 1.6,
    minLockInEdge: 0.07,
    minDeepValueEdge: 0.10,
    minFastLeadUsd: 15,
    minFastLeadEdge: 0.06,
    minClosingKnownSeconds: 5,
    binanceLeadVeto: ELIGIBLE_BINANCE_LEAD_VETO,
});

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = value => Number.isFinite(value) && value > 0;
const hash = value => createHash('sha256').update(value).digest('hex');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const fail = reason => { throw new Error(reason); };
const freeze = value => {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
};

const basisTrackers = new WeakMap();

export function recordCausalBinanceBasis(binanceLead, { slug, slot, binanceMid, chainlinkSpot }) {
    if (!binanceLead || !positive(binanceMid) || !positive(chainlinkSpot)) {
        return { rawBasisUsd: null, medianBasisUsd: null, binanceLeadUsd: 0, priorSamples: 0 };
    }
    let tracker = basisTrackers.get(binanceLead);
    if (!tracker) {
        tracker = { seen: new Set(), samples: [] };
        basisTrackers.set(binanceLead, tracker);
    }
    const rawBasisUsd = round(binanceMid - chainlinkSpot);
    const priorSamples = tracker.samples.length;
    let medianBasisUsd = rawBasisUsd;
    if (priorSamples >= 5) {
        const sorted = [...tracker.samples].sort((a, b) => a - b);
        medianBasisUsd = sorted[Math.floor(sorted.length / 2)];
    }
    const binanceLeadUsd = priorSamples >= 5 ? round(rawBasisUsd - medianBasisUsd) : 0;
    const key = `${slug || 'unknown'}:${slot ?? 'na'}`;
    if (!tracker.seen.has(key)) {
        tracker.seen.add(key);
        tracker.samples.push(rawBasisUsd);
        while (tracker.samples.length > 30) tracker.samples.shift();
        if (tracker.seen.size > 120) {
            const keep = [...tracker.seen].slice(-60);
            tracker.seen = new Set(keep);
        }
    }
    return { rawBasisUsd, medianBasisUsd, binanceLeadUsd, priorSamples };
}

function validBinanceLeadVeto(value) {
    const keys = Object.keys(ELIGIBLE_BINANCE_LEAD_VETO);
    return record(value)
        && Object.keys(value).length === keys.length
        && keys.every(key => value[key] === ELIGIBLE_BINANCE_LEAD_VETO[key]);
}

export function validateEligibleTwapFairValuePolicy(policy, { gasUsd } = {}) {
    if (!record(policy) || policy.version !== ELIGIBLE_TWAP_FAIR_VALUE_VERSION)
        fail('invalid_eligible_entry_filter');
    const expectedKeys = [...Object.keys(ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS), 'gasUsd'].sort();
    if (Object.keys(policy).sort().join(',') !== expectedKeys.join(',')
        || policy.basis !== BASIS
        || policy.minAskPrice !== ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS.minAskPrice
        || ![0.82, 0.85].includes(policy.maxCostPerShare)
        || policy.temperature !== ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS.temperature
        || policy.minLockInEdge !== ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS.minLockInEdge
        || policy.minDeepValueEdge !== ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS.minDeepValueEdge
        || policy.minFastLeadUsd !== ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS.minFastLeadUsd
        || policy.minFastLeadEdge !== ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS.minFastLeadEdge
        || policy.minClosingKnownSeconds !== ELIGIBLE_TWAP_FAIR_VALUE_DEFAULTS.minClosingKnownSeconds
        || !Number.isFinite(policy.gasUsd) || policy.gasUsd < 0
        || gasUsd !== undefined && policy.gasUsd !== gasUsd
        || !validBinanceLeadVeto(policy.binanceLeadVeto))
        fail('invalid_eligible_entry_filter');
    return freeze({ ...policy, binanceLeadVeto: ELIGIBLE_BINANCE_LEAD_VETO });
}

export function computeCausalClosingTwapContext({ market, btc, binanceMid, basisInfo, maxAgeMs = 5000, maxGapMs = 5000, now }) {
    if (!record(market) || !Number.isFinite(market.open) || !Number.isFinite(market.end)
        || market.end - market.open !== 300000 || !Number.isFinite(now) || now <= market.open || now >= market.end)
        fail('eligible_twap_market_window_invalid');
    const ref = market.reference;
    const opening = btc?.openings?.get?.(market.open);
    if (!ref || ref.source !== 'chainlink_twap_60s' || ref.open !== market.open || ref.end !== market.end
        || ref.observedAt !== market.open || !positive(ref.value)
        || !Number.isFinite(ref.receivedAt) || ref.receivedAt < market.open || ref.receivedAt > market.open + maxAgeMs
        || opening && (opening.at !== market.open || opening.value !== ref.value))
        fail('eligible_twap_reference_unverified');

    const points = (Array.isArray(btc?.spot) ? btc.spot : []).filter(p =>
        p && positive(p.value) && Number.isFinite(p.at) && Number.isFinite(p.receivedAt)
        && p.at <= now && p.receivedAt >= p.at && p.receivedAt <= now)
        .sort((a, b) => a.at - b.at || a.receivedAt - b.receivedAt);
    const latest = points.at(-1);
    const twap = btc?.twap;
    if (!latest || !twap || !positive(twap.value) || !Number.isFinite(twap.at) || !Number.isFinite(twap.receivedAt)
        || twap.at > now || twap.receivedAt > now
        || now - latest.at > maxAgeMs || now - twap.at > maxAgeMs)
        fail('eligible_twap_feed_stale');

    const obsAt = Math.min(latest.at, twap.at);
    const history = points.filter(p => p.at >= obsAt - 180000 && p.at <= obsAt);
    if (history.length < 30 || history.at(-1).at - history[0].at < 175000)
        fail('eligible_twap_volatility_warmup');
    let variance = 0, elapsed = 0;
    for (let i = 1; i < history.length; i++) {
        const dt = (history[i].at - history[i - 1].at) / 1000;
        if (dt <= 0) continue;
        if (dt * 1000 > maxGapMs) fail('eligible_twap_history_gap');
        variance += (history[i].value - history[i - 1].value) ** 2;
        elapsed += dt;
    }
    if (elapsed < 60) fail('eligible_twap_volatility_warmup');
    const sigmaPerSecond = round(Math.max(0.5, Math.sqrt(variance / elapsed)));

    // Verify 60s rolling spot integral agrees with reported Chainlink 60s TWAP.
    const rollStart = obsAt - 60000;
    const rollFirst = points.findLast(p => p.at <= rollStart);
    if (!rollFirst || rollStart - rollFirst.at > maxGapMs) fail('eligible_twap_history_gap');
    let rVal = rollFirst.value, rAt = rollStart, rTotal = 0;
    for (const p of points) {
        if (p.at <= rollStart) continue;
        if (p.at > obsAt) break;
        if (p.at - rAt > maxGapMs) fail('eligible_twap_history_gap');
        rTotal += rVal * (p.at - rAt);
        rVal = p.value;
        rAt = p.at;
    }
    if (obsAt - rAt > maxGapMs) fail('eligible_twap_history_gap');
    const rollingMean = (rTotal + rVal * (obsAt - rAt)) / 60000;
    const feedDifferenceUsd = round(Math.abs(rollingMean - twap.value));
    if (feedDifferenceUsd > (btc?.rule?.maxFeedDifferenceUsd ?? 3))
        fail('eligible_twap_source_mismatch');

    // Exact Closing-TWAP 60s integral over [market.end - 60000, latest.at]
    const windowStart = market.end - 60000;
    let knownSeconds = 0, knownIntegralUsdSeconds = 0;
    if (latest.at > windowStart) {
        const wFirst = points.findLast(p => p.at <= windowStart);
        if (!wFirst || windowStart - wFirst.at > maxGapMs) fail('eligible_twap_closing_window_gap');
        let cVal = wFirst.value, cAt = windowStart, cTotal = 0;
        for (const p of points) {
            if (p.at <= windowStart) continue;
            if (p.at > latest.at) break;
            if (p.at - cAt > maxGapMs) fail('eligible_twap_closing_window_gap');
            cTotal += cVal * (p.at - cAt);
            cVal = p.value;
            cAt = p.at;
        }
        knownIntegralUsdSeconds = (cTotal + cVal * (latest.at - cAt)) / 1000;
        knownSeconds = (latest.at - windowStart) / 1000;
    }
    const remainingSeconds = Math.max(0.5, (market.end - latest.at) / 1000);
    const futureSeconds = knownSeconds > 0 ? Math.max(0.1, 60 - knownSeconds) : 60;
    const leadSeconds = knownSeconds > 0 ? 0 : Math.max(0, remainingSeconds - 60);
    const stdUsd = round(Math.max(0.25, sigmaPerSecond * Math.sqrt(leadSeconds + (futureSeconds ** 3) / (3 * 3600))));

    const projectedChainlinkTwap = round((knownIntegralUsdSeconds + latest.value * futureSeconds) / 60);
    const twapAdvantageUsd = round(projectedChainlinkTwap - latest.value);
    const binanceLeadUsd = Number.isFinite(basisInfo?.binanceLeadUsd) ? basisInfo.binanceLeadUsd : 0;
    const priorBasisSamples = Number.isSafeInteger(basisInfo?.priorSamples) ? basisInfo.priorSamples : 0;
    const binanceAdjustedSpot = round(latest.value + binanceLeadUsd);
    const projectedBinanceTwap = round((knownIntegralUsdSeconds + binanceAdjustedSpot * futureSeconds) / 60);

    return {
        openingUsd: round(ref.value),
        spotUsd: round(latest.value),
        spotAt: latest.at,
        twapUsd: round(twap.value),
        twapAt: twap.at,
        feedDifferenceUsd,
        sigmaPerSecond,
        knownSeconds: round(knownSeconds),
        knownIntegralUsdSeconds: round(knownIntegralUsdSeconds),
        futureSeconds: round(futureSeconds),
        leadSeconds: round(leadSeconds),
        stdUsd,
        projectedChainlinkTwap,
        projectedBinanceTwap,
        twapAdvantageUsd,
        binanceMid: positive(binanceMid) ? round(binanceMid) : null,
        binanceLeadUsd,
        priorBasisSamples,
    };
}

export function prepareEligibleTwapFairValue(snapshot, market, btc, binanceLead, config, now = snapshot?.at ?? Date.now()) {
    const rawPolicy = config.policy ? config.policy.entryFilter : config.entryFilter;
    if (rawPolicy?.version !== ELIGIBLE_TWAP_FAIR_VALUE_VERSION) return null;
    const settings = config.ai ?? config;
    try {
        const bnStatus = typeof binanceLead?.status === 'function' ? binanceLead.status(now) : null;
        const binanceMid = positive(bnStatus?.mid) ? bnStatus.mid : null;
        const latestSpot = Array.isArray(btc?.spot) ? btc.spot.at(-1)?.value : null;
        const basisInfo = recordCausalBinanceBasis(binanceLead, {
            slug: market?.slug,
            slot: snapshot?.slot,
            binanceMid,
            chainlinkSpot: latestSpot,
        });
        const twapContext = computeCausalClosingTwapContext({
            market,
            btc,
            binanceMid,
            basisInfo,
            maxAgeMs: settings.dataAgeMs ?? 5000,
            maxGapMs: btc?.rule?.maxGapMs ?? 5000,
            now,
        });
        const context = {
            snapshotId: snapshot.snapshotId,
            market: market.slug,
            open: market.open,
            end: market.end,
            at: snapshot.at,
            observedAt: snapshot.observedAt,
            inputHash: snapshot.inputHash,
            twapContext,
        };
        snapshot.entryTwapFairValue = freeze({
            context,
            contextHash: hash(JSON.stringify(context)),
        });
    } catch (error) {
        snapshot.entryTwapFairValue = freeze({
            error: /^eligible_twap_[a-z_]+$/.test(error.message || '')
                ? error.message : 'eligible_twap_context_invalid',
        });
    }
    return snapshot.entryTwapFairValue;
}

function validateTwapSnapshotOrders(snapshot, policy, config, now, market, spec) {
    const settings = config.ai ?? config;
    if (!record(snapshot) || typeof snapshot.snapshotId !== 'string' || !snapshot.snapshotId
        || typeof snapshot.input !== 'string' || hash(snapshot.input) !== snapshot.inputHash)
        fail('eligible_entry_filter_snapshot_hash_mismatch');
    if (snapshot.snapshotId !== hash(JSON.stringify({ slug: snapshot.market, seconds: snapshot.slot,
        now: snapshot.at, input: snapshot.input })).slice(0, 24))
        fail('eligible_entry_filter_snapshot_hash_mismatch');
    if (!same(snapshot.entryFilter, policy)) fail('eligible_entry_filter_policy_changed');
    if (![now, snapshot.at, snapshot.observedAt, snapshot.validation?.at].every(Number.isFinite)
        || snapshot.observedAt > snapshot.at || snapshot.at > now || snapshot.validation.at > now
        || !positive(settings.dataAgeMs)
        || now - Math.min(snapshot.observedAt, snapshot.validation.at) > settings.dataAgeMs)
        fail('eligible_entry_filter_snapshot_stale');
    let input, identity;
    try { input = JSON.parse(snapshot.input); identity = JSON.parse(snapshot.validation.identity); }
    catch { fail('eligible_entry_filter_snapshot_invalid'); }
    if (snapshot.provider !== 'eligible' || snapshot.model !== 'deterministic-eligible-v1'
        || !record(input) || !Array.isArray(identity) || identity.length !== 6
        || typeof identity[0] !== 'string' || !identity[0]
        || !Array.isArray(identity[1]) || identity[1].length !== 2 || identity[1][0] === identity[1][1]
        || !identity[1].every(token => typeof token === 'string' && token)
        || !record(identity[4]) || input.fee_rate !== identity[4].rate || input.fee_exponent !== identity[4].exponent
        || input.market !== snapshot.market || typeof snapshot.market !== 'string' || !snapshot.market
        || input.shares !== 5 || input.entry_cap !== 5
        || !Array.isArray(input.allowed) || input.allowed.length < 1 || input.allowed.length > 2
        || !Array.isArray(snapshot.allowed) || snapshot.allowed.length !== input.allowed.length
        || !Array.isArray(input.limit_cost_up_down) || input.limit_cost_up_down.length !== 2)
        fail('eligible_entry_filter_snapshot_invalid');
    if (market && (market.slug !== snapshot.market || market.conditionId !== identity[0]
        || !same(market.tokens, identity[1]) || !same(market.fee, identity[4])))
        fail('eligible_entry_filter_market_changed');

    const seenIndices = new Set();
    const candidates = snapshot.allowed.map((order, pos) => {
        const index = order?.index;
        if (![0, 1].includes(index) || seenIndices.has(index) || input.allowed[pos] !== ACTIONS[index]
            || order.tokenId !== identity[1][index] || order.side !== 'BUY' || order.shares !== 5
            || !Number.isFinite(order.snapshotPrice) || order.snapshotPrice <= 0 || order.snapshotPrice >= 1
            || order.kind !== undefined && order.kind !== 'taker')
            fail('eligible_entry_filter_order_mismatch');
        seenIndices.add(index);
        const cost = calculateFullFillEntryCost({ price: order.price, shares: order.shares,
            schedule: identity[4], gasUsd: policy.gasUsd ?? settings.gasUsd });
        const encoded = input.limit_cost_up_down[index];
        if (!Array.isArray(encoded) || encoded.length !== 2 || encoded[0] !== round(order.price * 100)
            || encoded[1] !== cost.allInCostUsd || order.cost !== cost.allInCostUsd)
            fail('eligible_entry_filter_cost_mismatch');
        if (market) {
            const current = calculateFullFillEntryCost({ price: order.price, shares: order.shares,
                schedule: market.fee, gasUsd: settings.gasUsd });
            if (!same(current, cost)) fail('eligible_entry_filter_cost_mismatch');
        }
        return { action: ACTIONS[index], index, tokenId: order.tokenId, snapshotPriceUsd: order.snapshotPrice, ...cost };
    });
    for (const idx of [0, 1]) {
        if (!seenIndices.has(idx) && input.limit_cost_up_down[idx] !== null)
            fail('eligible_entry_filter_cost_mismatch');
    }
    if (spec) {
        const matched = snapshot.allowed.find(o => o.index === spec.index);
        if (!matched || ['index', 'tokenId', 'price', 'shares', 'side', 'cost'].some(k => spec[k] !== matched[k])
            || spec.kind !== 'taker')
            fail('eligible_entry_filter_order_mismatch');
    }
    return candidates;
}

function validateLeadContext(snapshot, policy, settings, now) {
    const leadPolicy = policy.binanceLeadVeto;
    const entryLead = snapshot.entryBinanceLead;
    if (!record(entryLead) || typeof entryLead.contextHash !== 'string' || !entryLead.contextHash)
        fail('eligible_entry_filter_lead_context_invalid');
    const { contextHash, ...lead } = entryLead;
    if (Object.keys(lead).length !== LEAD_CONTEXT_KEYS.length
        || LEAD_CONTEXT_KEYS.some(key => !Object.hasOwn(lead, key)))
        fail('eligible_entry_filter_lead_context_invalid');
    if (hash(JSON.stringify({ snapshotId: snapshot.snapshotId, policy: leadPolicy, lead })) !== contextHash)
        fail('eligible_entry_filter_lead_context_invalid');
    if (lead.source !== leadPolicy.source || !Number.isFinite(lead.at) || lead.at > now
        || now - lead.at > leadPolicy.staleMs
        || Number.isFinite(settings.dataAgeMs) && now - lead.at > settings.dataAgeMs)
        fail('eligible_entry_filter_lead_context_stale');
    return lead;
}

function validateTwapContext(snapshot, settings, now, market) {
    const holder = snapshot.entryTwapFairValue;
    if (holder?.error) fail(holder.error);
    const context = holder?.context;
    if (!record(context) || typeof holder?.contextHash !== 'string'
        || holder.contextHash !== hash(JSON.stringify(context))
        || context.snapshotId !== snapshot.snapshotId || context.market !== snapshot.market
        || context.at !== snapshot.at || context.observedAt !== snapshot.observedAt
        || context.inputHash !== snapshot.inputHash
        || !record(context.twapContext))
        fail('eligible_twap_context_invalid');
    if (market && (market.slug !== context.market || market.open !== context.open || market.end !== context.end))
        fail('eligible_entry_filter_market_changed');
    const tc = context.twapContext;
    if (!Number.isFinite(tc.spotAt) || !Number.isFinite(tc.twapAt)
        || tc.spotAt > snapshot.at || tc.twapAt > snapshot.at
        || now - Math.min(tc.spotAt, tc.twapAt) > settings.dataAgeMs)
        fail('eligible_twap_feed_stale');
    return tc;
}

export function evaluateEligibleTwapFairValue(snapshot, config, now, { market, spec } = {}) {
    const rawPolicy = config.policy ? config.policy.entryFilter : config.entryFilter;
    const policy = validateEligibleTwapFairValuePolicy(rawPolicy, { gasUsd: (config.ai ?? config).gasUsd });
    const settings = config.ai ?? config;
    const base = {
        version: policy.version,
        policy,
        inputHash: typeof snapshot?.inputHash === 'string' ? snapshot.inputHash : null,
        contextHash: snapshot?.entryTwapFairValue?.contextHash ?? null,
        checkedAt: now,
    };
    let candidates, lead, tc;
    try {
        candidates = validateTwapSnapshotOrders(snapshot, policy, config, now, market, spec);
        lead = validateLeadContext(snapshot, policy, settings, now);
        tc = validateTwapContext(snapshot, settings, now, market);
    } catch (error) {
        return {
            ...base,
            pass: false,
            reason: /^(eligible_entry_|eligible_twap_)/.test(error.message || '')
                ? error.message : 'eligible_twap_context_invalid',
            metrics: null,
        };
    }

    const leadFresh = lead.ready === true && lead.ret5sBps !== null
        && lead.ageMs !== null && lead.ageMs >= 0 && lead.ageMs <= policy.binanceLeadVeto.staleMs;

    const evaluated = candidates.map(cand => {
        const dir = cand.index === 0 ? 1 : -1;
        const askPass = cand.snapshotPriceUsd >= policy.minAskPrice - EPS;
        const costPass = cand.breakEvenProbability <= policy.maxCostPerShare + EPS;
        const projMarginUsd = round(dir * (tc.projectedChainlinkTwap - tc.openingUsd));
        const bnProjMarginUsd = round(dir * (tc.projectedBinanceTwap - tc.openingUsd));
        const spotMarginUsd = round(dir * (tc.spotUsd - tc.openingUsd));
        const projAgrees = projMarginUsd > 0;
        const spotAgrees = spotMarginUsd > 0;
        const lockedLeadUsd = round(dir * tc.twapAdvantageUsd);
        const dirBinanceLeadUsd = round(dir * tc.binanceLeadUsd);
        const dirRet5sBps = lead.ret5sBps !== null ? round(dir * lead.ret5sBps) : null;
        const leadAdverse = leadFresh && dir * lead.ret5sBps <= -policy.binanceLeadVeto.thresholdBps;

        const pChainlink = round(temperatureProbability(projMarginUsd / tc.stdUsd, policy.temperature));
        const pBinance = round(temperatureProbability(bnProjMarginUsd / tc.stdUsd, policy.temperature));
        const pConservative = round(0.5 * (pChainlink + pBinance));
        const edgeConservative = round(pConservative - cand.breakEvenProbability);
        const edgeBinance = round(pBinance - cand.breakEvenProbability);

        const inClosingWindow = tc.knownSeconds >= policy.minClosingKnownSeconds;
        let triggerMode = null;
        if (inClosingWindow) {
            if (lockedLeadUsd > 0 && edgeConservative >= policy.minLockInEdge - EPS) {
                triggerMode = 'twap_lock_in';
            } else if (spotAgrees && edgeConservative >= policy.minDeepValueEdge - EPS) {
                triggerMode = 'closing_deep_value';
            }
        } else if (tc.priorBasisSamples >= 5 && dirBinanceLeadUsd >= policy.minFastLeadUsd - EPS
            && spotAgrees && edgeBinance >= policy.minFastLeadEdge - EPS) {
            triggerMode = 'binance_fast_lead';
        }

        let rejectReason = null;
        if (!askPass) rejectReason = 'ask_below_fair_value_min';
        else if (!costPass) rejectReason = 'entry_cost_above_cap';
        else if (!leadFresh) rejectReason = 'binance_feed_not_ready';
        else if (leadAdverse) rejectReason = 'binance_lead_veto';
        else if (!projAgrees) rejectReason = 'twap_direction_disagrees';
        else if (!triggerMode) rejectReason = inClosingWindow ? 'twap_edge_insufficient' : 'pre_window_no_fast_lead';

        return {
            ...cand,
            costCapPerShare: policy.maxCostPerShare,
            inClosingWindow,
            knownSeconds: tc.knownSeconds,
            sigmaPerSecond: tc.sigmaPerSecond,
            stdUsd: tc.stdUsd,
            openingUsd: tc.openingUsd,
            spotUsd: tc.spotUsd,
            projectedChainlinkTwap: tc.projectedChainlinkTwap,
            projectedBinanceTwap: tc.projectedBinanceTwap,
            lockedLeadUsd,
            dirBinanceLeadUsd,
            pChainlink,
            pBinance,
            pConservative,
            edgeConservative,
            edgeBinance,
            triggerMode,
            pass: rejectReason === null,
            rejectReason,
            binanceLead: {
                source: policy.binanceLeadVeto.source,
                at: lead.at,
                ready: lead.ready,
                connected: lead.connected,
                mid: lead.mid,
                ageMs: lead.ageMs,
                ret5sBps: lead.ret5sBps,
                directionalRet5sBps: dirRet5sBps,
                adverse: leadAdverse,
            },
        };
    });

    const passing = evaluated.filter(c => c.pass);
    if (passing.length === 1) {
        const chosen = passing[0];
        if (spec && chosen.index !== spec.index) {
            return { ...base, pass: false, reason: 'eligible_entry_filter_order_mismatch', metrics: chosen };
        }
        const { pass: _pass, rejectReason: _rej, ...metrics } = chosen;
        return { ...base, pass: true, reason: null, metrics };
    }
    if (passing.length > 1) {
        return { ...base, pass: false, reason: 'ambiguous_both_sides_passed', metrics: null };
    }

    // Pick the candidate aligned with projected TWAP direction for the clearest rejection reason.
    const primary = evaluated.find(c => (c.index === 0 ? 1 : -1) * (tc.projectedChainlinkTwap - tc.openingUsd) >= 0) || evaluated[0];
    const { pass: _pass, rejectReason, ...metrics } = primary;
    return { ...base, pass: false, reason: rejectReason || 'twap_edge_insufficient', metrics };
}

export function assertEligibleTwapFairValue({ snapshot, config, now, market, spec, decision }) {
    const verdict = evaluateEligibleTwapFairValue(snapshot, config, now, { market, spec });
    let reason = verdict.reason;
    if (verdict.pass && (!decision?.entryFilter?.pass || decision.action !== verdict.metrics.action
        || decision.entryFilter.inputHash !== verdict.inputHash
        || decision.entryFilter.contextHash !== verdict.contextHash
        || !same(decision.entryFilter.policy, verdict.policy)
        || !same(decision.entryFilter.metrics, verdict.metrics)))
        reason = 'eligible_entry_filter_decision_changed';
    if (reason) {
        throw new OperationalError(reason, 'opportunity', {
            stage: 'entry_twap_fair_value_filter',
            entryFilter: { ...verdict, pass: false, reason },
        });
    }
    return verdict;
}

export function assertEligibleTwapFairValueLive({ market, btc, binanceLead, config, spec, snapshot, now = Date.now() }) {
    const rawPolicy = config.policy ? config.policy.entryFilter : config.entryFilter;
    if (rawPolicy?.version !== ELIGIBLE_TWAP_FAIR_VALUE_VERSION) return null;
    const policy = validateEligibleTwapFairValuePolicy(rawPolicy, { gasUsd: (config.ai ?? config).gasUsd });
    const settings = config.ai ?? config;
    const bnStatus = typeof binanceLead?.status === 'function' ? binanceLead.status(now) : null;
    const tc = computeCausalClosingTwapContext({
        market,
        btc,
        binanceMid: positive(bnStatus?.mid) ? bnStatus.mid : null,
        basisInfo: snapshot?.entryTwapFairValue?.context?.twapContext
            ? {
                binanceLeadUsd: snapshot.entryTwapFairValue.context.twapContext.binanceLeadUsd,
                priorSamples: snapshot.entryTwapFairValue.context.twapContext.priorBasisSamples,
            }
            : null,
        maxAgeMs: settings.dataAgeMs ?? 5000,
        maxGapMs: btc?.rule?.maxGapMs ?? 5000,
        now,
    });
    const dir = spec.index === 0 ? 1 : -1;
    const projMarginUsd = dir * (tc.projectedChainlinkTwap - tc.openingUsd);
    if (projMarginUsd <= 0) {
        throw new OperationalError('twap_direction_reversed_at_execution', 'opportunity', {
            stage: 'entry_twap_fair_value_filter',
        });
    }
    const cost = calculateFullFillEntryCost({
        price: spec.price,
        shares: spec.shares,
        schedule: market.fee,
        gasUsd: settings.gasUsd,
    });
    const pCl = temperatureProbability(projMarginUsd / tc.stdUsd, policy.temperature);
    const pBn = temperatureProbability((dir * (tc.projectedBinanceTwap - tc.openingUsd)) / tc.stdUsd, policy.temperature);
    const pCons = 0.5 * (pCl + pBn);
    // Require live fair value to remain strictly above all-in break-even cost right before submission!
    if (pCons < cost.breakEvenProbability + 0.03) {
        throw new OperationalError('twap_edge_decayed_at_execution', 'opportunity', {
            stage: 'entry_twap_fair_value_filter',
        });
    }
    return { checkedAt: now, pConservative: round(pCons), breakEvenProbability: cost.breakEvenProbability };
}
