'use strict';

const db = require('../models/database');
const paystackTransfer = require('./paystackTransfer');

function decimalToKobo(value) {
    const text = String(value);

    if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
        throw new Error('Invalid monetary amount in payout records.');
    }

    const [whole, fraction = ''] = text.split('.');
    const result = BigInt(whole) * 100n +
        BigInt(fraction.padEnd(2, '0'));

    return result;
}

function expectedStatus(eventName) {
    const mapping = {
        'transfer.success': 'success',
        'transfer.failed': 'failed',
        'transfer.reversed': 'reversed'
    };

    return mapping[eventName] || null;
}

async function processTransferEvent(event) {
    const eventName = String(event?.event || '');
    const expected = expectedStatus(eventName);

    if (!expected) {
        throw new Error('Unsupported Paystack transfer event.');
    }

    const eventData = event.data || {};
    const reference = String(eventData.reference || '').trim();

    if (!/^[a-z0-9_-]{16,50}$/.test(reference)) {
        throw new Error('Invalid transfer reference in webhook.');
    }

    // Load the saved attempt before making the provider verification call.
    const [savedRows] = await db.promise().execute(
        `SELECT
            a.id AS attempt_id,
            a.payout_id,
            a.reference,
            a.transfer_code,
            a.amount_kobo,
            a.currency,
            a.status AS attempt_status,
            vp.vendor_id,
            vp.status AS payout_status,
            vp.amount AS payout_amount,
            vba.paystack_recipient_code
         FROM vendor_payout_attempts a
         INNER JOIN vendor_payouts vp
            ON vp.id = a.payout_id
         INNER JOIN vendor_bank_accounts vba
            ON vba.id = vp.bank_account_id
           AND vba.vendor_id = vp.vendor_id
         WHERE a.reference = ?
         LIMIT 1`,
        [reference]
    );

    if (!savedRows.length) {
        throw new Error('No saved payout attempt matches this reference.');
    }

    const saved = savedRows[0];

    // Never trust the webhook payload alone for financial settlement.
    const verified = await paystackTransfer.verifyTransfer(reference);
    const data = verified.data || {};

    const providerStatus = String(data.status || '').toLowerCase();

    if (data.reference !== reference) {
        throw new Error('Paystack verification reference mismatch.');
    }

    if (providerStatus !== expected) {
        throw new Error(
            'Webhook event and independently verified Paystack status do not match.'
        );
    }

    if (
        !Number.isSafeInteger(Number(data.amount)) ||
        BigInt(String(data.amount)) !== BigInt(String(saved.amount_kobo))
    ) {
        throw new Error('Verified Paystack transfer amount mismatch.');
    }

    if (
        String(data.currency || '').toUpperCase() !==
        String(saved.currency || '').toUpperCase()
    ) {
        throw new Error('Verified Paystack transfer currency mismatch.');
    }

    const verifiedRecipient =
        data.recipient?.recipient_code || null;

    if (
        !verifiedRecipient ||
        verifiedRecipient !== saved.paystack_recipient_code
    ) {
        throw new Error('Verified Paystack recipient mismatch.');
    }

    const transferCode = data.transfer_code || null;
    const eventTransferCode = eventData.transfer_code || null;

    if (
        saved.transfer_code &&
        transferCode &&
        saved.transfer_code !== transferCode
    ) {
        throw new Error('Verified Paystack transfer code mismatch.');
    }

    if (
        eventTransferCode &&
        transferCode &&
        eventTransferCode !== transferCode
    ) {
        throw new Error('Webhook transfer code does not match Paystack.');
    }

    let connection;

    try {
        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        // Re-lock the attempt and payout after provider verification.
        const [lockedRows] = await connection.execute(
            `SELECT
                a.id AS attempt_id,
                a.payout_id,
                a.reference,
                a.transfer_code,
                a.amount_kobo,
                a.currency,
                a.status AS attempt_status,
                vp.vendor_id,
                vp.status AS payout_status,
                vp.amount AS payout_amount
             FROM vendor_payout_attempts a
             INNER JOIN vendor_payouts vp
                ON vp.id = a.payout_id
             WHERE a.id = ?
               AND a.reference = ?
             FOR UPDATE`,
            [saved.attempt_id, reference]
        );

        if (!lockedRows.length) {
            throw new Error('Payout attempt changed during verification.');
        }

        const current = lockedRows[0];

        if (
            current.payout_id !== saved.payout_id ||
            current.vendor_id !== saved.vendor_id
        ) {
            throw new Error('Payout ownership changed during verification.');
        }

        if (
            current.transfer_code &&
            transferCode &&
            current.transfer_code !== transferCode
        ) {
            throw new Error('Saved transfer code conflicts with Paystack.');
        }

        // LEFT JOIN is intentional: missing or cross-vendor earning records
        // must be detected, not silently omitted.
        const [earnings] = await connection.execute(
            `SELECT
                vpi.id AS payout_item_id,
                vpi.amount AS payout_item_amount,
                voi.id AS earning_id,
                voi.vendor_id AS earning_vendor_id,
                voi.vendor_amount,
                voi.earnings_status,
                voi.fulfillment_status,
                EXISTS (
                    SELECT 1
                    FROM order_items oi
                    INNER JOIN orders o
                        ON o.id = oi.order_id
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
            [current.vendor_id, current.payout_id]
        );

        if (!earnings.length) {
            throw new Error('Payout has no linked earning records.');
        }

        let linkedTotal = 0n;

        for (const earning of earnings) {
            if (
                !earning.earning_id ||
                Number(earning.earning_vendor_id) !== Number(current.vendor_id)
            ) {
                throw new Error(
                    'A payout item is missing its earning or belongs to another vendor.'
                );
            }

            const itemAmount = decimalToKobo(earning.payout_item_amount);
            const vendorAmount = decimalToKobo(earning.vendor_amount);

            if (itemAmount !== vendorAmount) {
                throw new Error(
                    'A payout item does not match its original vendor earning.'
                );
            }

            linkedTotal += itemAmount;
        }

        const payoutAmount = decimalToKobo(current.payout_amount);

        if (
            linkedTotal !== BigInt(String(current.amount_kobo)) ||
            linkedTotal !== payoutAmount
        ) {
            throw new Error(
                'Linked earnings do not equal the verified payout amount.'
            );
        }

        const allHeldAndEligible = earnings.every(earning =>
            earning.earnings_status === 'held' &&
            earning.fulfillment_status === 'delivered' &&
            Number(earning.payment_confirmed) === 1
        );

        const allPaid = earnings.every(earning =>
            earning.earnings_status === 'paid'
        );

        const allAvailable = earnings.every(earning =>
            earning.earnings_status === 'available'
        );

        // Idempotent duplicate delivery handling.
        if (
            expected === 'success' &&
            current.payout_status === 'success' &&
            current.attempt_status === 'success' &&
            allPaid
        ) {
            await connection.commit();
            return { duplicate: true, status: 'success' };
        }

        if (
            expected === 'failed' &&
            current.payout_status === 'failed' &&
            current.attempt_status === 'failed'
        ) {
            const allHeld = earnings.every(
                item => item.earnings_status === 'held'
            );

            if (allHeld) {
                await connection.commit();
                return { duplicate: true, status: 'failed' };
            }

            if (allAvailable) {
                const [recoveryLogs] = await connection.execute(
                    `SELECT id
                     FROM vendor_audit_logs
                     WHERE vendor_id = ?
                       AND actor_role = 'admin'
                       AND action = 'payout_failed_earnings_released'
                       AND entity_type = 'vendor_payout'
                       AND entity_id = ?
                     LIMIT 1`,
                    [
                        current.vendor_id,
                        String(current.payout_id)
                    ]
                );

                if (recoveryLogs.length > 0) {
                    await connection.commit();
                    return { duplicate: true, status: 'failed' };
                }
            }
        }

        if (
            expected === 'reversed' &&
            current.payout_status === 'reversed' &&
            current.attempt_status === 'reversed' &&
            allAvailable
        ) {
            await connection.commit();
            return { duplicate: true, status: 'reversed' };
        }

        const acceptedAttemptStates = [
            'initiating',
            'pending',
            'otp',
            'finalizing',
            'success_unverified',
            'unknown'
        ];

        if (
            expected === 'success' &&
            (
                current.payout_status !== 'processing' ||
                !acceptedAttemptStates.includes(current.attempt_status)
            )
        ) {
            throw new Error(
                'Success event conflicts with the saved payout or attempt state. Manual review required.'
            );
        }

        if (
            expected === 'failed' &&
            (
                current.payout_status !== 'processing' ||
                !acceptedAttemptStates.includes(current.attempt_status)
            )
        ) {
            throw new Error(
                'Failure event conflicts with the saved payout or attempt state. Manual review required.'
            );
        }

        if (
            expected === 'reversed' &&
            (
                !['processing', 'success', 'failed'].includes(current.payout_status) ||
                current.attempt_status === 'cancelled'
            )
        ) {
            throw new Error(
                'Reversal event conflicts with the saved payout state. Manual review required.'
            );
        }
        if (
            current.payout_status === 'reversed' ||
            current.attempt_status === 'reversed'
        ) {
            throw new Error(
                'A reversed payout received a conflicting provider event.'
            );
        }

        if (expected === 'success') {
            if (!allHeldAndEligible) {
                throw new Error(
                    'Successful transfer cannot settle inconsistent or ineligible earnings.'
                );
            }

            await connection.execute(
                `UPDATE vendor_order_items voi
                 INNER JOIN vendor_payout_items vpi
                    ON vpi.vendor_order_item_id = voi.id
                 SET voi.earnings_status = 'paid'
                 WHERE vpi.payout_id = ?
                   AND voi.vendor_id = ?
                   AND voi.earnings_status = 'held'`,
                [current.payout_id, current.vendor_id]
            );

            await connection.execute(
                `UPDATE vendor_payouts
                 SET status = 'success',
                     transfer_code = COALESCE(?, transfer_code),
                     processed_at = NOW()
                 WHERE id = ?`,
                [transferCode, current.payout_id]
            );

            await connection.execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'success',
                     transfer_code = COALESCE(?, transfer_code),
                     provider_message = ?,
                     completed_at = NOW()
                 WHERE id = ?`,
                [
                    transferCode,
                    'Paystack success independently verified.',
                    current.attempt_id
                ]
            );

        } else if (expected === 'failed') {
            if (current.payout_status === 'success' || allPaid) {
                throw new Error(
                    'A failed transfer response conflicts with an already settled payout.'
                );
            }

            if (!earnings.every(item => item.earnings_status === 'held')) {
                throw new Error(
                    'Failed transfer has inconsistent earning states. Manual review required.'
                );
            }

            // Keep earnings held. Do not automatically release or retry.
            await connection.execute(
                `UPDATE vendor_payouts
                 SET status = 'failed',
                     transfer_code = COALESCE(?, transfer_code)
                 WHERE id = ?`,
                [transferCode, current.payout_id]
            );

            await connection.execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'failed',
                     transfer_code = COALESCE(?, transfer_code),
                     provider_message = ?,
                     completed_at = NOW()
                 WHERE id = ?`,
                [
                    transferCode,
                    'Paystack failure independently verified. Earnings remain held.',
                    current.attempt_id
                ]
            );

        } else if (expected === 'reversed') {
            if (!allHeldAndEligible && !allPaid) {
                throw new Error(
                    'Reversal found inconsistent earning states. Manual review required.'
                );
            }

            await connection.execute(
                `UPDATE vendor_order_items voi
                 INNER JOIN vendor_payout_items vpi
                    ON vpi.vendor_order_item_id = voi.id
                 SET voi.earnings_status = 'available'
                 WHERE vpi.payout_id = ?
                   AND voi.vendor_id = ?
                   AND voi.earnings_status IN ('held', 'paid')`,
                [current.payout_id, current.vendor_id]
            );

            await connection.execute(
                `UPDATE vendor_payouts
                 SET status = 'reversed',
                     transfer_code = COALESCE(?, transfer_code)
                 WHERE id = ?`,
                [transferCode, current.payout_id]
            );

            await connection.execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'reversed',
                     transfer_code = COALESCE(?, transfer_code),
                     provider_message = ?,
                     completed_at = NOW()
                 WHERE id = ?`,
                [
                    transferCode,
                    'Paystack reversal independently verified.',
                    current.attempt_id
                ]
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
             ) VALUES (?, NULL, 'system', ?, 'vendor_payout', ?, ?, NULL)`,
            [
                current.vendor_id,
                `payout_webhook_verified_${expected}`,
                String(current.payout_id),
                JSON.stringify({
                    attempt_id: current.attempt_id,
                    reference,
                    amount_kobo: String(current.amount_kobo),
                    provider_status: expected
                })
            ]
        );

        await connection.commit();

        return {
            duplicate: false,
            status: expected,
            payoutId: current.payout_id
        };

    } catch (error) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }

        throw error;

    } finally {
        if (connection) connection.release();
    }
}

module.exports = { processTransferEvent };

