'use strict';

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

function getSecretKey() {
    const key = process.env.PAYSTACK_SECRET_KEY;

    if (!key || !key.trim()) {
        throw new Error('Paystack secret key is not configured.');
    }

    return key.trim();
}

function validateTransferInput({
    amountKobo,
    recipientCode,
    reference
}) {
    if (
        !Number.isSafeInteger(amountKobo) ||
        amountKobo <= 0
    ) {
        throw new Error('Invalid transfer amount.');
    }

    if (
        typeof recipientCode !== 'string' ||
        !/^RCP_[A-Za-z0-9]+$/.test(recipientCode)
    ) {
        throw new Error('Invalid Paystack recipient code.');
    }

    if (
        typeof reference !== 'string' ||
        !/^[a-z0-9_-]{16,50}$/.test(reference)
    ) {
        throw new Error('Invalid transfer reference.');
    }
}

async function paystackRequest(path, options = {}) {
    const response = await fetch(
        `${PAYSTACK_BASE_URL}${path}`,
        {
            ...options,
            headers: {
                Authorization: `Bearer ${getSecretKey()}`,
                Accept: 'application/json',
                ...(options.body
                    ? { 'Content-Type': 'application/json' }
                    : {}),
                ...options.headers
            },
            signal: AbortSignal.timeout(20000)
        }
    );

    const result = await response.json().catch(() => null);

    if (!response.ok || !result || result.status !== true) {
        const error = new Error(
            result?.message || 'Paystack request failed.'
        );

        error.httpStatus = response.status;
        error.providerResponse = result;
        throw error;
    }

    return result;
}

async function initiateTransfer({
    amountKobo,
    recipientCode,
    reference,
    reason
}) {
    validateTransferInput({
        amountKobo,
        recipientCode,
        reference
    });

    const result = await paystackRequest('/transfer', {
        method: 'POST',
        body: JSON.stringify({
            source: 'balance',
            amount: amountKobo,
            recipient: recipientCode,
            reference,
            currency: 'NGN',
            reason: String(reason || 'CapCentral vendor payout').slice(0, 100)
        })
    });

    const data = result.data || {};

    if (
        data.reference !== reference ||
        !['pending', 'success', 'otp'].includes(
            String(data.status || '').toLowerCase()
        )
    ) {
        throw new Error(
            'Paystack returned an unexpected transfer response. Reconcile this reference before retrying.'
        );
    }

    return {
        message: result.message,
        data
    };
}

async function finalizeTransfer({ transferCode, otp }) {
    if (
        typeof transferCode !== 'string' ||
        !/^TRF_[A-Za-z0-9]+$/.test(transferCode)
    ) {
        throw new Error('Invalid Paystack transfer code.');
    }

    if (
        typeof otp !== 'string' ||
        !/^\d{4,8}$/.test(otp)
    ) {
        throw new Error('Invalid transfer OTP.');
    }

    const result = await paystackRequest('/transfer/finalize_transfer', {
        method: 'POST',
        body: JSON.stringify({
            transfer_code: transferCode,
            otp
        })
    });

    const data = result.data || {};

    if (
        data.transfer_code &&
        data.transfer_code !== transferCode
    ) {
        throw new Error('Paystack returned a different transfer code.');
    }

    return {
        message: result.message,
        data
    };
}

async function verifyTransfer(reference) {
    if (
        typeof reference !== 'string' ||
        !/^[a-z0-9_-]{16,50}$/.test(reference)
    ) {
        throw new Error('Invalid transfer reference.');
    }

    const result = await paystackRequest(
        `/transfer/verify/${encodeURIComponent(reference)}`,
        { method: 'GET' }
    );

    const data = result.data || {};

    if (data.reference !== reference) {
        throw new Error('Paystack verification reference mismatch.');
    }

    return {
        message: result.message,
        data
    };
}

module.exports = {
    initiateTransfer,
    finalizeTransfer,
    verifyTransfer
};
