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
    status: 'processing'
};

const attemptFixture = {
    attempt_id: 99,
    reference: 'ccp_test_reference_123456',
    transfer_code: 'TRF_TEST123',
    amount_kobo: 585000,
    currency: 'NGN',
    attempt_status: 'otp',
    vendor_id: 2,
    vendor_status: 'approved',
    verification_status: 'verified',
    is_primary: 1,
    paystack_recipient_code: 'RCP_TEST123'
};

function createConnection(kind) {
    const state = {
        kind,
        began: 0,
        committed: 0,
        rolledBack: 0,
        released: 0,
        queries: [],
        claimUpdated: false,
        responseUpdated: false,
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

            if (kind === 'initial') {
                if (query.includes('FROM vendor_payouts')) {
                    return [
                        scenario.payoutRows === undefined
                            ? [{ ...payoutFixture, ...scenario.payout }]
                            : scenario.payoutRows,
                        []
                    ];
                }

                if (query.includes('FROM vendor_payout_attempts')) {
                    return [
                        scenario.attemptRows === undefined
                            ? [{ ...attemptFixture, ...scenario.attempt }]
                            : scenario.attemptRows,
                        []
                    ];
                }

                if (
                    query.includes('UPDATE vendor_payout_attempts') &&
                    query.includes("SET status = 'finalizing'")
                ) {
                    state.claimUpdated = true;

                    return [{
                        affectedRows:
                            scenario.claimAffectedRows === undefined
                                ? 1
                                : scenario.claimAffectedRows
                    }, []];
                }

                if (query.includes('INSERT INTO vendor_audit_logs')) {
                    return [{ affectedRows: 1 }, []];
                }
            }

            if (kind === 'audit') {
                if (query.includes('UPDATE vendor_payout_attempts')) {
                    state.responseUpdated = true;

                    return [{
                        affectedRows:
                            scenario.responseAffectedRows === undefined
                                ? 1
                                : scenario.responseAffectedRows
                    }, []];
                }

                if (query.includes('INSERT INTO vendor_audit_logs')) {
                    if (scenario.auditInsertError) {
                        throw new Error('Simulated audit insert failure');
                    }

                    state.auditInserted = true;
                    return [{ affectedRows: 1 }, []];
                }
            }

            throw new Error(
                `Unexpected ${kind} connection SQL: ${query}`
            );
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
                const kind = scenario.connections.length === 0
                    ? 'initial'
                    : 'audit';

                const connection = createConnection(kind);
                scenario.connections.push(connection);

                return connection;
            },

            async execute(sql, params = []) {
                const query = sql.replace(/\s+/g, ' ').trim();

                scenario.directQueries.push({ query, params });

                if (
                    query.includes('UPDATE vendor_payout_attempts') &&
                    query.includes("SET status = 'unknown'")
                ) {
                    return [{ affectedRows: 1 }, []];
                }

                throw new Error(`Unexpected direct database SQL: ${query}`);
            }
        };
    }
};

