'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

let fixture;

const fakeDb = {
    promise() {
        return {
            execute: async (sql) => {
                if (sql.includes('FROM vendor_payout_attempts a')) {
                    return [[{ ...fixture.saved }]];
                }

                throw new Error(
                    `Unexpected pool query in webhook test: ${sql}`
                );
            },

            getConnection: async () => ({
                beginTransaction: async () => {
                    fixture.beginCount++;
                },

                execute: async (sql) => {
                    if (
                        sql.includes('FROM vendor_payout_attempts a') &&
                        sql.includes('FOR UPDATE')
                    ) {
                        return [[{ ...fixture.current }]];
                    }

                    if (sql.includes('FROM vendor_payout_items vpi')) {
                        return [
                            fixture.earnings.map(item => ({ ...item }))
                        ];
                    }

                    if (sql.includes('FROM vendor_audit_logs')) {
                        return [[...fixture.recoveryLogs]];
                    }

                    if (sql.includes('UPDATE vendor_order_items')) {
                        const status = sql.includes("SET voi.earnings_status = 'paid'")
                            ? 'paid'
                            : 'available';

                        fixture.earnings.forEach(item => {
                            if (
                                item.earnings_status === 'held' ||
                                (status === 'available' &&
                                 item.earnings_status === 'paid')
                            ) {
                                item.earnings_status = status;
                            }
                        });

                        return [{ affectedRows: fixture.earnings.length }];
                    }

                    if (sql.includes('UPDATE vendor_payouts')) {
                        fixture.current.payout_status =
                            sql.includes("SET status = 'success'")
                                ? 'success'
                                : sql.includes("SET status = 'failed'")
                                    ? 'failed'
                                    : 'reversed';

                        return [{ affectedRows: 1 }];
                    }

                    if (sql.includes('UPDATE vendor_payout_attempts')) {
                        fixture.current.attempt_status =
                            sql.includes("SET status = 'success'")
                                ? 'success'
                                : sql.includes("SET status = 'failed'")
                                    ? 'failed'
                                    : 'reversed';

                        return [{ affectedRows: 1 }];
                    }

                    if (sql.includes('INSERT INTO vendor_audit_logs')) {
                        fixture.auditInsertCount++;
                        return [{ insertId: fixture.auditInsertCount }];
                    }

                    throw new Error(
                        `Unexpected connection query in webhook test: ${sql}`
                    );
                },

                commit: async () => {
                    fixture.commitCount++;
                },

                rollback: async () => {
                    fixture.rollbackCount++;
                },

                release: () => {
                    fixture.releaseCount++;
                }
            })
        };
    }
};

const fakePaystack = {
    verifyTransfer: async () => ({
        data: { ...fixture.providerData }
    })
};

// Intercept only the two dependencies of the webhook module.
const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
    if (request === '../models/database') {
        return fakeDb;
    }

    if (request === './paystackTransfer') {
        return fakePaystack;
    }

    return originalLoad.call(this, request, parent, isMain);
};

let webhook;

try {
    webhook = require('../services/vendorTransferWebhook');
} finally {
    Module._load = originalLoad;
}

function makeFixture(options = {}) {
    const payoutStatus = options.payoutStatus || 'processing';
    const attemptStatus = options.attemptStatus || 'pending';
    const earningStatus = options.earningStatus || 'held';

    const saved = {
        attempt_id: 11,
        payout_id: 21,
        reference: 'ccp_12345678-1234-4234-8234-123456789012',
        transfer_code: 'TRF_test123456',
        amount_kobo: 585000,
        currency: 'NGN',
        attempt_status: attemptStatus,
        vendor_id: 2,
        payout_status: payoutStatus,
        payout_amount: '5850.00',
        paystack_recipient_code: 'RCP_test123456'
    };

    const current = {
        ...saved
    };

    const earnings = [{
        payout_item_id: 31,
        payout_item_amount: '5850.00',
        earning_id: 41,
        earning_vendor_id: 2,
        vendor_amount: '5850.00',
        earnings_status: earningStatus,
        fulfillment_status: 'delivered',
        payment_confirmed: 1
    }];

    const status = options.providerStatus || 'success';

    fixture = {
        saved,
        current,
        earnings,
        recoveryLogs: options.recoveryLog ? [{ id: 99 }] : [],
        providerData: {
            reference: saved.reference,
            status,
            amount: 585000,
            currency: 'NGN',
            transfer_code: saved.transfer_code,
            recipient: {
                recipient_code: saved.paystack_recipient_code
            }
        },
        beginCount: 0,
        commitCount: 0,
        rollbackCount: 0,
        releaseCount: 0,
        auditInsertCount: 0
    };
}

function makeEvent(name) {
    return {
        event: name,
        data: {
            reference: fixture.saved.reference,
            transfer_code: fixture.saved.transfer_code
        }
    };
}

test('verified success marks earnings paid and records the payout', async () => {
    makeFixture({ providerStatus: 'success' });

    const result = await webhook.processTransferEvent(
        makeEvent('transfer.success')
    );

    assert.equal(result.duplicate, false);
    assert.equal(result.status, 'success');
    assert.equal(result.payoutId, 21);
    assert.equal(fixture.earnings[0].earnings_status, 'paid');
    assert.equal(fixture.current.payout_status, 'success');
    assert.equal(fixture.current.attempt_status, 'success');
    assert.equal(fixture.auditInsertCount, 1);
    assert.equal(fixture.commitCount, 1);
    assert.equal(fixture.rollbackCount, 0);
    assert.equal(fixture.releaseCount, 1);
});

