'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const controllerPath = path.resolve(
    __dirname,
    '../controllers/adminVendorPayoutController.js'
);

let scenario;

const payoutFixture = {
    id: 1,
    vendor_id: 2,
    bank_account_id: 1,
    payout_reference: 'CCP-TEST-PAYOUT',
    amount: '5850.00',
    currency: 'NGN',
    status: 'pending',
    vendor_status: 'approved'
};

const bankFixture = {
    id: 1,
    vendor_id: 2,
    verification_status: 'verified',
    is_primary: 1,
    paystack_recipient_code: 'RCP_TEST123'
};

const earningFixture = {
    payout_item_id: 1,
    vendor_order_item_id: 2,
    payout_item_amount: '5850.00',
    earning_id: 2,
    earning_vendor_id: 2,
    vendor_amount: '5850.00',
    earnings_status: 'held',
    fulfillment_status: 'delivered',
    payment_confirmed: 1
};

function createConnection() {
    const state = {
        began: 0,
        committed: 0,
        rolledBack: 0,
        released: 0,
        queries: [],
        approvalUpdated: false,
        rejectionUpdated: false,
        earningsReleased: false,
        auditInserted: false
    };

    return {
        state,

        async beginTransaction() {
            state.began++;
        },

        async execute(sql, params = []) {
            const query = sql.replace(/\s+/g, ' ').trim();

            state.queries.push({ query, params });

            if (query.includes('FROM vendor_payouts vp')) {
                return [[
                    {
                        ...payoutFixture,
                        ...scenario.payout
                    }
                ], []];
            }

            if (
                query.includes('FROM vendor_payouts') &&
                query.includes('FOR UPDATE')
            ) {
                return [[
                    {
                        ...payoutFixture,
                        ...scenario.payout
                    }
                ], []];
            }

            if (query.includes('FROM vendor_bank_accounts')) {
                return [
                    scenario.bankRows === undefined
                        ? [{ ...bankFixture, ...scenario.bank }]
                        : scenario.bankRows,
                    []
                ];
            }

            if (query.includes('FROM vendor_payout_attempts')) {
                return [
                    scenario.attemptRows || [],
                    []
                ];
            }

            if (query.includes('FROM vendor_payout_items vpi')) {
                return [
                    scenario.earningRows === undefined
                        ? [{ ...earningFixture, ...scenario.earning }]
                        : scenario.earningRows,
                    []
                ];
            }

            if (query.includes('UPDATE vendor_order_items voi')) {
                state.earningsReleased = true;

                return [{
                    affectedRows:
                        scenario.releaseAffectedRows === undefined
                            ? 1
                            : scenario.releaseAffectedRows
                }, []];
            }

            if (query.includes('UPDATE vendor_payouts')) {
                if (query.includes("status = 'approved'")) {
                    state.approvalUpdated = true;

                    return [{
                        affectedRows:
                            scenario.payoutUpdateAffectedRows === undefined
                                ? 1
                                : scenario.payoutUpdateAffectedRows
                    }, []];
                }

                if (query.includes("status = 'cancelled'")) {
                    state.rejectionUpdated = true;

                    return [{
                        affectedRows:
                            scenario.payoutUpdateAffectedRows === undefined
                                ? 1
                                : scenario.payoutUpdateAffectedRows
                    }, []];
                }
            }

            if (query.includes('INSERT INTO vendor_audit_logs')) {
                if (scenario.auditError) {
                    throw new Error('Simulated audit failure.');
                }

                state.auditInserted = true;
                return [{ affectedRows: 1 }, []];
            }

            throw new Error(`Unexpected SQL: ${query}`);
        },

        async commit() {
            state.committed++;
        },

        async rollback() {
            state.rolledBack++;
        },

        release() {
            state.released++;
        }
    };
}

const fakeDb = {
    promise() {
        return {
            async getConnection() {
                scenario.connection = createConnection();
                return scenario.connection;
            }
        };
    }
};

const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === controllerPath) {
        if (request === '../models/database') {
            return fakeDb;
        }
    }

    return originalLoad.call(this, request, parent, isMain);
};

let controller;

try {
    delete require.cache[controllerPath];
    controller = require(controllerPath);
} finally {
    Module._load = originalLoad;
}

function setup(overrides = {}) {
    scenario = {
        ...overrides,
        connection: null
    };
}

function makeRequest(id = 1, body = {}) {
    return {
        params: { id: String(id) },
        body,
        admin: { id: 8 },
        ip: '127.0.0.1'
    };
}

