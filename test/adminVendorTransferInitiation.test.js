'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const controllerPath = path.resolve(
    __dirname,
    '../controllers/adminVendorTransferController.js'
);

let scenario;
let providerCalls;

const payoutFixture = {
    id: 1,
    vendor_id: 2,
    bank_account_id: 1,
    amount: '5850.00',
    currency: 'NGN',
    status: 'approved',
    vendor_status: 'approved',
    bank_name: 'Access Bank',
    account_name: 'Test Vendor',
    account_last4: '8177',
    verification_status: 'verified',
    is_primary: 1,
    paystack_recipient_code: 'RCP_TEST123'
};

const earningFixture = {
    payout_item_id: 1,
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
        attemptInserted: false,
        payoutUpdated: false,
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
                return [
                    scenario.payoutRows === undefined
                        ? [{ ...payoutFixture, ...scenario.payout }]
                        : scenario.payoutRows,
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

            if (query.includes('FROM vendor_payout_attempts')) {
                return [
                    scenario.existingAttempts || [],
                    []
                ];
            }

            if (query.includes('INSERT INTO vendor_payout_attempts')) {
                state.attemptInserted = true;

                return [{ insertId: 99, affectedRows: 1 }, []];
            }

            if (query.includes('UPDATE vendor_payouts')) {
                state.payoutUpdated = true;

                return [{
                    affectedRows:
                        scenario.payoutUpdateAffectedRows === undefined
                            ? 1
                            : scenario.payoutUpdateAffectedRows
                }, []];
            }

            if (query.includes('INSERT INTO vendor_audit_logs')) {
                state.auditInserted = true;
                return [{ affectedRows: 1 }, []];
            }

            throw new Error(`Unexpected transaction SQL: ${query}`);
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
            },

            async execute(sql, params = []) {
                const query = sql.replace(/\s+/g, ' ').trim();

                scenario.postCommitQueries.push({ query, params });

                if (
                    query.includes(
                        'UPDATE vendor_payout_attempts'
                    )
                ) {
                    scenario.postCommitUpdates.push({
                        query,
                        params
                    });

                    return [{ affectedRows: 1 }, []];
                }

                throw new Error(`Unexpected post-commit SQL: ${query}`);
            }
        };
    }
};

const fakePaystack = {
    async initiateTransfer(args) {
        providerCalls++;

        scenario.providerCalledAfterCommit =
            scenario.connection?.state.committed === 1 &&
            scenario.connection?.state.released === 1;

        scenario.providerArguments = args;

        if (scenario.providerError) {
            throw scenario.providerError;
        }

        if (scenario.providerResult) {
            return scenario.providerResult;
        }

        return {
            status: true,
            message: 'Transfer queued successfully',
            data: {
                status: 'pending',
                amount: 585000,
                currency: 'NGN',
                recipient: {
                    recipient_code: 'RCP_TEST123'
                },
                transfer_code: 'TRF_TEST123'
            }
        };
    },

    async verifyTransfer() {
        throw new Error('Unexpected Paystack verification call.');
    },

    async finalizeTransfer() {
        throw new Error('Unexpected Paystack finalization call.');
    }
};

