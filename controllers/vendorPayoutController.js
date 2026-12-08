'use strict';

const crypto = require('crypto');
const db = require('../models/database');

function decimalToKobo(value) {
    const amount = String(value);

    if (!/^\d+(\.\d{1,2})?$/.test(amount)) {
        throw new Error('Invalid earnings amount.');
    }

    const [whole, fraction = ''] = amount.split('.');
    return (BigInt(whole) * 100n) +
        BigInt(fraction.padEnd(2, '0'));
}

function formatNaira(kobo) {
    const whole = kobo / 100n;
    const fraction = String(kobo % 100n).padStart(2, '0');
    return `${whole}.${fraction}`;
}

function getMinimumPayoutKobo() {
    const configured = process.env.VENDOR_MIN_PAYOUT_NGN || '1000';

    if (!/^\d+(\.\d{1,2})?$/.test(configured)) {
        return 100000n;
    }

    return decimalToKobo(configured);
}

function eligibleEarningsSql(lockRows = false) {
    return `
        SELECT
            voi.id,
            voi.order_id,
            voi.order_item_id,
            voi.product_name,
            voi.quantity,
            voi.vendor_amount
        FROM vendor_order_items voi
        WHERE voi.vendor_id = ?
          AND voi.earnings_status = 'available'
          AND voi.fulfillment_status = 'delivered'
          AND EXISTS (
              SELECT 1
              FROM order_items oi
              INNER JOIN orders o
                  ON o.id = oi.order_id
              INNER JOIN payments p
                  ON p.order_id = o.id
                 AND p.payment_status = 'success'
              WHERE oi.id = voi.order_item_id
                AND o.id = voi.order_id
          )
        ORDER BY voi.id
        ${lockRows ? 'FOR UPDATE' : ''}
    `;
}

exports.payouts = async (req, res) => {
    try {
        const [earnings] = await db.promise().execute(
            eligibleEarningsSql(),
            [req.vendor.id]
        );

        let availableKobo = 0n;

        for (const earning of earnings) {
            availableKobo += decimalToKobo(earning.vendor_amount);
        }

        const [payouts] = await db.promise().execute(
            `SELECT
                vp.id,
                vp.payout_reference,
                vp.amount,
                vp.currency,
                vp.status,
                vp.requested_at,
                vp.approved_at,
                vp.processed_at,
                vp.failure_reason,
                vba.bank_name,
                vba.account_name,
                vba.account_last4
             FROM vendor_payouts vp
             INNER JOIN vendor_bank_accounts vba
                ON vba.id = vp.bank_account_id
             WHERE vp.vendor_id = ?
             ORDER BY vp.id DESC
             LIMIT 50`,
            [req.vendor.id]
        );

        const [attempts] = await db.promise().execute(
            `SELECT
                a.payout_id,
                a.attempt_number,
                a.status,
                a.initiated_at,
                a.completed_at
             FROM vendor_payout_attempts a
             INNER JOIN vendor_payouts vp
                ON vp.id = a.payout_id
             WHERE vp.vendor_id = ?
             ORDER BY a.id DESC`,
            [req.vendor.id]
        );



        const [bankAccounts] = await db.promise().execute(
    `SELECT id
     FROM vendor_bank_accounts
     WHERE vendor_id = ?
       AND is_primary = 1
       AND verification_status = 'verified'
       AND paystack_recipient_code IS NOT NULL
       AND paystack_recipient_code <> ''
     LIMIT 1`,
    [req.vendor.id]
);

const hasPayoutAccount = bankAccounts.length > 0;

        const minimumKobo = getMinimumPayoutKobo();

        return res.render('vendor/payouts', {
            vendor: req.vendor,
            availableBalance: formatNaira(availableKobo),
            minimumPayout: formatNaira(minimumKobo),
            canRequestPayout:
    availableKobo >= minimumKobo && hasPayoutAccount,
hasPayoutAccount,
            payouts,
            attempts,
            notice: req.query.status === 'requested'
                ? 'Your payout request has been submitted for admin review.'
                : null,
            error: req.query.error || null
        });

    } catch (error) {
        console.error('Vendor payout page error:', error);

        return res.status(500).send(
            'Unable to load your payout information.'
        );
    }
};

