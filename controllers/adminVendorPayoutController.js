'use strict';

const db = require('../models/database');
function payoutAmountToKobo(value) {
    const text = String(value ?? '').trim();

    const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);

    if (!match) {
        throw new Error('Invalid payout amount. Manual investigation is required.');
    }

    const whole = BigInt(match[1]);
    const fraction = BigInt((match[2] || '').padEnd(2, '0'));

    const result = whole * 100n + fraction;

    if (result > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Payout amount exceeds the supported limit.');
    }

    return result;
}

exports.listPayouts = async (req, res) => {
    try {
        const [payouts] = await db.promise().execute(
            `SELECT
                vp.id,
                vp.vendor_id,
                vp.bank_account_id,
                vp.payout_reference,
                vp.amount,
                vp.currency,
                vp.status,
                vp.requested_at,
                vp.approved_at,
                vp.processed_at,
                vp.failure_reason,
                v.business_name,
                s.username,
                s.email,
                vba.bank_name,
                vba.account_name,
                vba.account_last4,
                vba.verification_status,
                vba.paystack_recipient_code,
                (
                    SELECT COUNT(*)
                    FROM vendor_payout_items vpi
                    WHERE vpi.payout_id = vp.id
                ) AS earning_count
             FROM vendor_payouts vp
             INNER JOIN vendors v ON v.id = vp.vendor_id
             INNER JOIN signup s ON s.id = v.user_id
             INNER JOIN vendor_bank_accounts vba
                ON vba.id = vp.bank_account_id
             ORDER BY
                CASE vp.status
                    WHEN 'pending' THEN 0
                    WHEN 'approved' THEN 1
                    WHEN 'processing' THEN 2
                    ELSE 3
                END,
                vp.requested_at DESC
             LIMIT 200`
        );

        const [items] = await db.promise().execute(
            `SELECT
                vpi.id AS payout_item_id,
                vpi.payout_id,
                vpi.amount,
                voi.id AS earning_id,
                voi.vendor_id AS earning_vendor_id,
                voi.vendor_amount,
                voi.product_name,
                voi.quantity,
                voi.order_id,
                voi.earnings_status,
                voi.fulfillment_status
             FROM vendor_payout_items vpi
             INNER JOIN vendor_payouts vp
                ON vp.id = vpi.payout_id
             LEFT JOIN vendor_order_items voi
                ON voi.id = vpi.vendor_order_item_id
                AND voi.vendor_id = vp.vendor_id
             ORDER BY vpi.payout_id DESC, vpi.id ASC`
        );

        const [attempts] = await db.promise().execute(
            `SELECT
                id,
                payout_id,
                attempt_number,
                reference,
                transfer_code,
                status,
                amount_kobo,
                currency,
                provider_message,
                initiated_at,
                completed_at
             FROM vendor_payout_attempts
             ORDER BY payout_id DESC, attempt_number DESC`
        );

        const attemptsByPayout = {};

        for (const attempt of attempts) {
            if (!attemptsByPayout[attempt.payout_id]) {
                attemptsByPayout[attempt.payout_id] = [];
            }

            attemptsByPayout[attempt.payout_id].push(attempt);
        }

        const itemsByPayout = {};

        for (const item of items) {
            if (!itemsByPayout[item.payout_id]) {
                itemsByPayout[item.payout_id] = [];
            }

            itemsByPayout[item.payout_id].push(item);
        }

        return res.render('admin/vendor-payouts', {
            admin: req.admin,
            payouts,
            itemsByPayout,
            attemptsByPayout,
            notice: req.query.status === 'approved'
                ? 'Payout request approved.'
                : req.query.status === 'rejected'
                    ? 'Payout request rejected and eligible earnings released.'
                    : null,
            error: req.query.error || null
        });

    } catch (error) {
        console.error('Admin payout listing error:', error);

        return res.status(500).send(
            'Unable to load vendor payout requests.'
        );
    }
};