const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === controllerPath) {
        if (request === '../models/database') return fakeDb;
        if (request === '../services/paystackTransfer') {
            return fakePaystack;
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

function makeResponse() {
    return {
        location: null,

        redirect(location) {
            this.location = location;
            return location;
        }
    };
}

function makeRequest(id = '1') {
    return {
        params: { id },
        body: {},
        admin: { id: 8 },
        ip: '127.0.0.1'
    };
}

function getRedirect(response) {
    assert.ok(response.location, 'Expected a redirect.');

    return new URL(
        response.location,
        'http://localhost'
    );
}

async function runInitiation(overrides = {}) {
    const previousFlag =
        process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED;

    process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED = 'true';

    scenario = {
        payout: {},
        earning: {},
        existingAttempts: [],
        postCommitQueries: [],
        postCommitUpdates: [],
        ...overrides
    };

    providerCalls = 0;

    const response = makeResponse();

    try {
        await controller.initiateTransfer(
            makeRequest(),
            response
        );

        return {
            response,
            state: scenario.connection?.state,
            scenario,
            providerCalls
        };
    } finally {
        if (previousFlag === undefined) {
            delete process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED;
        } else {
            process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED =
                previousFlag;
        }
    }
}

test('approved payout commits before calling Paystack and records pending response', async () => {
    const result = await runInitiation();

    assert.equal(result.providerCalls, 1);
    assert.equal(result.scenario.providerCalledAfterCommit, true);

    assert.equal(result.state.began, 1);
    assert.equal(result.state.committed, 1);
    assert.equal(result.state.rolledBack, 0);
    assert.equal(result.state.released, 1);

    assert.equal(result.state.attemptInserted, true);
    assert.equal(result.state.payoutUpdated, true);
    assert.equal(result.state.auditInserted, true);

    assert.equal(
        result.scenario.providerArguments.amountKobo,
        585000
    );

    assert.equal(
        result.scenario.providerArguments.recipientCode,
        'RCP_TEST123'
    );

    assert.equal(
        result.scenario.providerArguments.reason,
        'CapCentral vendor payout 1'
    );

    assert.match(
        result.scenario.providerArguments.reference,
        /^ccp_[0-9a-f-]{36}$/
    );

    const savedResponse = result.scenario.postCommitUpdates[0];

    assert.ok(savedResponse);
    assert.equal(savedResponse.params[0], 'pending');
    assert.equal(savedResponse.params[1], 'TRF_TEST123');
    assert.equal(savedResponse.params[3], 99);

    const url = getRedirect(result.response);

    assert.equal(url.pathname, '/admin/vendor-payouts');
    assert.ok(url.searchParams.has('notice'));
});

test('ineligible payout and bank states roll back without calling Paystack', async () => {
    const cases = [
        {
            name: 'payout not approved',
            payout: { status: 'pending' }
        },
        {
            name: 'vendor not approved',
            payout: { vendor_status: 'suspended' }
        },
        {
            name: 'bank not verified',
            payout: { verification_status: 'pending' }
        },
        {
            name: 'bank not primary',
            payout: { is_primary: 0 }
        },
        {
            name: 'missing recipient',
            payout: { paystack_recipient_code: null }
        },
        {
            name: 'unsupported currency',
            payout: { currency: 'USD' }
        }
    ];

    for (const item of cases) {
        const result = await runInitiation({
            payout: item.payout
        });

        assert.equal(
            result.providerCalls,
            0,
            `${item.name}: Paystack must not be called`
        );

        assert.equal(result.state.rolledBack, 1);
        assert.equal(result.state.committed, 0);
        assert.equal(result.state.attemptInserted, false);
        assert.equal(result.state.payoutUpdated, false);

        assert.equal(
            getRedirect(result.response).searchParams.has('error'),
            true,
            item.name
        );
    }
});

test('ineligible, missing and mismatched earnings prevent initiation', async () => {
    const cases = [
        {
            name: 'no linked earnings',
            earningRows: []
        },
        {
            name: 'missing earning',
            earning: { earning_id: null }
        },
        {
            name: 'cross-vendor earning',
            earning: { earning_vendor_id: null }
        },
        {
            name: 'earning not held',
            earning: { earnings_status: 'available' }
        },
        {
            name: 'earning not delivered',
            earning: { fulfillment_status: 'processing' }
        },
        {
            name: 'payment not confirmed',
            earning: { payment_confirmed: 0 }
        },
        {
            name: 'payout item differs from earning',
            earning: { payout_item_amount: '5800.00' }
        },
        {
            name: 'payout total differs from linked earnings',
            payout: { amount: '6000.00' }
        }
    ];

    for (const item of cases) {
        const result = await runInitiation(item);

        assert.equal(
            result.providerCalls,
            0,
            `${item.name}: Paystack must not be called`
        );

        assert.equal(result.state.rolledBack, 1);
        assert.equal(result.state.committed, 0);
        assert.equal(result.state.attemptInserted, false);
    }
});

test('existing transfer attempt prevents a second initiation', async () => {
    const result = await runInitiation({
        existingAttempts: [
            { id: 99, status: 'unknown' }
        ]
    });

    assert.equal(result.providerCalls, 0);
    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.attemptInserted, false);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /attempt already exists/
    );
});

