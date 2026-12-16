import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dailyBootstrap, round } from '../../src/restart/math.js';
import {
    ARM_DEFS,
    ARM_NAMES,
    CONTINUOUS_EVALUATION,
    DRAWDOWN_ALERT_USD,
    GAS_USD,
    INITIAL_CASH,
    PROTOCOL_VERSION,
} from './strategies.mjs';

const U = 1_000_000;
const toMicro = v => Math.round(v * U);
const fromMicro = v => round(v / U);
const sha = v => createHash('sha256').update(v).digest('hex');

export class TwapCandidatePaperStore {
    constructor({ directory, startAt = Date.now(), protocolMeta = {} }) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.directory = directory;
        this.dbPath = path.join(directory, 'twap-candidates-v3.sqlite');
        this.db = new DatabaseSync(this.dbPath);
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            CREATE TABLE IF NOT EXISTS metadata (
                k TEXT PRIMARY KEY,
                v TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS slots (
                id TEXT PRIMARY KEY,
                slug TEXT NOT NULL,
                market_end INTEGER NOT NULL,
                seconds INTEGER NOT NULL,
                at INTEGER NOT NULL,
                context TEXT NOT NULL,
                decisions TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS orders (
                id TEXT PRIMARY KEY,
                arm TEXT NOT NULL,
                slug TEXT NOT NULL,
                condition_id TEXT NOT NULL,
                market_end INTEGER NOT NULL,
                slot_seconds INTEGER NOT NULL,
                trigger_mode TEXT,
                latency_ms INTEGER NOT NULL,
                side_index INTEGER NOT NULL,
                side TEXT NOT NULL,
                token_id TEXT NOT NULL,
                requested_shares REAL NOT NULL,
                limit_price REAL NOT NULL,
                created_at INTEGER NOT NULL,
                active_at INTEGER NOT NULL,
                status TEXT NOT NULL,
                cancel_reason TEXT,
                filled_shares REAL NOT NULL DEFAULT 0,
                notional_micro INTEGER NOT NULL DEFAULT 0,
                fee_micro INTEGER NOT NULL DEFAULT 0,
                gas_micro INTEGER NOT NULL DEFAULT 0,
                closed_at INTEGER,
                settled INTEGER NOT NULL DEFAULT 0,
                payout_micro INTEGER NOT NULL DEFAULT 0,
                pnl_micro INTEGER NOT NULL DEFAULT 0,
                settled_at INTEGER,
                UNIQUE(arm, slug)
            );
            CREATE TABLE IF NOT EXISTS labels (
                condition_id TEXT PRIMARY KEY,
                slug TEXT NOT NULL,
                market_end INTEGER NOT NULL,
                payout TEXT NOT NULL,
                outcome TEXT NOT NULL,
                resolved_at INTEGER NOT NULL
            );
        `);

        const protocol = {
            version: PROTOCOL_VERSION,
            continuousEvaluation: CONTINUOUS_EVALUATION,
            drawdownStop: null,
            drawdownAlertUsd: DRAWDOWN_ALERT_USD,
            initialReferenceCash: INITIAL_CASH,
            gasUsd: GAS_USD,
            arms: ARM_DEFS,
            ...protocolMeta,
        };
        const protocolHash = sha(JSON.stringify(protocol));
        if (!this._getMeta('startAt')) {
            this._setMeta('startAt', String(startAt));
            this._setMeta('protocolHash', protocolHash);
            this._setMeta('protocol', JSON.stringify(protocol));
        }
        this.startAt = Number(this._getMeta('startAt'));
        this.protocolHash = this._getMeta('protocolHash');
        this.armState = this._rebuildArmState();
    }

    expireOrphanedOpenOrders(now = Date.now()) {
        const res = this.db.prepare(`
            UPDATE orders
            SET status = 'expired', cancel_reason = 'process_restarted', closed_at = ?
            WHERE status = 'pending_taker' AND filled_shares = 0
        `).run(now);
        if (res.changes > 0) this.armState = this._rebuildArmState();
        return res.changes;
    }

    _getMeta(k) {
        const row = this.db.prepare('SELECT v FROM metadata WHERE k = ?').get(k);
        return row ? row.v : null;
    }

    _setMeta(k, v) {
        this.db.prepare('INSERT OR REPLACE INTO metadata(k, v) VALUES (?, ?)').run(k, v);
    }

    _emptyArm() {
        return {
            equityMicro: toMicro(INITIAL_CASH),
            peakEquityMicro: toMicro(INITIAL_CASH),
            maxDrawdownMicro: 0,
            firstAlert10DdAt: null,
            attempts: 0,
            filled: 0,
            partialFills: 0,
            unfilledCanceled: 0,
            completed: 0,
            wins: 0,
            losses: 0,
            flats: 0,
            netPnlMicro: 0,
            feeMicro: 0,
            gasMicro: 0,
            principalMicro: 0,
            entryDays: new Set(),
            settledRows: [],
        };
    }

    _rebuildArmState() {
        const state = Object.fromEntries(ARM_NAMES.map(n => [n, this._emptyArm()]));
        const rows = this.db.prepare('SELECT * FROM orders ORDER BY created_at ASC, id ASC').all();
        for (const r of rows) {
            const a = state[r.arm];
            if (!a) continue;
            a.attempts++;
            if (r.filled_shares > 0) {
                a.filled++;
                if (r.filled_shares < r.requested_shares - 1e-6) a.partialFills++;
                a.principalMicro += r.notional_micro;
                a.feeMicro += r.fee_micro;
                a.gasMicro += r.gas_micro;
                a.entryDays.add(new Date(r.created_at).toISOString().slice(0, 10));
            } else if (['canceled', 'no_fill', 'expired'].includes(r.status)) {
                a.unfilledCanceled++;
            }
            if (r.settled && r.filled_shares > 0) {
                a.netPnlMicro += r.pnl_micro;
                a.equityMicro = toMicro(INITIAL_CASH) + a.netPnlMicro;
                a.completed++;
                if (r.pnl_micro > 0) a.wins++;
                else if (r.pnl_micro < 0) a.losses++;
                else a.flats++;
                if (a.equityMicro > a.peakEquityMicro) a.peakEquityMicro = a.equityMicro;
                const dd = a.peakEquityMicro - a.equityMicro;
                if (dd > a.maxDrawdownMicro) a.maxDrawdownMicro = dd;
                if (dd >= toMicro(DRAWDOWN_ALERT_USD) && a.firstAlert10DdAt === null) {
                    a.firstAlert10DdAt = r.settled_at;
                }
                a.settledRows.push({ closedAt: r.market_end, pnl: fromMicro(r.pnl_micro) });
            }
        }
        return state;
    }

    hasAttempt(arm, slug) {
        return Boolean(this.db.prepare('SELECT 1 FROM orders WHERE arm = ? AND slug = ?').get(arm, slug));
    }

    hasSlot(slug, seconds) {
        return Boolean(this.db.prepare('SELECT 1 FROM slots WHERE id = ?').get(`${slug}:${seconds}`));
    }

    armCanEnter(arm, slug, neededUsd) {
        if (!this.armState[arm]) return { ok: false, reason: 'unknown_arm' };
        // Continuous evaluation: never truncate an arm on drawdown or virtual cash depletion;
        // enforce only the strict per-trade 5 pUSD entry cap and 1-attempt-per-market rule.
        if (neededUsd > 5 + 1e-6) return { ok: false, reason: 'entry_budget_exceeded' };
        if (this.hasAttempt(arm, slug)) return { ok: false, reason: 'already_attempted_market' };
        return { ok: true, reason: null };
    }

    recordSlot({ slug, marketEnd, seconds, at, context, decisions }) {
        this.db.prepare(`
            INSERT OR IGNORE INTO slots(id, slug, market_end, seconds, at, context, decisions)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(`${slug}:${seconds}`, slug, marketEnd, seconds, at, JSON.stringify(context), JSON.stringify(decisions));
    }

    createOrder(o) {
        const id = randomUUID();
        this.db.prepare(`
            INSERT INTO orders(
                id, arm, slug, condition_id, market_end, slot_seconds, trigger_mode, latency_ms,
                side_index, side, token_id, requested_shares, limit_price,
                created_at, active_at, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id, o.arm, o.slug, o.conditionId, o.marketEnd, o.slotSeconds, o.triggerMode ?? null, o.latencyMs,
            o.index, o.side, o.tokenId, o.shares, o.price,
            o.createdAt, o.activeAt, o.status,
        );
        this.armState = this._rebuildArmState();
        return id;
    }

    finalizeOrder(id, { status, cancelReason = null, filledShares = 0, notionalUsd = 0, feeUsd = 0, gasUsd = 0, closedAt }) {
        this.db.prepare(`
            UPDATE orders
            SET status = ?, cancel_reason = ?, filled_shares = ?,
                notional_micro = ?, fee_micro = ?, gas_micro = ?, closed_at = ?
            WHERE id = ?
        `).run(status, cancelReason, filledShares, toMicro(notionalUsd), toMicro(feeUsd), toMicro(gasUsd), closedAt, id);
        const row = this.db.prepare('SELECT condition_id FROM orders WHERE id = ?').get(id);
        if (row) {
            const label = this.db.prepare('SELECT * FROM labels WHERE condition_id = ?').get(row.condition_id);
            if (label) {
                this._settleConditionOrders(label.condition_id, JSON.parse(label.payout), label.resolved_at);
            }
        }
        this.armState = this._rebuildArmState();
    }

    _settleConditionOrders(conditionId, payout, resolvedAt) {
        const pending = this.db.prepare(`
            SELECT * FROM orders
            WHERE condition_id = ? AND settled = 0 AND status IN ('filled', 'partial', 'no_fill', 'canceled', 'expired')
        `).all(conditionId);
        let count = 0;
        for (const o of pending) {
            const payMicro = o.filled_shares > 0 ? toMicro(o.filled_shares * payout[o.side_index]) : 0;
            const costMicro = o.filled_shares > 0 ? (o.notional_micro + o.fee_micro + o.gas_micro) : 0;
            const pnlMicro = payMicro - costMicro;
            this.db.prepare(`
                UPDATE orders
                SET settled = 1, payout_micro = ?, pnl_micro = ?, settled_at = ?
                WHERE id = ?
            `).run(payMicro, pnlMicro, resolvedAt, o.id);
            count++;
        }
        return count;
    }

    settleMarket({ conditionId, slug, marketEnd, payout, outcome, resolvedAt }) {
        this.db.prepare(`
            INSERT OR REPLACE INTO labels(condition_id, slug, market_end, payout, outcome, resolved_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(conditionId, slug, marketEnd, JSON.stringify(payout), outcome, resolvedAt);
        const settled = this._settleConditionOrders(conditionId, payout, resolvedAt);
        this.armState = this._rebuildArmState();
        return settled;
    }

    unsettledMarkets() {
        return this.db.prepare(`
            SELECT DISTINCT condition_id AS conditionId, slug, market_end AS marketEnd
            FROM orders
            WHERE settled = 0 AND status IN ('filled', 'partial', 'no_fill', 'canceled', 'expired')
            ORDER BY market_end ASC
        `).all();
    }

    report({ now = Date.now(), health = null } = {}) {
        const slotsCount = this.db.prepare('SELECT COUNT(*) AS c FROM slots').get().c;
        const labelsCount = this.db.prepare('SELECT COUNT(*) AS c FROM labels').get().c;
        const openOrders = this.db.prepare(`SELECT COUNT(*) AS c FROM orders WHERE status = 'pending_taker'`).get().c;
        const pendingSettlement = this.unsettledMarkets().length;

        const arms = {};
        for (const def of ARM_DEFS) {
            const a = this.armState[def.name];
            const ci = a.settledRows.length >= 10 ? dailyBootstrap(a.settledRows, 2000) : null;
            arms[def.name] = {
                description: def.description,
                latencyMs: def.latencyMs,
                continuousEvaluation: true,
                stoppedAt: null,
                attempts: a.attempts,
                filled: a.filled,
                fillRatePct: a.attempts > 0 ? round((a.filled / a.attempts) * 100) : 0,
                partialFills: a.partialFills,
                unfilledCanceled: a.unfilledCanceled,
                completed: a.completed,
                wins: a.wins,
                losses: a.losses,
                flats: a.flats,
                winRatePct: a.completed > 0 ? round((a.wins / a.completed) * 100) : 0,
                netPnl: fromMicro(a.netPnlMicro),
                expPerTrade: a.completed > 0 ? round(fromMicro(a.netPnlMicro) / a.completed) : 0,
                netPnlExGas: fromMicro(a.netPnlMicro + a.gasMicro),
                referenceEquity: fromMicro(a.equityMicro),
                principal: fromMicro(a.principalMicro),
                fees: fromMicro(a.feeMicro),
                gas: fromMicro(a.gasMicro),
                maxDrawdown: fromMicro(a.maxDrawdownMicro),
                firstAlert10DdAt: a.firstAlert10DdAt,
                dailyBootstrap95CI: ci ? [round(ci.lower), round(ci.upper)] : null,
                entryDaysUTC: a.entryDays.size,
            };
        }

        return {
            protocolVersion: PROTOCOL_VERSION,
            protocolHash: this.protocolHash,
            continuousEvaluation: true,
            startAt: this.startAt,
            asOf: now,
            durationDays: round((now - this.startAt) / 86_400_000),
            slotsRecorded: slotsCount,
            labelsResolved: labelsCount,
            openVirtualOrders: openOrders,
            pendingSettlementMarkets: pendingSettlement,
            liveTransactions: 0,
            readOnly: true,
            arms,
            health,
        };
    }

    close() {
        this.db.close();
    }
}
