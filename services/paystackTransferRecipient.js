'use strict';

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

function getSecretKey() {
    const key = process.env.PAYSTACK_SECRET_KEY;

    if (!key || !key.trim()) {
        throw new Error('Paystack secret key is not configured.');
    }

    return key.trim();
}

async function createTransferRecipient({
    accountName,
    accountNumber,
    bankCode
}) {
    if (
        !accountName ||
        !/^\d{10}$/.test(String(accountNumber)) ||
        !bankCode
    ) {
        throw new Error('Invalid bank recipient details.');
    }

    const response = await fetch(
        `${PAYSTACK_BASE_URL}/transferrecipient`,
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${getSecretKey()}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            body: JSON.stringify({
                type: 'nuban',
                name: accountName,
                account_number: String(accountNumber),
                bank_code: String(bankCode),
                currency: 'NGN'
            }),
            signal: AbortSignal.timeout(20000)
        }
    );

    const result = await response.json().catch(() => null);

    if (!response.ok || !result || result.status !== true) {
        throw new Error(
            result?.message || 'Unable to create Paystack transfer recipient.'
        );
    }

    const recipientCode = String(
        result.data?.recipient_code || ''
    ).trim();

    if (!/^RCP_[A-Za-z0-9]+$/.test(recipientCode)) {
        throw new Error('Paystack returned an invalid recipient code.');
    }

    return recipientCode;
}

module.exports = {
    createTransferRecipient
};