exports.approvePayout = async (req, res) => {
    const payoutId = Number(req.params.id);

    if (!Number.isSafeInteger(payoutId) || payoutId <= 0) {
        return res.status(400).send('Invalid payout request.');
    }

    let connection;
    let transactionStarted = false;

    try {
        connection = await db.promise().getConnection();
        await connection.beginTransaction();
        transactionStarted = true;

        const [payouts] = await connection.execute(
            `SELECT
                vp.*,
                v.status AS vendor_status
             FROM vendor_payouts vp
             INNER JOIN vendors v ON v.id = vp.vendor_id
             WHERE vp.id = ?
             FOR UPDATE`,
            [payoutId]
        );

        if (!payouts.length) {
            throw new Error('Payout request not found.');
        }

        const payout = payouts[0];

        if (payout.status !== 'pending') {
            throw new Error('Only pending payout requests can be approved.');
        }

        if (payout.vendor_status !== 'approved') {
            throw new Error('The vendor is not currently approved.');
        }

        if (String(payout.currency).toUpperCase() !== 'NGN') {
            throw new Error('Only NGN payouts can be approved.');
        }

        const [banks] = await connection.execute(
            `SELECT
                id,
                vendor_id,
                verification_status,
                is_primary,
                paystack_recipient_code
             FROM vendor_bank_accounts
             WHERE id = ?
               AND vendor_id = ?
             FOR UPDATE`,
            [payout.bank_account_id, payout.vendor_id]
        );

        if (!banks.length) {
            throw new Error(
                'The payout bank account is missing or does not belong to this vendor.'
            );
        }

        const bank = banks[0];

        if (
            bank.verification_status !== 'verified' ||
            Number(bank.is_primary) !== 1 ||
            !bank.paystack_recipient_code
        ) {
            throw new Error('The payout bank account is not eligible.');
        }

        const [items] = await connection.execute(
            `SELECT
                vpi.id AS payout_item_id,
                vpi.vendor_order_item_id,
                vpi.amount AS payout_item_amount,
                voi.id AS earning_id,
                voi.vendor_id AS earning_vendor_id,
                voi.vendor_amount,
                voi.earnings_status,
                voi.fulfillment_status,
                EXISTS (
                    SELECT 1
                    FROM order_items oi
                    INNER JOIN orders o ON o.id = oi.order_id
                    INNER JOIN payments p
                        ON p.order_id = o.id
                       AND p.payment_status = 'success'
                    WHERE oi.id = voi.order_item_id
                      AND o.id = voi.order_id
                ) AS payment_confirmed
             FROM vendor_payout_items vpi
             LEFT JOIN vendor_order_items voi
                ON voi.id = vpi.vendor_order_item_id
               AND voi.vendor_id = ?
             WHERE vpi.payout_id = ?
             ORDER BY vpi.id
             FOR UPDATE`,
            [payout.vendor_id, payoutId]
        );

        if (!items.length) {
            throw new Error('This payout has no linked earnings.');
        }

        const linkedEarningIds = new Set();
        let linkedTotal = 0n;

        for (const item of items) {
            if (
                !item.earning_id ||
                Number(item.earning_vendor_id) !== Number(payout.vendor_id)
            ) {
                throw new Error(
                    'A payout item has a missing or cross-vendor earning. Manual investigation is required.'
                );
            }

            const earningId = String(item.vendor_order_item_id);

            if (linkedEarningIds.has(earningId)) {
                throw new Error(
                    'Duplicate earning links exist in this payout. Manual investigation is required.'
                );
            }

            linkedEarningIds.add(earningId);

            if (
                item.earnings_status !== 'held' ||
                item.fulfillment_status !== 'delivered' ||
                Number(item.payment_confirmed) !== 1
            ) {
                throw new Error(
                    'A linked earning is not fully eligible for approval.'
                );
            }

            const itemAmount = payoutAmountToKobo(
                item.payout_item_amount
            );

            const earningAmount = payoutAmountToKobo(
                item.vendor_amount
            );

            if (itemAmount <= 0n || itemAmount !== earningAmount) {
                throw new Error(
                    'A payout item does not match its earning amount.'
                );
            }

            linkedTotal += itemAmount;
        }

        if (
            linkedTotal !== payoutAmountToKobo(payout.amount)
        ) {
            throw new Error(
                'Payout items do not match the requested amount. Manual investigation is required.'
            );
        }

        const [result] = await connection.execute(
            `UPDATE vendor_payouts
             SET status = 'approved',
                 approved_by = ?,
                 approved_at = NOW()
             WHERE id = ?
               AND status = 'pending'`,
            [req.admin.id, payoutId]
        );

        if (Number(result.affectedRows) !== 1) {
            throw new Error(
                'The payout request changed. Please reload the page.'
            );
        }

        await connection.execute(
            `INSERT INTO vendor_audit_logs (
                vendor_id,
                actor_user_id,
                actor_role,
                action,
                entity_type,
                entity_id,
                details,
                ip_address
            ) VALUES (?, ?, 'admin', 'payout_approved',
                'vendor_payout', ?, ?, ?)`,
            [
                payout.vendor_id,
                req.admin.id,
                String(payoutId),
                JSON.stringify({
                    payout_reference: payout.payout_reference,
                    amount: payout.amount,
                    earning_count: items.length
                }),
                req.ip || null
            ]
        );

        await connection.commit();
        transactionStarted = false;

        return res.redirect('/admin/vendor-payouts?status=approved');

    } catch (error) {
        if (transactionStarted && connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Admin payout approval error:', error.message);

        return res.redirect(
            `/admin/vendor-payouts?error=${encodeURIComponent(error.message)}`
        );

    } finally {
        if (connection) connection.release();
    }
};

exports.rejectPayout = async (req, res) => {
    const payoutId = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();

    if (!Number.isSafeInteger(payoutId) || payoutId <= 0) {
        return res.status(400).send('Invalid payout request.');
    }

    if (!reason || reason.length > 1000) {
        return res.status(400).send(
            'Please provide a rejection reason of no more than 1000 characters.'
        );
    }

    let connection;
    let transactionStarted = false;

    try {
        connection = await db.promise().getConnection();
        await connection.beginTransaction();
        transactionStarted = true;

        const [payouts] = await connection.execute(
            `SELECT
                id,
                vendor_id,
                payout_reference,
                status,
                amount,
                currency
             FROM vendor_payouts
             WHERE id = ?
             FOR UPDATE`,
            [payoutId]
        );

        if (!payouts.length) {
            throw new Error('Payout request not found.');
        }

        const payout = payouts[0];

        if (payout.status !== 'pending') {
            throw new Error(
                'Only pending payout requests can be rejected.'
            );
        }

        if (String(payout.currency).toUpperCase() !== 'NGN') {
            throw new Error('Only NGN payouts can be rejected.');
        }

        const [attempts] = await connection.execute(
            `SELECT id, status
             FROM vendor_payout_attempts
             WHERE payout_id = ?
             FOR UPDATE`,
            [payoutId]
        );

        if (attempts.length) {
            throw new Error(
                'This payout has a transfer attempt. Verify its provider status before taking further action.'
            );
        }

        const [items] = await connection.execute(
            `SELECT
                vpi.id AS payout_item_id,
                vpi.vendor_order_item_id,
                vpi.amount AS payout_item_amount,
                voi.id AS earning_id,
                voi.vendor_id AS earning_vendor_id,
                voi.vendor_amount,
                voi.earnings_status,
                voi.fulfillment_status,
                EXISTS (
                    SELECT 1
                    FROM order_items oi
                    INNER JOIN orders o ON o.id = oi.order_id
                    INNER JOIN payments p
                        ON p.order_id = o.id
                       AND p.payment_status = 'success'
                    WHERE oi.id = voi.order_item_id
                      AND o.id = voi.order_id
                ) AS payment_confirmed
             FROM vendor_payout_items vpi
             LEFT JOIN vendor_order_items voi
                ON voi.id = vpi.vendor_order_item_id
               AND voi.vendor_id = ?
             WHERE vpi.payout_id = ?
             ORDER BY vpi.id
             FOR UPDATE`,
            [payout.vendor_id, payoutId]
        );

        if (!items.length) {
            throw new Error('This payout has no linked earnings.');
        }

        const linkedEarningIds = new Set();
        let linkedTotal = 0n;

        for (const item of items) {
            if (
                !item.earning_id ||
                Number(item.earning_vendor_id) !== Number(payout.vendor_id)
            ) {
                throw new Error(
                    'A payout item has a missing or cross-vendor earning. Manual investigation is required.'
                );
            }

            const earningId = String(item.vendor_order_item_id);

            if (linkedEarningIds.has(earningId)) {
                throw new Error(
                    'Duplicate earning links exist in this payout. Manual investigation is required.'
                );
            }

            linkedEarningIds.add(earningId);

            if (
                item.earnings_status !== 'held' ||
                item.fulfillment_status !== 'delivered' ||
                Number(item.payment_confirmed) !== 1
            ) {
                throw new Error(
                    'A linked earning is no longer eligible for release. Manual investigation is required.'
                );
            }

            const itemAmount = payoutAmountToKobo(
                item.payout_item_amount
            );

            const earningAmount = payoutAmountToKobo(
                item.vendor_amount
            );

            if (itemAmount <= 0n || itemAmount !== earningAmount) {
                throw new Error(
                    'A payout item does not match its earning amount.'
                );
            }

            linkedTotal += itemAmount;
        }

        if (
            linkedTotal !== payoutAmountToKobo(payout.amount)
        ) {
            throw new Error(
                'Payout items do not match the requested amount. Manual investigation is required.'
            );
        }

        const [releaseResult] = await connection.execute(
            `UPDATE vendor_order_items voi
             INNER JOIN vendor_payout_items vpi
                ON vpi.vendor_order_item_id = voi.id
             SET voi.earnings_status = 'available'
             WHERE vpi.payout_id = ?
               AND voi.vendor_id = ?
               AND voi.earnings_status = 'held'`,
            [payoutId, payout.vendor_id]
        );

        if (Number(releaseResult.affectedRows) !== items.length) {
            throw new Error(
                'The expected number of earnings could not be released. Manual investigation is required.'
            );
        }

        const [payoutResult] = await connection.execute(
            `UPDATE vendor_payouts
             SET status = 'cancelled',
                 failure_reason = ?
             WHERE id = ?
               AND status = 'pending'`,
            [reason, payoutId]
        );

        if (Number(payoutResult.affectedRows) !== 1) {
            throw new Error(
                'The payout request changed. Please reload the page.'
            );
        }

        await connection.execute(
            `INSERT INTO vendor_audit_logs (
                vendor_id,
                actor_user_id,
                actor_role,
                action,
                entity_type,
                entity_id,
                details,
                ip_address
            ) VALUES (?, ?, 'admin', 'payout_rejected',
                'vendor_payout', ?, ?, ?)`,
            [
                payout.vendor_id,
                req.admin.id,
                String(payoutId),
                JSON.stringify({
                    payout_reference: payout.payout_reference,
                    amount: payout.amount,
                    reason,
                    released_earning_count: items.length
                }),
                req.ip || null
            ]
        );

        await connection.commit();
        transactionStarted = false;

        return res.redirect('/admin/vendor-payouts?status=rejected');

    } catch (error) {
        if (transactionStarted && connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Admin payout rejection error:', error.message);

        return res.redirect(
            `/admin/vendor-payouts?error=${encodeURIComponent(error.message)}`
        );

    } finally {
        if (connection) connection.release();
    }
};