function makeResponse() {
    return {
        location: null,
        statusCode: null,
        body: null,

        redirect(location) {
            this.location = location;
            return this;
        },

        status(code) {
            this.statusCode = code;
            return this;
        },

        send(body) {
            this.body = body;
            return this;
        }
    };
}

function assertError(response, expected) {
    assert.ok(response.location);

    const url = new URL(
        response.location,
        'http://localhost'
    );

    assert.equal(
        url.pathname,
        '/admin/vendor-payouts'
    );

    assert.match(
        url.searchParams.get('error') || '',
        expected
    );
}

test('approval succeeds with verified bank and fully eligible earnings', async () => {
    setup();

    const response = makeResponse();

    await controller.approvePayout(
        makeRequest(),
        response
    );

    assert.equal(
        response.location,
        '/admin/vendor-payouts?status=approved'
    );

    assert.equal(scenario.connection.state.began, 1);
    assert.equal(scenario.connection.state.committed, 1);
    assert.equal(scenario.connection.state.rolledBack, 0);
    assert.equal(scenario.connection.state.approvalUpdated, true);
    assert.equal(scenario.connection.state.auditInserted, true);
    assert.equal(scenario.connection.state.released, 1);
});

test('approval rejects a bank account belonging to another vendor', async () => {
    setup({
        bankRows: []
    });

    const response = makeResponse();

    await controller.approvePayout(makeRequest(), response);

    assertError(response, /bank account is missing/i);
    assert.equal(scenario.connection.state.approvalUpdated, false);
    assert.equal(scenario.connection.state.rolledBack, 1);
    assert.equal(scenario.connection.state.committed, 0);
});

test('approval rejects an unverified or non-primary bank account', async () => {
    setup({
        bank: {
            verification_status: 'pending'
        }
    });

    const response = makeResponse();

    await controller.approvePayout(makeRequest(), response);

    assertError(response, /bank account is not eligible/i);
    assert.equal(scenario.connection.state.approvalUpdated, false);
});

test('approval rejects earnings without confirmed customer payment', async () => {
    setup({
        earning: {
            payment_confirmed: 0
        }
    });

    const response = makeResponse();

    await controller.approvePayout(makeRequest(), response);

    assertError(response, /not fully eligible/i);
    assert.equal(scenario.connection.state.approvalUpdated, false);
});

test('approval rejects payout item amount that differs from earning amount', async () => {
    setup({
        earning: {
            payout_item_amount: '5850.00',
            vendor_amount: '5800.00'
        }
    });

    const response = makeResponse();

    await controller.approvePayout(makeRequest(), response);

    assertError(response, /does not match its earning amount/i);
    assert.equal(scenario.connection.state.approvalUpdated, false);
});

test('approval rejects duplicate earning links', async () => {
    setup({
        earningRows: [
            { ...earningFixture, payout_item_id: 1 },
            { ...earningFixture, payout_item_id: 2 }
        ]
    });

    const response = makeResponse();

    await controller.approvePayout(makeRequest(), response);

    assertError(response, /duplicate earning links/i);
    assert.equal(scenario.connection.state.approvalUpdated, false);
});

test('approval rejects a cross-vendor or missing earning', async () => {
    setup({
        earningRows: [{
            ...earningFixture,
            earning_id: null,
            earning_vendor_id: null
        }]
    });

    const response = makeResponse();

    await controller.approvePayout(makeRequest(), response);

    assertError(response, /missing or cross-vendor/i);
    assert.equal(scenario.connection.state.approvalUpdated, false);
});

test('approval rolls back when payout update affects no rows', async () => {
    setup({
        payoutUpdateAffectedRows: 0
    });

    const response = makeResponse();

    await controller.approvePayout(makeRequest(), response);

    assertError(response, /payout request changed/i);
    assert.equal(scenario.connection.state.committed, 0);
    assert.equal(scenario.connection.state.rolledBack, 1);
});

test('approval rolls back when audit logging fails', async () => {
    setup({
        auditError: true
    });

    const response = makeResponse();

    await controller.approvePayout(makeRequest(), response);

    assertError(response, /simulated audit failure/i);
    assert.equal(scenario.connection.state.approvalUpdated, true);
    assert.equal(scenario.connection.state.committed, 0);
    assert.equal(scenario.connection.state.rolledBack, 1);
});