const fakePaystack = {
    async finalizeTransfer(args) {
        providerCalls++;

        scenario.providerArguments = args;

        const initial = scenario.connections[0];

        scenario.providerCalledAfterCommit =
            initial?.state.committed === 1 &&
            initial?.state.released === 1;

        if (scenario.providerError) {
            throw scenario.providerError;
        }

        return scenario.providerResult || {
            status: true,
            message: 'Transfer queued successfully',
            data: {
                status: 'pending',
                transfer_code: 'TRF_TEST123'
            }
        };
    },

    async initiateTransfer() {
        throw new Error('Unexpected transfer initiation call.');
    },

    async verifyTransfer() {
        throw new Error('Unexpected transfer verification call.');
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

function makeRequest(id = '1', otp = '123456') {
    return {
        params: { id },
        body: { otp },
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

async function runFinalization(overrides = {}, options = {}) {
    const previousFlag =
        process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED;

    process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED =
        options.enabled === false ? 'false' : 'true';

    scenario = {
        payout: {},
        attempt: {},
        connections: [],
        directQueries: [],
        ...overrides
    };

    providerCalls = 0;

    const response = makeResponse();
    const originalConsoleError = console.error;

    // Keep expected failure-path logging out of the test output.
    console.error = () => {};

    try {
        await controller.finalizeTransfer(
            makeRequest(
                options.id === undefined ? '1' : options.id,
                options.otp === undefined ? '123456' : options.otp
            ),
            response
        );

        return {
            response,
            scenario,
            providerCalls,
            connections: scenario.connections,
            initialState: scenario.connections[0]?.state,
            auditState: scenario.connections[1]?.state
        };
    } finally {
        console.error = originalConsoleError;

        if (previousFlag === undefined) {
            delete process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED;
        } else {
            process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED =
                previousFlag;
        }
    }
}

test('valid OTP commits the finalization claim before calling Paystack', async () => {
    const result = await runFinalization();

    assert.equal(result.providerCalls, 1);
    assert.equal(result.scenario.providerCalledAfterCommit, true);

    assert.equal(result.initialState.began, 1);
    assert.equal(result.initialState.committed, 1);
    assert.equal(result.initialState.rolledBack, 0);
    assert.equal(result.initialState.released, 1);

    assert.equal(result.initialState.claimUpdated, true);

    assert.deepEqual(
        result.scenario.providerArguments,
        {
            transferCode: 'TRF_TEST123',
            otp: '123456'
        }
    );

    assert.equal(result.connections.length, 2);
    assert.equal(result.auditState.committed, 1);
    assert.equal(result.auditState.rolledBack, 0);
    assert.equal(result.auditState.released, 1);
    assert.equal(result.auditState.responseUpdated, true);
    assert.equal(result.auditState.auditInserted, true);

    const url = getRedirect(result.response);

    assert.equal(url.pathname, '/admin/vendor-payouts');
    assert.ok(url.searchParams.has('notice'));
});

test('invalid payout IDs and OTPs are rejected without database or Paystack calls', async () => {
    const cases = [
        { name: 'non-numeric payout ID', id: 'abc' },
        { name: 'zero payout ID', id: '0' },
        { name: 'negative payout ID', id: '-1' },
        { name: 'short OTP', otp: '123' },
        { name: 'long OTP', otp: '123456789' },
        { name: 'alphabetic OTP', otp: '12AB56' },
        { name: 'missing OTP', otp: '' }
    ];

    for (const item of cases) {
        const result = await runFinalization(
            {},
            {
                id: item.id === undefined ? '1' : item.id,
                otp: item.otp === undefined ? '123456' : item.otp
            }
        );

        assert.equal(result.providerCalls, 0, item.name);
        assert.equal(result.connections.length, 0, item.name);
        assert.equal(result.scenario.directQueries.length, 0, item.name);

        assert.ok(
            getRedirect(result.response).searchParams.has('error'),
            item.name
        );
    }
});

test('disabled transfer feature does not access the database or submit the OTP', async () => {
    const result = await runFinalization(
        {},
        { enabled: false }
    );

    assert.equal(result.providerCalls, 0);
    assert.equal(result.connections.length, 0);
    assert.equal(result.scenario.directQueries.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /disabled/
    );
});

test('payout must still be processing', async () => {
    const result = await runFinalization({
        payout: { status: 'failed' }
    });

    assert.equal(result.providerCalls, 0);
    assert.equal(result.initialState.rolledBack, 1);
    assert.equal(result.initialState.committed, 0);
    assert.equal(result.initialState.released, 1);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /processing payout/
    );
});

test('missing transfer attempt is rejected', async () => {
    const result = await runFinalization({
        attemptRows: []
    });

    assert.equal(result.providerCalls, 0);
    assert.equal(result.initialState.rolledBack, 1);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /No transfer attempt/
    );
});

test('attempt must be awaiting OTP', async () => {
    const cases = [
        'initiating',
        'pending',
        'finalizing',
        'unknown',
        'success_unverified',
        'failed'
    ];

    for (const status of cases) {
        const result = await runFinalization({
            attempt: { attempt_status: status }
        });

        assert.equal(result.providerCalls, 0, status);
        assert.equal(result.initialState.rolledBack, 1, status);
        assert.equal(result.initialState.claimUpdated, false, status);
    }
});

test('missing transfer code prevents OTP submission', async () => {
    const result = await runFinalization({
        attempt: { transfer_code: null }
    });

    assert.equal(result.providerCalls, 0);
    assert.equal(result.initialState.rolledBack, 1);
    assert.equal(result.initialState.claimUpdated, false);
});

test('vendor and bank eligibility are checked again before OTP submission', async () => {
    const cases = [
        {
            name: 'suspended vendor',
            attempt: { vendor_status: 'suspended' }
        },
        {
            name: 'unverified bank',
            attempt: { verification_status: 'pending' }
        },
        {
            name: 'bank no longer primary',
            attempt: { is_primary: 0 }
        },
        {
            name: 'missing recipient code',
            attempt: { paystack_recipient_code: null }
        }
    ];

    for (const item of cases) {
        const result = await runFinalization({
            attempt: item.attempt
        });

        assert.equal(result.providerCalls, 0, item.name);
        assert.equal(result.initialState.rolledBack, 1, item.name);
        assert.equal(result.initialState.claimUpdated, false, item.name);
    }
});

test('lost OTP claim prevents a competing submission', async () => {
    const result = await runFinalization({
        claimAffectedRows: 0
    });

    assert.equal(result.providerCalls, 0);
    assert.equal(result.initialState.claimUpdated, true);
    assert.equal(result.initialState.rolledBack, 1);
    assert.equal(result.initialState.committed, 0);

    assert.equal(
        result.initialState.queries.some(item =>
            item.query.includes('INSERT INTO vendor_audit_logs')
        ),
        false
    );

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /already being processed/
    );
});

test('provider pending response is saved as pending without settling earnings', async () => {
    const result = await runFinalization({
        providerResult: {
            status: true,
            message: 'Transfer queued',
            data: {
                status: 'pending',
                transfer_code: 'TRF_TEST123'
            }
        }
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.auditState.committed, 1);

    const update = result.auditState.queries.find(item =>
        item.query.includes('UPDATE vendor_payout_attempts')
    );

    assert.equal(update.params[0], 'pending');
    assert.equal(update.params[2], 99);

    assert.match(
        getRedirect(result.response).searchParams.get('notice'),
        /pending/
    );
});

test('provider success is saved as success_unverified and not settled', async () => {
    const result = await runFinalization({
        providerResult: {
            status: true,
            message: 'OTP accepted',
            data: {
                status: 'success',
                transfer_code: 'TRF_TEST123'
            }
        }
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.auditState.committed, 1);

    const update = result.auditState.queries.find(item =>
        item.query.includes('UPDATE vendor_payout_attempts')
    );

    assert.equal(update.params[0], 'success_unverified');

    assert.equal(
        result.auditState.queries.some(item =>
            item.query.includes('UPDATE vendor_order_items')
        ),
        false
    );

    assert.match(
        getRedirect(result.response).searchParams.get('notice'),
        /Independently verify/
    );
});

test('provider requesting OTP again saves otp status without resubmitting', async () => {
    const result = await runFinalization({
        providerResult: {
            status: true,
            message: 'OTP still required',
            data: {
                status: 'otp',
                transfer_code: 'TRF_TEST123'
            }
        }
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.auditState.committed, 1);

    const update = result.auditState.queries.find(item =>
        item.query.includes('UPDATE vendor_payout_attempts')
    );

    assert.equal(update.params[0], 'otp');

    assert.match(
        getRedirect(result.response).searchParams.get('notice'),
        /still requires OTP/
    );
});

test('provider timeout marks the attempt unknown and never retries automatically', async () => {
    const result = await runFinalization({
        providerError: new Error('Simulated provider timeout')
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.scenario.providerCalledAfterCommit, true);

    assert.equal(result.initialState.committed, 1);
    assert.equal(result.initialState.rolledBack, 0);

    assert.equal(result.scenario.directQueries.length, 1);

    const update = result.scenario.directQueries[0];

    assert.match(update.query, /SET status = 'unknown'/);
    assert.equal(update.params[1], 99);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /marked unknown/
    );
});

test('mismatched provider transfer code marks the attempt unknown', async () => {
    const result = await runFinalization({
        providerResult: {
            status: true,
            message: 'OTP accepted',
            data: {
                status: 'success',
                transfer_code: 'TRF_WRONG'
            }
        }
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.scenario.directQueries.length, 1);

    assert.match(
        result.scenario.directQueries[0].query,
        /SET status = 'unknown'/
    );

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /different transfer code/
    );

    assert.equal(result.connections.length, 1);
});

test('unexpected provider status marks the attempt unknown', async () => {
    const result = await runFinalization({
        providerResult: {
            status: true,
            message: 'Transfer abandoned',
            data: {
                status: 'abandoned',
                transfer_code: 'TRF_TEST123'
            }
        }
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.scenario.directQueries.length, 1);

    assert.match(
        result.scenario.directQueries[0].query,
        /SET status = 'unknown'/
    );

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /Unexpected Paystack/
    );
});

test('changed attempt state during provider response prevents stale overwrite', async () => {
    const result = await runFinalization({
        responseAffectedRows: 0
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.initialState.committed, 1);

    assert.equal(result.auditState.rolledBack, 1);
    assert.equal(result.auditState.committed, 0);
    assert.equal(result.auditState.auditInserted, false);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /state changed/
    );
});

test('audit failure rolls back response update instead of partially committing it', async () => {
    const result = await runFinalization({
        auditInsertError: true
    });

    assert.equal(result.providerCalls, 1);

    assert.equal(result.initialState.committed, 1);
    assert.equal(result.auditState.rolledBack, 1);
    assert.equal(result.auditState.committed, 0);
    assert.equal(result.auditState.released, 1);

    assert.equal(result.auditState.responseUpdated, true);
    assert.equal(result.auditState.auditInserted, false);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /Simulated audit insert failure/
    );
});

test('OTP is passed to Paystack but never stored in database queries or audit records', async () => {
    const secretOtp = '927461';

    const result = await runFinalization(
        {},
        { otp: secretOtp }
    );

    assert.equal(result.providerCalls, 1);
    assert.equal(
        result.scenario.providerArguments.otp,
        secretOtp
    );

    const allQueries = result.connections.flatMap(connection =>
        connection.state.queries
    );

    for (const item of allQueries) {
        assert.equal(
            JSON.stringify(item.params).includes(secretOtp),
            false,
            'OTP must not appear in database parameters'
        );
    }

    assert.equal(
        JSON.stringify(result.scenario.directQueries).includes(secretOtp),
        false
    );
});