test('verified failure keeps earnings held and marks the payout failed', async () => {
    makeFixture({ providerStatus: 'failed' });

    const result = await webhook.processTransferEvent(
        makeEvent('transfer.failed')
    );

    assert.equal(result.duplicate, false);
    assert.equal(result.status, 'failed');
    assert.equal(fixture.earnings[0].earnings_status, 'held');
    assert.equal(fixture.current.payout_status, 'failed');
    assert.equal(fixture.current.attempt_status, 'failed');
    assert.equal(fixture.auditInsertCount, 1);
    assert.equal(fixture.commitCount, 1);
});

test('verified reversal returns paid earnings to available', async () => {
    makeFixture({
        payoutStatus: 'success',
        attemptStatus: 'success',
        earningStatus: 'paid',
        providerStatus: 'reversed'
    });

    const result = await webhook.processTransferEvent(
        makeEvent('transfer.reversed')
    );

    assert.equal(result.status, 'reversed');
    assert.equal(fixture.earnings[0].earnings_status, 'available');
    assert.equal(fixture.current.payout_status, 'reversed');
    assert.equal(fixture.current.attempt_status, 'reversed');
    assert.equal(fixture.commitCount, 1);
});

test('duplicate success is acknowledged without repeating settlement', async () => {
    makeFixture({
        payoutStatus: 'success',
        attemptStatus: 'success',
        earningStatus: 'paid',
        providerStatus: 'success'
    });

    const result = await webhook.processTransferEvent(
        makeEvent('transfer.success')
    );

    assert.equal(result.duplicate, true);
    assert.equal(result.status, 'success');
    assert.equal(fixture.auditInsertCount, 0);
    assert.equal(fixture.commitCount, 1);
});

test('duplicate failure is acknowledged while earnings remain held', async () => {
    makeFixture({
        payoutStatus: 'failed',
        attemptStatus: 'failed',
        earningStatus: 'held',
        providerStatus: 'failed'
    });

    const result = await webhook.processTransferEvent(
        makeEvent('transfer.failed')
    );

    assert.equal(result.duplicate, true);
    assert.equal(result.status, 'failed');
    assert.equal(fixture.earnings[0].earnings_status, 'held');
    assert.equal(fixture.auditInsertCount, 0);
    assert.equal(fixture.commitCount, 1);
});

test('duplicate failure after audited recovery is acknowledged', async () => {
    makeFixture({
        payoutStatus: 'failed',
        attemptStatus: 'failed',
        earningStatus: 'available',
        recoveryLog: true,
        providerStatus: 'failed'
    });

    const result = await webhook.processTransferEvent(
        makeEvent('transfer.failed')
    );

    assert.equal(result.duplicate, true);
    assert.equal(result.status, 'failed');
    assert.equal(fixture.earnings[0].earnings_status, 'available');
    assert.equal(fixture.auditInsertCount, 0);
    assert.equal(fixture.commitCount, 1);
});

test('available earnings without a recovery audit log are not accepted as a duplicate failure', async () => {
    makeFixture({
        payoutStatus: 'failed',
        attemptStatus: 'failed',
        earningStatus: 'available',
        recoveryLog: false,
        providerStatus: 'failed'
    });

    await assert.rejects(
        webhook.processTransferEvent(makeEvent('transfer.failed')),
        /Failure event conflicts/
    );

    assert.equal(fixture.earnings[0].earnings_status, 'available');
    assert.equal(fixture.auditInsertCount, 0);
    assert.equal(fixture.rollbackCount, 1);
});

test('a failed webhook cannot downgrade a successful payout', async () => {
    makeFixture({
        payoutStatus: 'success',
        attemptStatus: 'success',
        earningStatus: 'paid',
        providerStatus: 'failed'
    });

    await assert.rejects(
        webhook.processTransferEvent(makeEvent('transfer.failed')),
        /Failure event conflicts/
    );

    assert.equal(fixture.current.payout_status, 'success');
    assert.equal(fixture.earnings[0].earnings_status, 'paid');
    assert.equal(fixture.rollbackCount, 1);
});

test('provider amount mismatch prevents database settlement', async () => {
    makeFixture({ providerStatus: 'success' });
    fixture.providerData.amount = 1;

    await assert.rejects(
        webhook.processTransferEvent(makeEvent('transfer.success')),
        /amount mismatch/
    );

    assert.equal(fixture.beginCount, 0);
    assert.equal(fixture.auditInsertCount, 0);
});

test('provider recipient mismatch prevents database settlement', async () => {
    makeFixture({ providerStatus: 'success' });
    fixture.providerData.recipient.recipient_code = 'RCP_wrong';

    await assert.rejects(
        webhook.processTransferEvent(makeEvent('transfer.success')),
        /recipient mismatch/
    );

    assert.equal(fixture.beginCount, 0);
    assert.equal(fixture.auditInsertCount, 0);
});

test('unsupported webhook events are rejected', async () => {
    makeFixture();

    await assert.rejects(
        webhook.processTransferEvent({
            event: 'charge.success',
            data: {}
        }),
        /Unsupported Paystack transfer event/
    );

    assert.equal(fixture.beginCount, 0);
});