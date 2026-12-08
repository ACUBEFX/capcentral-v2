'use strict';

const crypto = require('crypto');

function getEncryptionKey() {
    const value = process.env.VENDOR_BANK_ENCRYPTION_KEY;

    if (!value || !/^[a-fA-F0-9]{64}$/.test(value)) {
        throw new Error(
            'VENDOR_BANK_ENCRYPTION_KEY must be configured as 64 hexadecimal characters.'
        );
    }

    return Buffer.from(value, 'hex');
}

function encryptAccountNumber(accountNumber) {
    const normalized = String(accountNumber || '').replace(/\s+/g, '');

    if (!/^\d{10}$/.test(normalized)) {
        throw new Error('Bank account number must contain exactly 10 digits.');
    }

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(
        'aes-256-gcm',
        getEncryptionKey(),
        iv
    );

    const encrypted = Buffer.concat([
        cipher.update(normalized, 'utf8'),
        cipher.final()
    ]);

    return {
        encryptedAccountNumber: encrypted,
        encryptionIv: iv,
        encryptionAuthTag: cipher.getAuthTag(),
        accountLast4: normalized.slice(-4)
    };
}

function decryptAccountNumber(encryptedAccountNumber, encryptionIv, encryptionAuthTag) {
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        getEncryptionKey(),
        Buffer.from(encryptionIv)
    );

    decipher.setAuthTag(Buffer.from(encryptionAuthTag));

    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(encryptedAccountNumber)),
        decipher.final()
    ]);

    return decrypted.toString('utf8');
}

module.exports = {
    encryptAccountNumber,
    decryptAccountNumber
};
