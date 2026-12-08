'use strict';

const crypto = require('crypto');
const db = require('../models/database');
const paystackTransfer = require('../services/paystackTransfer');

function decimalToKobo(value) {
    const amount = String(value ?? '').trim();

    if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) {
        throw new Error('Invalid payout amount.');
    }

    const [naira, fraction = ''] = amount.split('.');
    const kobo = BigInt(naira) * 100n +
        BigInt(fraction.padEnd(2, '0'));

    if (kobo <= 0n || kobo > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Payout amount is outside the supported range.');
    }

    return Number(kobo);
}

function redirect(res, message, type = 'error') {
    return res.redirect(
        `/admin/vendor-payouts?${type}=${encodeURIComponent(message)}`
    );
}

function safeMessage(error) {
    return String(error?.message || 'Transfer processing failed.')
        .replace(/[\r\n]/g, ' ')
        .slice(0, 500);
}

exports.initiateTransfer = async (req, res) => {
    const payoutId = Number(req.params.id);

    if (!Number.isSafeInteger(payoutId) || payoutId <= 0) {
        return redirect(res, 'Invalid payout ID.');
    }

    // Transfers remain disabled unless explicitly enabled in .env.
    if (process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED !== 'true') {
        return redirect(
            res,
            'Vendor transfers are currently disabled. No transfer was initiated.'
        );
    }

    let connection;
    let attempt;

    try {
        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        // Lock payout and its associated vendor and bank account.
        const [payoutRows] = await connection.execute(
            `SELECT
                vp.id,
                vp.vendor_id,
                vp.bank_account_id,
                vp.amount,
                vp.currency,
                vp.status,
                v.status AS vendor_status,
                vba.bank_name,
                vba.account_name,
                vba.account_last4,
                vba.verification_status,
                vba.is_primary,
                vba.paystack_recipient_code
             FROM vendor_payouts vp
             INNER JOIN vendors v
                ON v.id = vp.vendor_id
             INNER JOIN vendor_bank_accounts vba
                ON vba.id = vp.bank_account_id
                AND vba.vendor_id = vp.vendor_id
             WHERE vp.id = ?
             FOR UPDATE`,
            [payoutId]
        );

        if (!payoutRows.length) {
            throw new Error('Payout or associated bank account not found.');
        }

        const payout = payoutRows[0];

        if (payout.status !== 'approved') {
            throw new Error('Only approved payouts can be transferred.');
        }

        if (payout.vendor_status !== 'approved') {
            throw new Error('The vendor is not currently approved.');
        }

        if (
            payout.verification_status !== 'verified' ||
            Number(payout.is_primary) !== 1 ||
            !payout.paystack_recipient_code
        ) {
            throw new Error('The primary bank account is not transfer-ready.');
        }

        if (payout.currency !== 'NGN') {
            throw new Error('Only NGN payouts are currently supported.');
        }

        const amountKobo = decimalToKobo(payout.amount);

        // Lock every payout item and verify its underlying earning.
        const [earningRows] = await connection.execute(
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
                    INNER JOIN payments p
                        ON p.order_id = oi.order_id
                        AND p.payment_status = 'success'
                    WHERE oi.id = voi.order_item_id
                      AND oi.order_id = voi.order_id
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

        if (!earningRows.length) {
            throw new Error('This payout has no linked earnings.');
        }

        // LEFT JOIN ensures missing and cross-vendor links remain visible.
        for (const earning of earningRows) {
            if (
                earning.earning_id == null ||
                earning.earning_vendor_id == null
            ) {
                throw new Error(
                    'A payout item has a missing or cross-vendor earning link. Manual investigation is required.'
                );
            }
        }

        let totalKobo = 0n;

        for (const earning of earningRows) {
            if (
                earning.earnings_status !== 'held' ||
                earning.fulfillment_status !== 'delivered' ||
                Number(earning.payment_confirmed) !== 1
            ) {
                throw new Error(
                    'A linked earning is no longer eligible for payout.'
                );
            }

            const itemAmount = decimalToKobo(earning.payout_item_amount);
            const vendorAmount = decimalToKobo(earning.vendor_amount);

            if (itemAmount !== vendorAmount) {
                throw new Error(
                    'A payout item does not match its vendor earning.'
                );
            }

            totalKobo += BigInt(itemAmount);
        }

        if (totalKobo !== BigInt(amountKobo)) {
            throw new Error(
                'The payout total does not match its linked earnings.'
            );
        }

        // Never automatically retry an existing transfer attempt.
        const [existingAttempts] = await connection.execute(
            `SELECT id, status
             FROM vendor_payout_attempts
             WHERE payout_id = ?
             FOR UPDATE`,
            [payoutId]
        );

        if (existingAttempts.length) {
            throw new Error(
                'A transfer attempt already exists. Reconciliation is required before another attempt.'
            );
        }

        const reference = `ccp_${crypto.randomUUID()}`;

        const [attemptResult] = await connection.execute(
            `INSERT INTO vendor_payout_attempts (
                payout_id,
                attempt_number,
                reference,
                status,
                amount_kobo,
                currency,
                initiated_by
             ) VALUES (?, 1, ?, 'initiating', ?, 'NGN', ?)`,
            [
                payoutId,
                reference,
                String(amountKobo),
                req.admin.id
            ]
        );

        attempt = {
            id: attemptResult.insertId,
            reference,
            amountKobo,
            recipientCode: payout.paystack_recipient_code
        };

        const [payoutUpdate] = await connection.execute(
            `UPDATE vendor_payouts
             SET status = 'processing'
             WHERE id = ?
               AND status = 'approved'`,
            [payoutId]
        );

        if (payoutUpdate.affectedRows !== 1) {
            throw new Error(
                'Payout status changed before transfer preparation. No transfer was initiated.'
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
             ) VALUES (?, ?, 'admin', 'payout_transfer_initiated',
                'vendor_payout', ?, ?, ?)`,
            [
                payout.vendor_id,
                req.admin.id,
                String(payoutId),
                JSON.stringify({
                    attempt_id: attempt.id,
                    reference,
                    amount_kobo: String(amountKobo)
                }),
                req.ip
            ]
        );

        await connection.commit();

    } catch (error) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Vendor transfer preparation error:', error.message);

        if (error.message.includes('already exists')) {
            return redirect(res, error.message);
        }

        return redirect(res, safeMessage(error));

    } finally {
        if (connection) connection.release();
    }

    // The database transaction has committed before contacting Paystack.
    let providerResult;

    try {
        providerResult = await paystackTransfer.initiateTransfer({
            amountKobo: attempt.amountKobo,
            recipientCode: attempt.recipientCode,
            reference: attempt.reference,
            reason: `CapCentral vendor payout ${payoutId}`
        });
    } catch (error) {
        // A timeout or ambiguous response does not prove that Paystack
        // rejected the transfer. Never automatically retry it.
        try {
            await db.promise().execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'unknown',
                     provider_message = ?
                 WHERE id = ?
                   AND status = 'initiating'`,
                [safeMessage(error), attempt.id]
            );
        } catch (databaseError) {
            console.error(
                'Could not record uncertain transfer result:',
                databaseError.message
            );
        }

        console.error('Vendor transfer requires reconciliation:', error.message);

        return redirect(
            res,
            'Paystack transfer result is uncertain. The payout remains processing and requires reconciliation.'
        );
    }

    const data = providerResult.data;
    const providerStatus = String(data.status || '').toLowerCase();

    // Validate returned amount/currency when supplied by Paystack.
    if (
        data.amount != null &&
        String(data.amount) !== String(attempt.amountKobo)
    ) {
        await db.promise().execute(
            `UPDATE vendor_payout_attempts
             SET status = 'unknown',
                 provider_message = ?
             WHERE id = ?
               AND status = 'initiating'`,
            ['Provider amount mismatch. Manual reconciliation required.', attempt.id]
        );

        return redirect(
            res,
            'Paystack returned an amount mismatch. Manual reconciliation is required.'
        );
    }

    if (
        data.currency != null &&
        String(data.currency).toUpperCase() !== 'NGN'
    ) {
        await db.promise().execute(
            `UPDATE vendor_payout_attempts
             SET status = 'unknown',
                 provider_message = ?
             WHERE id = ?
               AND status = 'initiating'`,
            ['Provider currency mismatch. Manual reconciliation required.', attempt.id]
        );

        return redirect(
            res,
            'Paystack returned a currency mismatch. Manual reconciliation is required.'
        );
    }

    // Never record a transfer response unless Paystack identifies
    // the same recipient that was approved for this vendor.
    if (
        !data.recipient ||
        data.recipient.recipient_code !== attempt.recipientCode
    ) {
        await db.promise().execute(
            `UPDATE vendor_payout_attempts
             SET status = 'unknown',
                 provider_message = ?
             WHERE id = ?
               AND status = 'initiating'`,
            [
                'Provider recipient mismatch or missing recipient. Manual reconciliation required.',
                attempt.id
            ]
        );

        return redirect(
            res,
            'Paystack recipient could not be matched to the approved bank account. Manual reconciliation is required.'
        );
    }

    if (
        data.transfer_code != null &&
        (
            typeof data.transfer_code !== 'string' ||
            !data.transfer_code.trim()
        )
    ) {
        await db.promise().execute(
            `UPDATE vendor_payout_attempts
             SET status = 'unknown',
                 provider_message = ?
             WHERE id = ?
               AND status = 'initiating'`,
            [
                'Invalid provider transfer code. Manual reconciliation required.',
                attempt.id
            ]
        );

        return redirect(
            res,
            'Paystack returned an invalid transfer code. Manual reconciliation is required.'
        );
    }

    const nextStatus = {
        pending: 'pending',
        otp: 'otp',
        success: 'success_unverified'
    }[providerStatus];

    if (!nextStatus) {
        await db.promise().execute(
            `UPDATE vendor_payout_attempts
             SET status = 'unknown',
                 provider_message = ?
             WHERE id = ?
               AND status = 'initiating'`,
            ['Unexpected provider status. Reconciliation required.', attempt.id]
        );

        return redirect(
            res,
            'Unexpected Paystack response. Manual reconciliation is required.'
        );
    }

    try {
        await db.promise().execute(
            `UPDATE vendor_payout_attempts
             SET status = ?,
                 transfer_code = ?,
                 provider_message = ?
             WHERE id = ?
               AND status = 'initiating'`,
            [
                nextStatus,
                data.transfer_code || null,
                safeMessage(providerResult.message),
                attempt.id
            ]
        );
    } catch (error) {
        // Leave the existing initiating record intact if persistence fails.
        // It must be reconciled, not retried.
        console.error('Could not save Paystack response:', error.message);

        return redirect(
            res,
            'Paystack responded, but the response could not be saved. Reconciliation is required.'
        );
    }

    return redirect(
        res,
        nextStatus === 'success_unverified'
            ? 'Paystack reported success. Independent verification is still required; earnings have not been marked paid.'
            : `Paystack transfer response recorded: ${nextStatus}. The payout has not been settled.`
    , 'notice');
};