test('rejection succeeds and releases exactly the linked earnings', async () => {
    setup();

    const response = makeResponse();

    await controller.rejectPayout(
        makeRequest(1, {
            reason: 'Bank account details require correction.'
        }),
        response
    );

    assert.equal(
        response.location,
        '/admin/vendor-payouts?status=rejected'
    );

    assert.equal(scenario.connection.state.earningsReleased, true);
    assert.equal(scenario.connection.state.rejectionUpdated, true);
    assert.equal(scenario.connection.state.auditInserted, true);
    assert.equal(scenario.connection.state.committed, 1);
    assert.equal(scenario.connection.state.rolledBack, 0);
});

test('rejection refuses payouts with any transfer attempt', async () => {
    setup({
        attemptRows: [{
            id: 99,
            status: 'unknown'
        }]
    });

    const response = makeResponse();

    await controller.rejectPayout(
        makeRequest(1, { reason: 'Bank details are incorrect.' }),
        response
    );

    assertError(response, /transfer attempt/i);
    assert.equal(scenario.connection.state.earningsReleased, false);
    assert.equal(scenario.connection.state.rejectionUpdated, false);
    assert.equal(scenario.connection.state.rolledBack, 1);
});

test('rejection refuses earnings that are no longer held', async () => {
    setup({
        earning: {
            earnings_status: 'paid'
        }
    });

    const response = makeResponse();

    await controller.rejectPayout(
        makeRequest(1, { reason: 'Bank details are incorrect.' }),
        response
    );

    assertError(response, /no longer eligible/i);
    assert.equal(scenario.connection.state.earningsReleased, false);
});

test('rejection refuses missing or cross-vendor earnings', async () => {
    setup({
        earningRows: [{
            ...earningFixture,
            earning_id: null,
            earning_vendor_id: null
        }]
    });

    const response = makeResponse();

    await controller.rejectPayout(
        makeRequest(1, { reason: 'Bank details are incorrect.' }),
        response
    );

    assertError(response, /missing or cross-vendor/i);
    assert.equal(scenario.connection.state.earningsReleased, false);
});

test('rejection rolls back if the earnings release count is incorrect', async () => {
    setup({
        releaseAffectedRows: 0
    });

    const response = makeResponse();

    await controller.rejectPayout(
        makeRequest(1, { reason: 'Bank details are incorrect.' }),
        response
    );

    assertError(response, /expected number of earnings/i);
    assert.equal(scenario.connection.state.rejectionUpdated, false);
    assert.equal(scenario.connection.state.committed, 0);
    assert.equal(scenario.connection.state.rolledBack, 1);
});

test('rejection rolls back when payout cancellation affects no rows', async () => {
    setup({
        payoutUpdateAffectedRows: 0
    });

    const response = makeResponse();

    await controller.rejectPayout(
        makeRequest(1, { reason: 'Bank details are incorrect.' }),
        response
    );

    assertError(response, /payout request changed/i);
    assert.equal(scenario.connection.state.earningsReleased, true);
    assert.equal(scenario.connection.state.committed, 0);
    assert.equal(scenario.connection.state.rolledBack, 1);
});

test('rejection rolls back when audit logging fails', async () => {
    setup({
        auditError: true
    });

    const response = makeResponse();

    await controller.rejectPayout(
        makeRequest(1, { reason: 'Bank details are incorrect.' }),
        response
    );

    assertError(response, /simulated audit failure/i);
    assert.equal(scenario.connection.state.earningsReleased, true);
    assert.equal(scenario.connection.state.rejectionUpdated, true);
    assert.equal(scenario.connection.state.committed, 0);
    assert.equal(scenario.connection.state.rolledBack, 1);
});

test('invalid payout IDs are rejected without database access', async () => {
    for (const id of ['0', '-1', 'abc', '1.5', '']) {
        setup();

        const response = makeResponse();

        await controller.approvePayout(
            makeRequest(id),
            response
        );

        assert.equal(response.statusCode, 400);

        await controller.rejectPayout(
            makeRequest(id, { reason: 'Invalid payout request.' }),
            response
        );

        assert.equal(response.statusCode, 400);
        assert.equal(scenario.connection, null);
    }
});

test('rejection requires a valid reason', async () => {
    for (const reason of ['', '   ', 'x'.repeat(1001)]) {
        setup();

        const response = makeResponse();

        await controller.rejectPayout(
            makeRequest(1, { reason }),
            response
        );

        assert.equal(response.statusCode, 400);
        assert.equal(scenario.connection, null);
    }
});