test('payout status race rolls back before calling Paystack', async () => {
    const result = await runInitiation({
        payoutUpdateAffectedRows: 0
    });

    assert.equal(result.providerCalls, 0);
    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.attemptInserted, true);
    assert.equal(result.state.auditInserted, false);
});

test('ambiguous Paystack failure records unknown and never retries', async () => {
    const result = await runInitiation({
        providerError: new Error('Simulated provider timeout')
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.scenario.providerCalledAfterCommit, true);

    assert.equal(result.state.committed, 1);
    assert.equal(result.state.rolledBack, 0);

    assert.equal(result.scenario.postCommitUpdates.length, 1);

    const update = result.scenario.postCommitUpdates[0];

    assert.match(update.query, /SET status = 'unknown'/);
    assert.equal(update.params[1], 99);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /uncertain/
    );
});

test('provider recipient mismatch is recorded as unknown', async () => {
    const result = await runInitiation({
        providerResult: {
            status: true,
            message: 'Transfer queued',
            data: {
                status: 'pending',
                amount: 585000,
                currency: 'NGN',
                recipient: {
                    recipient_code: 'RCP_WRONG'
                },
                transfer_code: 'TRF_TEST123'
            }
        }
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.state.committed, 1);

    const update = result.scenario.postCommitUpdates[0];

    assert.match(update.query, /SET status = 'unknown'/);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /recipient/
    );
});

test('provider amount mismatch is recorded as unknown', async () => {
    const result = await runInitiation({
        providerResult: {
            status: true,
            message: 'Transfer queued',
            data: {
                status: 'pending',
                amount: 100000,
                currency: 'NGN',
                recipient: {
                    recipient_code: 'RCP_TEST123'
                },
                transfer_code: 'TRF_TEST123'
            }
        }
    });

    assert.equal(result.providerCalls, 1);

    assert.match(
        result.scenario.postCommitUpdates[0].query,
        /SET status = 'unknown'/
    );

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /amount mismatch/
    );
});

test('provider success is recorded as unverified, not settled', async () => {
    const result = await runInitiation({
        providerResult: {
            status: true,
            message: 'Transfer successful',
            data: {
                status: 'success',
                amount: 585000,
                currency: 'NGN',
                recipient: {
                    recipient_code: 'RCP_TEST123'
                },
                transfer_code: 'TRF_TEST123'
            }
        }
    });

    assert.equal(result.providerCalls, 1);

    const update = result.scenario.postCommitUpdates[0];

    assert.equal(update.params[0], 'success_unverified');

    assert.match(
        getRedirect(result.response).searchParams.get('notice'),
        /Independent verification is still required/
    );
});

test('unexpected provider status is recorded as unknown', async () => {
    const result = await runInitiation({
        providerResult: {
            status: true,
            message: 'Unexpected response',
            data: {
                status: 'failed',
                amount: 585000,
                currency: 'NGN',
                recipient: {
                    recipient_code: 'RCP_TEST123'
                },
                transfer_code: 'TRF_TEST123'
            }
        }
    });

    assert.equal(result.providerCalls, 1);

    assert.match(
        result.scenario.postCommitUpdates[0].query,
        /SET status = 'unknown'/
    );
});
