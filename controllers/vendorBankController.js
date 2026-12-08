
'use strict';

const db = require('../models/database');

const {
    encryptAccountNumber
} = require('../utils/vendorBankEncryption');

const PAYSTACK_BASE_URL = 'https://api.paystack.co';
const BANK_CACHE_DURATION = 10 * 60 * 1000;

let cachedBanks = null;
let banksCachedAt = 0;

function getPaystackSecretKey() {
    const key = process.env.PAYSTACK_SECRET_KEY;

    if (!key || !key.trim()) {
        throw new Error('Paystack secret key is not configured.');
    }

    return key.trim();
}

async function paystackRequest(path) {
    const response = await fetch(`${PAYSTACK_BASE_URL}${path}`, {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${getPaystackSecretKey()}`,
            Accept: 'application/json'
        },
        signal: AbortSignal.timeout(15000)
    });

    const result = await response.json().catch(() => null);

    if (!response.ok || !result || result.status !== true) {
        throw new Error(
            result?.message || 'Paystack request failed.'
        );
    }

    return result.data;
}

async function getNigerianBanks() {
    if (
        cachedBanks &&
        Date.now() - banksCachedAt < BANK_CACHE_DURATION
    ) {
        return cachedBanks;
    }

    const data = await paystackRequest(
        '/bank?country=nigeria&currency=NGN&perPage=100&page=1'
    );

    if (!Array.isArray(data)) {
        throw new Error('Invalid bank list received from Paystack.');
    }

    cachedBanks = data
        .filter(bank =>
            bank &&
            bank.name &&
            bank.code &&
            bank.active !== false &&
            bank.is_deleted !== true
        )
        .map(bank => ({
            name: String(bank.name),
            code: String(bank.code)
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

    banksCachedAt = Date.now();

    return cachedBanks;
}

function validAccountNumber(value) {
    const accountNumber = String(value || '').replace(/\s+/g, '');

    return /^[0-9]{10}$/.test(accountNumber)
        ? accountNumber
        : null;
}

async function resolvePaystackAccount(accountNumber, bankCode) {
    const query = new URLSearchParams({
        account_number: accountNumber,
        bank_code: bankCode
    });

    const data = await paystackRequest(
        `/bank/resolve?${query.toString()}`
    );

    const resolvedNumber = String(data.account_number || '');
    const accountName = String(data.account_name || '').trim();

    if (
        resolvedNumber !== accountNumber ||
        !accountName ||
        accountName.length > 255
    ) {
        throw new Error('Paystack could not verify this bank account.');
    }

    return {
        accountNumber: resolvedNumber,
        accountName
    };
}

exports.bankDetails = async (req, res) => {
    try {
        const [accounts] = await db.promise().execute(
            `SELECT
                id,
                bank_name,
                bank_code,
                account_name,
                account_last4,
                verification_status,
                rejection_reason,
                is_primary,
                created_at
             FROM vendor_bank_accounts
             WHERE vendor_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT 10`,
            [req.vendor.id]
        );

        return res.render('vendor/bank-details', {
            vendor: req.vendor,
            accounts,
            error: null,
            notice: req.query.status === 'submitted'
                ? 'Bank details submitted successfully and are awaiting admin review.'
                : null
        });

    } catch (error) {
        console.error('Vendor bank details page error:', error.message);

        return res.status(500).send(
            'Unable to load your bank details.'
        );
    }
};

// GET /vendor/bank-details/banks
exports.bankList = async (req, res) => {
    try {
        const banks = await getNigerianBanks();

        return res.json({
            success: true,
            banks
        });

    } catch (error) {
        console.error('Paystack bank list error:', error.message);

        return res.status(502).json({
            success: false,
            message: 'Unable to retrieve Nigerian banks right now. Please try again.'
        });
    }
};

// POST /vendor/bank-details/resolve
exports.resolveAccount = async (req, res) => {
    const accountNumber = validAccountNumber(req.body.account_number);
    const bankCode = String(req.body.bank_code || '').trim();

    if (!accountNumber || !bankCode || bankCode.length > 30) {
        return res.status(400).json({
            success: false,
            message: 'Select a bank and enter a valid 10-digit account number.'
        });
    }

    try {
        const banks = await getNigerianBanks();

        const selectedBank = banks.find(
            bank => bank.code === bankCode
        );

        if (!selectedBank) {
            return res.status(400).json({
                success: false,
                message: 'Please select a valid bank from the list.'
            });
        }

        const account = await resolvePaystackAccount(
            accountNumber,
            bankCode
        );

        return res.json({
            success: true,
            accountName: account.accountName,
            bankName: selectedBank.name
        });

    } catch (error) {
        console.error('Paystack account resolution error:', error.message);

        return res.status(422).json({
            success: false,
            message: 'Account verification failed. Check the bank and account number and try again.'
        });
    }
};

// POST /vendor/bank-details
exports.submitBankDetails = async (req, res) => {
    const accountNumber = validAccountNumber(req.body.account_number);
    const bankCode = String(req.body.bank_code || '').trim();
    const confirmed = req.body.account_confirmed === 'yes';

    if (!accountNumber || !bankCode || !confirmed) {
        return res.status(400).send(
            'Select a bank, verify the account number and confirm the returned account name.'
        );
    }

    let selectedBank;
    let resolvedAccount;

    try {
        const banks = await getNigerianBanks();

        selectedBank = banks.find(
            bank => bank.code === bankCode
        );

        if (!selectedBank) {
            return res.status(400).send(
                'Please select a valid Nigerian bank.'
            );
        }

        // Always verify again on the server before saving.
        resolvedAccount = await resolvePaystackAccount(
            accountNumber,
            bankCode
        );

    } catch (error) {
        console.error('Vendor bank verification error:', error.message);

        return res.status(422).send(
            'Paystack could not verify this account. Please check the details and try again.'
        );
    }

    let encrypted;

    try {
        encrypted = encryptAccountNumber(accountNumber);
    } catch (error) {
        console.error('Vendor bank encryption configuration error:', error.message);

        return res.status(500).send(
            'Unable to securely process your bank details.'
        );
    }

    let connection;
    let transactionStarted = false;

    try {
        connection = await db.promise().getConnection();

        await connection.beginTransaction();
        transactionStarted = true;

        const [vendors] = await connection.execute(
            `SELECT id
             FROM vendors
             WHERE id = ?
               AND status = 'approved'
             FOR UPDATE`,
            [req.vendor.id]
        );

        if (!vendors.length) {
            await connection.rollback();
            transactionStarted = false;

            return res.status(403).send(
                'Your vendor account is not eligible to submit bank details.'
            );
        }

        const [existing] = await connection.execute(
            `SELECT id
             FROM vendor_bank_accounts
             WHERE vendor_id = ?
               AND is_primary = 1
             LIMIT 1
             FOR UPDATE`,
            [req.vendor.id]
        );

        if (existing.length) {
            await connection.rollback();
            transactionStarted = false;

            return res.status(409).send(
                'You already have an active primary bank account. Contact the administrator if it needs to be changed.'
            );
        }

        const [result] = await connection.execute(
            `INSERT INTO vendor_bank_accounts (
                vendor_id,
                bank_name,
                bank_code,
                account_name,
                encrypted_account_number,
                encryption_iv,
                encryption_auth_tag,
                account_last4,
                verification_status,
                is_primary
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1)`,
            [
                req.vendor.id,
                selectedBank.name,
                selectedBank.code,
                resolvedAccount.accountName,
                encrypted.encryptedAccountNumber,
                encrypted.encryptionIv,
                encrypted.encryptionAuthTag,
                encrypted.accountLast4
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
            ) VALUES (?, ?, 'vendor', 'bank_details_submitted',
                'vendor_bank_account', ?, ?, ?)`,
            [
                req.vendor.id,
                req.vendorUser.id,
                String(result.insertId),
                JSON.stringify({
                    bank_name: selectedBank.name,
                    account_name: resolvedAccount.accountName,
                    account_last4: encrypted.accountLast4,
                    verification_status: 'pending',
                    provider: 'paystack'
                }),
                req.ip || null
            ]
        );

        await connection.commit();
        transactionStarted = false;

        return res.redirect('/vendor/bank-details?status=submitted');

    } catch (error) {
        if (transactionStarted && connection) {
            await connection.rollback().catch(() => {});
        }

        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).send(
                'An active primary bank account already exists for this vendor.'
            );
        }

        console.error('Vendor bank submission error:', error);

        return res.status(500).send(
            'Unable to submit your bank details.'
        );

    } finally {
        if (connection) {
            connection.release();
        }
    }
};