exports.requestPayout = async (req, res) => {
    let connection;
    let transactionStarted = false;

    try {
        connection = await db.promise().getConnection();

        await connection.beginTransaction();
        transactionStarted = true;

        // Lock the vendor record and verify eligibility.
        const [vendors] = await connection.execute(
            `SELECT id
             FROM vendors
             WHERE id = ?
               AND status = 'approved'
             FOR UPDATE`,
            [req.vendor.id]
        );

        if (!vendors.length) {
            throw new Error('Your vendor account is not approved for payouts.');
        }

        // A payout can only go to an approved, primary Paystack recipient.
        const [accounts] = await connection.execute(
            `SELECT
                id,
                bank_name,
                account_last4,
                paystack_recipient_code
             FROM vendor_bank_accounts
             WHERE vendor_id = ?
               AND is_primary = 1
               AND verification_status = 'verified'
               AND paystack_recipient_code IS NOT NULL
               AND paystack_recipient_code <> ''
             LIMIT 1
             FOR UPDATE`,
            [req.vendor.id]
        );

        if (!accounts.length) {
            throw new Error(
                'You need an approved primary bank account with a Paystack recipient before requesting a payout.'
            );
        }

        // Lock all eligible earnings so they cannot enter another payout.
        const [earnings] = await connection.execute(
            eligibleEarningsSql(true),
            [req.vendor.id]
        );

        let totalKobo = 0n;

        for (const earning of earnings) {
            totalKobo += decimalToKobo(earning.vendor_amount);
        }

        if (!earnings.length || totalKobo <= 0n) {
            throw new Error('You have no available earnings to withdraw.');
        }

        if (totalKobo < getMinimumPayoutKobo()) {
            throw new Error(
                `Your available balance is below the minimum payout of NGN ${formatNaira(getMinimumPayoutKobo())}.`
            );
        }

        const payoutReference = `CCP-${crypto.randomUUID()}`;
        const amount = formatNaira(totalKobo);

        const [payoutResult] = await connection.execute(
            `INSERT INTO vendor_payouts (
                vendor_id,
                bank_account_id,
                payout_reference,
                amount,
                currency,
                status
            ) VALUES (?, ?, ?, ?, 'NGN', 'pending')`,
            [
                req.vendor.id,
                accounts[0].id,
                payoutReference,
                amount
            ]
        );

        const payoutId = payoutResult.insertId;

        // Attach each earning to this payout and move it to held.
        for (const earning of earnings) {
            const earningKobo = decimalToKobo(earning.vendor_amount);

            await connection.execute(
                `INSERT INTO vendor_payout_items (
                    payout_id,
                    vendor_order_item_id,
                    amount
                ) VALUES (?, ?, ?)`,
                [
                    payoutId,
                    earning.id,
                    formatNaira(earningKobo)
                ]
            );

            const [updated] = await connection.execute(
                `UPDATE vendor_order_items
                 SET earnings_status = 'held'
                 WHERE id = ?
                   AND vendor_id = ?
                   AND earnings_status = 'available'
                   AND fulfillment_status = 'delivered'`,
                [earning.id, req.vendor.id]
            );

            if (updated.affectedRows !== 1) {
                throw new Error(
                    'An earning changed while the payout was being prepared. Please try again.'
                );
            }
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
            ) VALUES (?, ?, 'vendor', 'payout_requested',
                'vendor_payout', ?, ?, ?)`,
            [
                req.vendor.id,
                req.vendorUser.id,
                String(payoutId),
                JSON.stringify({
                    payout_reference: payoutReference,
                    amount,
                    currency: 'NGN',
                    bank_name: accounts[0].bank_name,
                    account_last4: accounts[0].account_last4,
                    earning_count: earnings.length,
                    status: 'pending'
                }),
                req.ip || null
            ]
        );

        await connection.commit();
        transactionStarted = false;

        return res.redirect('/vendor/payouts?status=requested');

    } catch (error) {
        if (transactionStarted && connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Vendor payout request error:', error.message);

        const message = error.message ||
            'Unable to submit your payout request.';

        return res.redirect(
            `/vendor/payouts?error=${encodeURIComponent(message)}`
        );

    } finally {
        if (connection) {
            connection.release();
        }
    }
};