module.exports.decimalToKobo = decimalToKobo;

/**
 * Independently verify a Paystack transfer and settle its linked earnings.
 */
exports.verifyTransfer = async (req, res) => {
    const payoutId = Number(req.params.id);

    if (!Number.isSafeInteger(payoutId) || payoutId <= 0) {
        return redirect(res, 'Invalid payout ID.');
    }

    let connection;

    try {
        // Read the saved attempt and expected recipient before contacting Paystack.
        const [rows] = await db.promise().execute(
            `SELECT
                vpa.id AS attempt_id,
                vpa.reference,
                vpa.transfer_code,
                vpa.amount_kobo,
                vpa.status AS attempt_status,
                vpa.currency AS attempt_currency,
                vp.id AS payout_id,
                vp.vendor_id,
                vp.status AS payout_status,
                vba.paystack_recipient_code
             FROM vendor_payout_attempts vpa
             INNER JOIN vendor_payouts vp
                ON vp.id = vpa.payout_id
             INNER JOIN vendor_bank_accounts vba
                ON vba.id = vp.bank_account_id
                AND vba.vendor_id = vp.vendor_id
             WHERE vp.id = ?
             ORDER BY vpa.attempt_number DESC
             LIMIT 1`,
            [payoutId]
        );

        if (!rows.length) {
            throw new Error('No transfer attempt exists for this payout.');
        }

        const saved = rows[0];

        if (
            !['initiating', 'unknown', 'pending', 'otp',
              'finalizing', 'success_unverified', 'success', 'failed', 'reversed']
                .includes(saved.attempt_status)
        ) {
            throw new Error('This transfer attempt cannot be verified.');
        }

        // Query Paystack independently using the original reference.
        const verification =
            await paystackTransfer.verifyTransfer(saved.reference);

        const data = verification.data || {};

        if (data.reference !== saved.reference) {
            throw new Error('Paystack reference does not match our records.');
        }

        if (
            !Number.isSafeInteger(Number(data.amount)) ||
            BigInt(data.amount) !== BigInt(saved.amount_kobo)
        ) {
            throw new Error('Paystack amount does not match the payout.');
        }

        if (
            String(data.currency || '').toUpperCase() !==
                saved.attempt_currency
        ) {
            throw new Error('Paystack currency does not match the payout.');
        }

        if (
            !data.recipient ||
            data.recipient.recipient_code !== saved.paystack_recipient_code
        ) {
            throw new Error('Paystack recipient does not match the approved bank account.');
        }

        const providerStatus = String(data.status || '').toLowerCase();

        if (!['pending', 'otp', 'success', 'failed', 'reversed'].includes(providerStatus)) {
            throw new Error(
                `Paystack returned an unsupported transfer status: ${providerStatus || 'unknown'}.`
            );
        }

        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        // Lock the attempt and payout to make settlement idempotent.
        const [lockedRows] = await connection.execute(
            `SELECT
                vpa.id AS attempt_id,
                vpa.reference,
                vpa.amount_kobo,
                vpa.currency,
                vpa.status AS attempt_status,
                vp.id AS payout_id,
                vp.vendor_id,
                vp.status AS payout_status
             FROM vendor_payout_attempts vpa
             INNER JOIN vendor_payouts vp
                ON vp.id = vpa.payout_id
             WHERE vpa.id = ?
               AND vp.id = ?
             FOR UPDATE`,
            [saved.attempt_id, payoutId]
        );

        if (!lockedRows.length) {
            throw new Error('Transfer attempt changed or no longer exists.');
        }

        const current = lockedRows[0];

        if (
            current.reference !== saved.reference ||
            String(current.amount_kobo) !== String(saved.amount_kobo) ||
            current.currency !== saved.attempt_currency
        ) {
            throw new Error('Saved transfer details changed during verification.');
        }

        // Load and lock every earning attached to this payout.
        const [earnings] = await connection.execute(
            `SELECT
                vpi.id AS payout_item_id,
                vpi.amount,
                voi.id AS earning_id,
                voi.vendor_id AS earning_vendor_id,
                voi.vendor_amount,
                voi.earnings_status,
                voi.fulfillment_status,
                EXISTS (
                    SELECT 1
                    FROM order_items oi
                    INNER JOIN payments p
                        ON p.order_id = oi.order_id
                        AND p.payment_status = 'success'
                    WHERE oi.id = voi.order_item_id
                      AND oi.order_id = voi.order_id
                ) AS payment_confirmed
             FROM vendor_payout_items vpi
             LEFT JOIN vendor_order_items voi
                ON voi.id = vpi.vendor_order_item_id
                AND voi.vendor_id = ?
             WHERE vpi.payout_id = ?
             ORDER BY vpi.id
             FOR UPDATE`,
            [current.vendor_id, payoutId]
        );

        if (!earnings.length) {
            throw new Error('No payout items were found.');
        }

        // Every payout item must resolve to an earning owned by this vendor.
        for (const earning of earnings) {
            if (
                earning.earning_id == null ||
                earning.earning_vendor_id == null
            ) {
                throw new Error(
                    'A payout item has a missing or cross-vendor earning link. Manual review is required.'
                );
            }
        }

        let linkedTotal = 0n;

        for (const earning of earnings) {
            if (
                decimalToKobo(earning.amount) !==
                decimalToKobo(earning.vendor_amount)
            ) {
                throw new Error('A linked payout item amount does not match its earning.');
            }

            linkedTotal += BigInt(decimalToKobo(earning.amount));
        }

        if (linkedTotal !== BigInt(current.amount_kobo)) {
            throw new Error('Linked earnings do not match the verified transfer amount.');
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

// A reversed transfer is terminal. Repeated reversal verification
// is safe, but stale responses must not change its state.
if (
    current.payout_status === 'reversed' ||
    current.attempt_status === 'reversed'
) {
    if (
        providerStatus === 'reversed' &&
        current.payout_status === 'reversed' &&
        current.attempt_status === 'reversed' &&
        allAvailable
    ) {
        await connection.commit();

        return redirect(
            res,
            'Transfer reversal was already verified.',
            'notice'
        );
    }

    throw new Error(
        'This transfer is already reversed. A conflicting provider response requires manual review.'
    );
}

// A delayed pending response must not downgrade a confirmed failure.
if (
    providerStatus === 'pending' &&
    (
        current.payout_status === 'failed' ||
        current.attempt_status === 'failed'
    )
) {
    throw new Error(
        'A pending response cannot downgrade a previously confirmed failure.'
    );
}

const transferCode = data.transfer_code || null;

// Never accept a different transfer code for an existing attempt.
if (
    saved.transfer_code &&
    transferCode &&
    saved.transfer_code !== transferCode
) {
    throw new Error(
        'Paystack transfer code does not match the saved attempt.'
    );
}
        if (providerStatus === 'otp') {
            const otpAllowedStates = [
                'initiating',
                'pending',
                'otp',
                'success_unverified',
                'unknown'
            ];

            if (
                current.payout_status !== 'processing' ||
                !otpAllowedStates.includes(current.attempt_status)
            ) {
                throw new Error(
                    'OTP response conflicts with the saved payout state. Manual review is required.'
                );
            }

            await connection.execute(
                `UPDATE vendor_payouts
                 SET status = 'processing',
                     transfer_code = COALESCE(?, transfer_code)
                 WHERE id = ?`,
                [transferCode, payoutId]
            );

            await connection.execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'otp',
                     transfer_code = COALESCE(?, transfer_code),
                     provider_message = ?,
                     completed_at = NULL
                 WHERE id = ?`,
                [
                    transferCode,
                    'Paystack verification confirms that an OTP is still required.',
                    current.attempt_id
                ]
            );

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
                 ) VALUES (?, ?, 'admin', 'payout_transfer_otp_required',
                    'vendor_payout', ?, ?, ?)`,
                [
                    current.vendor_id,
                    req.admin.id,
                    String(payoutId),
                    JSON.stringify({
                        attempt_id: current.attempt_id,
                        reference: current.reference,
                        provider_status: 'otp'
                    }),
                    req.ip
                ]
            );

            await connection.commit();

            return redirect(
                res,
                'Paystack confirms that this existing transfer still requires OTP. You may submit the OTP below.',
                'notice'
            );
        }

        const acceptedAttemptStates = [
            'initiating',
            'pending',
            'otp',
            'finalizing',
            'success_unverified',
            'unknown'
        ];

        const alreadySettled =
            current.payout_status === 'success' &&
            current.attempt_status === 'success' &&
            allPaid;

        const alreadyFailed =
            current.payout_status === 'failed' &&
            current.attempt_status === 'failed' &&
            allHeldAndEligible;

        if (
            providerStatus === 'success' &&
            !alreadySettled &&
            (
                current.payout_status !== 'processing' ||
                !acceptedAttemptStates.includes(current.attempt_status)
            )
        ) {
            throw new Error('Success response conflicts with the saved payout or attempt state. Manual review required.');
        }

        if (
            providerStatus === 'failed' &&
            !alreadyFailed &&
            (
                current.payout_status !== 'processing' ||
                !acceptedAttemptStates.includes(current.attempt_status)
            )
        ) {
            throw new Error('Failure response conflicts with the saved payout or attempt state. Manual review required.');
        }

        if (
            providerStatus === 'pending' &&
            (
                current.payout_status !== 'processing' ||
                !acceptedAttemptStates.includes(current.attempt_status)
            )
        ) {
            throw new Error('Pending response conflicts with the saved payout or attempt state. Manual review required.');
        }

        if (
            providerStatus === 'reversed' &&
            (
                !['processing', 'success', 'failed'].includes(current.payout_status) ||
                current.attempt_status === 'cancelled'
            )
        ) {
            throw new Error('Reversal response conflicts with the saved payout or attempt state. Manual review required.');
        }

        if (providerStatus === 'failed' && alreadyFailed) {
            await connection.commit();
            return redirect(
                res,
                'Transfer failure is already verified. Earnings remain held.',
                'notice'
            );
        }

        if (providerStatus === 'success') {
            if (alreadySettled) {
                await connection.commit();
                return redirect(
                    res,
                    'Transfer is already verified and settled.',
                    'notice'
                );
            }

            if (!allHeldAndEligible) {
                throw new Error(
                    'Not all linked earnings remain held and eligible. Manual review is required.'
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
                [payoutId, current.vendor_id]
            );

            await connection.execute(
                `UPDATE vendor_payouts
                 SET status = 'success',
                     transfer_code = COALESCE(?, transfer_code),
                     processed_at = NOW()
                 WHERE id = ?`,
                [transferCode, payoutId]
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
                    'Independently verified successful with Paystack.',
                    current.attempt_id
                ]
            );

        } else if (providerStatus === 'reversed') {
            if (
                !allHeldAndEligible &&
                !allPaid
            ) {
                throw new Error(
                    'Earnings are not in a consistent state for reversal. Manual review is required.'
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
                [payoutId, current.vendor_id]
            );

            await connection.execute(
                `UPDATE vendor_payouts
                 SET status = 'reversed',
                     transfer_code = COALESCE(?, transfer_code)
                 WHERE id = ?`,
                [transferCode, payoutId]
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
                    'Paystack independently confirmed transfer reversal.',
                    current.attempt_id
                ]
            );

        } else if (providerStatus === 'failed') {
            if (current.payout_status === 'success' || allPaid) {
                throw new Error(
                    'A failed response cannot downgrade an already settled payout.'
                );
            }

            // Keep earnings held until an explicit retry/release policy is implemented.
            await connection.execute(
                `UPDATE vendor_payouts
                 SET status = 'failed',
                     transfer_code = COALESCE(?, transfer_code)
                 WHERE id = ?`,
                [transferCode, payoutId]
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
                    'Paystack independently confirmed transfer failure. Earnings remain held.',
                    current.attempt_id
                ]
            );

        } else {
            // Pending means no settlement. Preserve held earnings.
            if (current.payout_status === 'success' || allPaid) {
                throw new Error(
                    'A pending response cannot downgrade an already settled payout.'
                );
            }

            await connection.execute(
                `UPDATE vendor_payouts
                 SET status = 'processing',
                     transfer_code = COALESCE(?, transfer_code)
                 WHERE id = ?`,
                [transferCode, payoutId]
            );

            await connection.execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'pending',
                     transfer_code = COALESCE(?, transfer_code),
                     provider_message = ?
                 WHERE id = ?`,
                [
                    transferCode,
                    'Paystack verification reports transfer pending.',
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
             ) VALUES (?, ?, 'admin', ?, 'vendor_payout', ?, ?, ?)`,
            [
                current.vendor_id,
                req.admin.id,
                `payout_transfer_verified_${providerStatus}`,
                String(payoutId),
                JSON.stringify({
                    attempt_id: current.attempt_id,
                    reference: current.reference,
                    amount_kobo: String(current.amount_kobo),
                    provider_status: providerStatus
                }),
                req.ip
            ]
        );

        await connection.commit();

        return redirect(
            res,
            providerStatus === 'success'
                ? 'Paystack success independently verified. Vendor earnings have been marked paid.'
                : `Paystack transfer verified: ${providerStatus}.`,
            'notice'
        );

    } catch (error) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Vendor transfer verification error:', error.message);

        return redirect(res, safeMessage(error));

    } finally {
        if (connection) connection.release();
    }
};

/**
 * Finalize an existing Paystack transfer requiring OTP.
 * OTP is never persisted or included in audit details.
 * Settlement still requires independent transfer verification.
 */
exports.finalizeTransfer = async (req, res) => {
    const payoutId = Number(req.params.id);
    const otp = String(req.body?.otp || '').trim();

    if (!Number.isSafeInteger(payoutId) || payoutId <= 0) {
        return redirect(res, 'Invalid payout ID.');
    }

    if (!/^\d{4,8}$/.test(otp)) {
        return redirect(res, 'Enter a valid numeric OTP.');
    }

    if (process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED !== 'true') {
        return redirect(
            res,
            'Vendor transfers are currently disabled. No OTP was submitted.'
        );
    }

    let connection;

    try {
        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        const [payoutRows] = await connection.execute(
            `SELECT id, status
             FROM vendor_payouts
             WHERE id = ?
             FOR UPDATE`,
            [payoutId]
        );

        if (!payoutRows.length || payoutRows[0].status !== 'processing') {
            throw new Error('Only a processing payout can be finalized.');
        }

        const [attemptRows] = await connection.execute(
            `SELECT
                vpa.id AS attempt_id,
                vpa.reference,
                vpa.transfer_code,
                vpa.amount_kobo,
                vpa.currency,
                vpa.status AS attempt_status,
                vp.vendor_id,
                v.status AS vendor_status,
                vba.verification_status,
                vba.is_primary,
                vba.paystack_recipient_code
             FROM vendor_payout_attempts vpa
             INNER JOIN vendor_payouts vp
                ON vp.id = vpa.payout_id
             INNER JOIN vendors v
                ON v.id = vp.vendor_id
             INNER JOIN vendor_bank_accounts vba
                ON vba.id = vp.bank_account_id
                AND vba.vendor_id = vp.vendor_id
             WHERE vpa.payout_id = ?
             ORDER BY vpa.attempt_number DESC
             LIMIT 1
             FOR UPDATE`,
            [payoutId]
        );

        if (!attemptRows.length) {
            throw new Error('No transfer attempt exists for this payout.');
        }

        const attempt = attemptRows[0];

        if (attempt.attempt_status !== 'otp') {
            throw new Error(
                'This transfer is not awaiting OTP. Verify its status with Paystack before proceeding.'
            );
        }

        if (!attempt.transfer_code) {
            throw new Error('The saved transfer code is missing.');
        }

        if (
            attempt.vendor_status !== 'approved' ||
            attempt.verification_status !== 'verified' ||
            Number(attempt.is_primary) !== 1 ||
            !attempt.paystack_recipient_code
        ) {
            throw new Error('The vendor or approved bank account is no longer eligible.');
        }

        const [claim] = await connection.execute(
            `UPDATE vendor_payout_attempts
             SET status = 'finalizing',
                 provider_message = ?
             WHERE id = ?
               AND status = 'otp'`,
            [
                'OTP finalization submitted; awaiting Paystack response.',
                attempt.attempt_id
            ]
        );

        if (claim.affectedRows !== 1) {
            throw new Error(
                'This OTP attempt is already being processed. Refresh and verify its status.'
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
             ) VALUES (?, ?, 'admin', 'payout_transfer_otp_finalization_started',
                'vendor_payout', ?, ?, ?)`,
            [
                attempt.vendor_id,
                req.admin.id,
                String(payoutId),
                JSON.stringify({
                    attempt_id: attempt.attempt_id,
                    reference: attempt.reference
                }),
                req.ip
            ]
        );

        await connection.commit();
        connection.release();
        connection = null;

        let providerResult;

        try {
            providerResult = await paystackTransfer.finalizeTransfer({
                transferCode: attempt.transfer_code,
                otp
            });
        } catch (error) {
            await db.promise().execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'unknown',
                     provider_message = ?
                 WHERE id = ?
                   AND status = 'finalizing'`,
                [
                    'OTP finalization response was uncertain. Verify directly with Paystack before another submission.',
                    attempt.attempt_id
                ]
            );

            console.error(
                'Paystack OTP finalization requires reconciliation:',
                safeMessage(error)
            );

            return redirect(
                res,
                'Paystack OTP finalization could not be confirmed. The attempt is marked unknown. Verify its status with Paystack before submitting another OTP.'
            );
        }

        const data = providerResult.data || {};
        const providerStatus = String(data.status || '').toLowerCase();

        if (
            data.transfer_code &&
            data.transfer_code !== attempt.transfer_code
        ) {
            await db.promise().execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'unknown',
                     provider_message = ?
                 WHERE id = ?
                   AND status = 'finalizing'`,
                [
                    'Paystack returned a transfer code mismatch. Manual reconciliation required.',
                    attempt.attempt_id
                ]
            );

            return redirect(
                res,
                'Paystack returned a different transfer code. Manual reconciliation is required.'
            );
        }

        const nextStatus = {
            pending: 'pending',
            success: 'success_unverified',
            otp: 'otp'
        }[providerStatus];

        if (!nextStatus) {
            await db.promise().execute(
                `UPDATE vendor_payout_attempts
                 SET status = 'unknown',
                     provider_message = ?
                 WHERE id = ?
                   AND status = 'finalizing'`,
                [
                    'Unexpected finalization response. Independent reconciliation required.',
                    attempt.attempt_id
                ]
            );

            return redirect(
                res,
                'Unexpected Paystack finalization response. Verify the transfer independently.'
            );
        }

        const auditConnection = await db.promise().getConnection();

        try {
            await auditConnection.beginTransaction();

            const [updated] = await auditConnection.execute(
                `UPDATE vendor_payout_attempts
                 SET status = ?,
                     provider_message = ?
                 WHERE id = ?
                   AND status = 'finalizing'`,
                [
                    nextStatus,
                    String(providerResult.message || 'Paystack OTP finalization response received.').slice(0, 500),
                    attempt.attempt_id
                ]
            );

            if (updated.affectedRows !== 1) {
                await auditConnection.rollback();

                return redirect(
                    res,
                    'The transfer state changed while Paystack was responding. Verify the latest status; no settlement was performed by this response.'
                );
            }

            await auditConnection.execute(
                `INSERT INTO vendor_audit_logs (
                    vendor_id,
                    actor_user_id,
                    actor_role,
                    action,
                    entity_type,
                    entity_id,
                    details,
                    ip_address
                 ) VALUES (?, ?, 'admin', ?, 'vendor_payout', ?, ?, ?)`,
                [
                    attempt.vendor_id,
                    req.admin.id,
                    'payout_transfer_otp_finalization_response',
                    String(payoutId),
                    JSON.stringify({
                        attempt_id: attempt.attempt_id,
                        reference: attempt.reference,
                        provider_status: providerStatus,
                        saved_status: nextStatus
                    }),
                    req.ip
                ]
            );

            await auditConnection.commit();

        } catch (auditError) {
            await auditConnection.rollback().catch(() => {});
            throw auditError;

        } finally {
            auditConnection.release();
        }

        return redirect(
            res,
            nextStatus === 'success_unverified'
                ? 'Paystack accepted the OTP finalization response. Independently verify the transfer before marking earnings paid.'
                : nextStatus === 'otp'
                    ? 'Paystack still requires OTP. Verify the transfer status before another submission.'
                    : 'Paystack reports the transfer pending. Verify its status before settlement.',
            'notice'
        );

    } catch (error) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }

        console.error(
            'Vendor transfer OTP handler error:',
            safeMessage(error)
        );

        return redirect(res, safeMessage(error));

    } finally {
        if (connection) connection.release();
    }
};

/**
 * Release earnings after independently confirming a failed Paystack transfer.
 * Original payout and transfer attempt remain unchanged.
 */
exports.releaseFailedTransferEarnings = async (req, res) => {
    const payoutId = Number(req.params.id);
    const reason = String(req.body.reason || '').trim();

    if (!Number.isSafeInteger(payoutId) || payoutId <= 0) {
        return redirect(res, 'Invalid payout ID.');
    }

    if (reason.length < 10 || reason.length > 500) {
        return redirect(res, 'Provide a reason between 10 and 500 characters.');
    }

    let connection;
    let transactionStarted = false;

    try {
        // Only a payout with exactly one recorded attempt is eligible.
        const [rows] = await db.promise().execute(
            `SELECT
                vpa.id AS attempt_id,
                vpa.reference,
                vpa.transfer_code,
                vpa.amount_kobo,
                vpa.currency AS attempt_currency,
                vpa.status AS attempt_status,
                vp.id AS payout_id,
                vp.vendor_id,
                vp.bank_account_id,
                vp.amount AS payout_amount,
                vp.currency AS payout_currency,
                vp.status AS payout_status,
                vba.paystack_recipient_code
             FROM vendor_payouts vp
             INNER JOIN vendor_bank_accounts vba
                ON vba.id = vp.bank_account_id
                AND vba.vendor_id = vp.vendor_id
             INNER JOIN vendor_payout_attempts vpa
                ON vpa.payout_id = vp.id
             WHERE vp.id = ?
             ORDER BY vpa.attempt_number DESC`,
            [payoutId]
        );

        if (rows.length !== 1) {
            throw new Error(
                'Recovery requires exactly one recorded transfer attempt. Manual review is required.'
            );
        }

        const saved = rows[0];

        if (
            saved.payout_status !== 'failed' ||
            saved.attempt_status !== 'failed'
        ) {
            throw new Error(
                'Both the payout and its transfer attempt must already be marked failed.'
            );
        }

        if (
            !saved.transfer_code ||
            !saved.paystack_recipient_code ||
            saved.attempt_currency !== 'NGN' ||
            saved.payout_currency !== 'NGN'
        ) {
            throw new Error('Saved transfer details are incomplete or unsupported.');
        }

        // Independently verify the original transfer with Paystack.
        const verification =
            await paystackTransfer.verifyTransfer(saved.reference);

        const data = verification.data || {};

        if (data.reference !== saved.reference) {
            throw new Error('Paystack reference does not match our records.');
        }

        if (
            !Number.isSafeInteger(Number(data.amount)) ||
            BigInt(data.amount) !== BigInt(saved.amount_kobo)
        ) {
            throw new Error('Paystack amount does not match the saved transfer.');
        }

        if (
            String(data.currency || '').toUpperCase() !==
            saved.attempt_currency
        ) {
            throw new Error('Paystack currency does not match the saved transfer.');
        }

        if (
            !data.recipient ||
            data.recipient.recipient_code !== saved.paystack_recipient_code
        ) {
            throw new Error('Paystack recipient does not match the approved bank account.');
        }

        if (
            String(data.status || '').toLowerCase() !== 'failed'
        ) {
            throw new Error(
                'Paystack has not independently confirmed failure. Earnings remain held.'
            );
        }

        if (data.transfer_code !== saved.transfer_code) {
            throw new Error('Paystack transfer code does not match the saved attempt.');
        }

        connection = await db.promise().getConnection();
        await connection.beginTransaction();
        transactionStarted = true;

        // Lock payout first, then all attempts, to prevent concurrent recovery.
        const [lockedPayouts] = await connection.execute(
            `SELECT id, vendor_id, bank_account_id, amount, currency, status
             FROM vendor_payouts
             WHERE id = ?
             FOR UPDATE`,
            [payoutId]
        );

        if (!lockedPayouts.length) {
            throw new Error('Payout no longer exists.');
        }

        const current = lockedPayouts[0];

        if (
            String(current.vendor_id) !== String(saved.vendor_id) ||
            String(current.bank_account_id) !== String(saved.bank_account_id) ||
            current.status !== 'failed' ||
            current.currency !== 'NGN' ||
            decimalToKobo(current.amount) !== BigInt(saved.amount_kobo)
        ) {
            throw new Error('Payout changed during verification. Manual review is required.');
        }

        const [attempts] = await connection.execute(
            `SELECT id, reference, transfer_code, amount_kobo,
                    currency, status, attempt_number
             FROM vendor_payout_attempts
             WHERE payout_id = ?
             ORDER BY attempt_number DESC
             FOR UPDATE`,
            [payoutId]
        );

        if (
            attempts.length !== 1 ||
            String(attempts[0].id) !== String(saved.attempt_id) ||
            attempts[0].reference !== saved.reference ||
            attempts[0].transfer_code !== saved.transfer_code ||
            String(attempts[0].amount_kobo) !== String(saved.amount_kobo) ||
            attempts[0].currency !== saved.attempt_currency ||
            attempts[0].status !== 'failed'
        ) {
            throw new Error('Transfer attempt changed during verification.');
        }

        const [items] = await connection.execute(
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
                    INNER JOIN payments p
                        ON p.order_id = oi.order_id
                        AND p.payment_status = 'success'
                    WHERE oi.id = voi.order_item_id
                      AND oi.order_id = voi.order_id
                ) AS payment_confirmed
             FROM vendor_payout_items vpi
             LEFT JOIN vendor_order_items voi
                ON voi.id = vpi.vendor_order_item_id
                AND voi.vendor_id = ?
             WHERE vpi.payout_id = ?
             ORDER BY vpi.id
             FOR UPDATE`,
            [current.vendor_id, payoutId]
        );

        if (!items.length) {
            throw new Error('No linked payout earnings were found.');
        }

        let total = 0n;
        const earningIds = new Set();

        for (const item of items) {
            if (
                item.earning_id == null ||
                item.earning_vendor_id == null
            ) {
                throw new Error('A missing or cross-vendor earning link was found.');
            }

            const earningId = String(item.earning_id);

            if (earningIds.has(earningId)) {
                throw new Error('Duplicate earning links were found.');
            }

            earningIds.add(earningId);

            if (
                item.earnings_status !== 'held' ||
                item.fulfillment_status !== 'delivered' ||
                Number(item.payment_confirmed) !== 1
            ) {
                throw new Error(
                    'Every earning must remain held, delivered and backed by successful payment.'
                );
            }

            const itemAmount = decimalToKobo(item.payout_item_amount);

            if (itemAmount !== decimalToKobo(item.vendor_amount)) {
                throw new Error('A payout item amount does not match its earning.');
            }

            total += itemAmount;
        }

        if (
            total !== BigInt(saved.amount_kobo) ||
            total !== decimalToKobo(current.amount)
        ) {
            throw new Error('Linked earnings do not match the verified payout amount.');
        }

        const [released] = await connection.execute(
            `UPDATE vendor_order_items voi
             INNER JOIN vendor_payout_items vpi
                ON vpi.vendor_order_item_id = voi.id
             SET voi.earnings_status = 'available'
             WHERE vpi.payout_id = ?
               AND voi.vendor_id = ?
               AND voi.earnings_status = 'held'`,
            [payoutId, current.vendor_id]
        );

        if (released.affectedRows !== items.length) {
            throw new Error('Not all linked earnings could be released.');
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
            ) VALUES (?, ?, 'admin',
                'payout_failed_earnings_released',
                'vendor_payout', ?, ?, ?)`,
            [
                current.vendor_id,
                req.admin.id,
                String(payoutId),
                JSON.stringify({
                    attempt_id: saved.attempt_id,
                    reference: saved.reference,
                    amount_kobo: String(saved.amount_kobo),
                    provider_status: 'failed',
                    released_earning_count: items.length,
                    reason
                }),
                req.ip || null
            ]
        );

        await connection.commit();
        transactionStarted = false;

        return redirect(
            res,
            'Paystack-confirmed failure. Earnings released to available. The original payout remains failed; the vendor must submit a new request.',
            'notice'
        );

    } catch (error) {
        if (transactionStarted && connection) {
            await connection.rollback().catch(() => {});
        }

        console.error(
            'Failed payout earnings recovery error:',
            safeMessage(error)
        );

        return redirect(res, safeMessage(error));

    } finally {
        if (connection) connection.release();
    }
};
