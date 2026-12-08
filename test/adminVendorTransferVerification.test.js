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

const savedFixture = {
    attempt_id: 99,
    reference: 'ccp_test_reference_123456789',
    transfer_code: 'TRF_TEST123',
    amount_kobo: '585000',
    attempt_status: 'pending',
    attempt_currency: 'NGN',
    payout_id: 1,
    vendor_id: 2,
    payout_status: 'processing',
    paystack_recipient_code: 'RCP_TEST123'
};

const currentFixture = {
    attempt_id: 99,
    reference: 'ccp_test_reference_123456789',
    amount_kobo: '585000',
    currency: 'NGN',
    attempt_status: 'pending',
    payout_id: 1,
    vendor_id: 2,
    payout_status: 'processing'
};

const earningFixture = {
    payout_item_id: 1,
    amount: '5850.00',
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
        earningUpdates: [],
        payoutUpdates: [],
        attemptUpdates: [],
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

            if (
                query.includes('FROM vendor_payout_attempts vpa') &&
                query.includes('FOR UPDATE')
            ) {
                return [
                    scenario.lockedRows === undefined
                        ? [{ ...currentFixture, ...scenario.current }]
                        : scenario.lockedRows,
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
                state.earningUpdates.push({ query, params });
                return [{ affectedRows: 1 }, []];
            }

            if (query.includes('UPDATE vendor_payouts')) {
                state.payoutUpdates.push({ query, params });
                return [{ affectedRows: 1 }, []];
            }

            if (query.includes('UPDATE vendor_payout_attempts')) {
                state.attemptUpdates.push({ query, params });
                return [{ affectedRows: 1 }, []];
            }

            if (query.includes('INSERT INTO vendor_audit_logs')) {
                state.auditInserted = true;
                state.auditParams = params;
                return [{ affectedRows: 1 }, []];
            }

            throw new Error(`Unexpected verification SQL: ${query}`);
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

                scenario.initialQueries.push({ query, params });

                if (query.includes('FROM vendor_payout_attempts vpa')) {
                    return [
                        scenario.savedRows === undefined
                            ? [{ ...savedFixture, ...scenario.saved }]
                            : scenario.savedRows,
                        []
                    ];
                }

                throw new Error(`Unexpected initial SQL: ${query}`);
            }
        };
    }
};

const fakePaystack = {
    async verifyTransfer(reference) {
        providerCalls++;
        scenario.providerReferenceArgument = reference;

        if (scenario.providerError) {
            throw scenario.providerError;
        }

        if (scenario.providerResult) {
            return scenario.providerResult;
        }

        return {
            status: true,
            message: 'Transfer verified',
            data: {
                reference: savedFixture.reference,
                transfer_code: 'TRF_TEST123',
                amount: 585000,
                currency: 'NGN',
                status: 'success',
                recipient: {
                    recipient_code: 'RCP_TEST123'
                }
            }
        };
    },

    async initiateTransfer() {
        throw new Error('Unexpected Paystack initiation call.');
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

async function runVerification(overrides = {}) {
    scenario = {
        saved: {},
        current: {},
        earning: {},
        initialQueries: [],
        ...overrides
    };

    providerCalls = 0;

    const response = makeResponse();

    await controller.verifyTransfer(
        makeRequest(),
        response
    );

    return {
        response,
        state: scenario.connection?.state,
        scenario,
        providerCalls
    };
}

function successfulProviderResult(status = 'success') {
    return {
        status: true,
        message: 'Verified',
        data: {
            reference: savedFixture.reference,
            transfer_code: 'TRF_TEST123',
            amount: 585000,
            currency: 'NGN',
            status,
            recipient: {
                recipient_code: 'RCP_TEST123'
            }
        }
    };
}

test('verified success marks earnings paid and commits payout settlement', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('success')
    });

    assert.equal(result.providerCalls, 1);

    assert.equal(
        result.scenario.providerReferenceArgument,
        savedFixture.reference
    );

    assert.equal(result.state.began, 1);
    assert.equal(result.state.committed, 1);
    assert.equal(result.state.rolledBack, 0);
    assert.equal(result.state.released, 1);

    assert.equal(result.state.earningUpdates.length, 1);
    assert.match(
        result.state.earningUpdates[0].query,
        /SET voi\.earnings_status = 'paid'/
    );

    assert.equal(result.state.payoutUpdates.length, 1);
    assert.match(
        result.state.payoutUpdates[0].query,
        /SET status = 'success'/
    );

    assert.equal(result.state.attemptUpdates.length, 1);
    assert.match(
        result.state.attemptUpdates[0].query,
        /SET status = 'success'/
    );

    assert.equal(result.state.auditInserted, true);

    const url = getRedirect(result.response);

    assert.ok(url.searchParams.has('notice'));
    assert.match(
        url.searchParams.get('notice'),
        /marked paid/
    );
});

test('verified failure marks payout failed but keeps earnings held', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('failed')
    });

    assert.equal(result.state.committed, 1);
    assert.equal(result.state.rolledBack, 0);

    assert.equal(result.state.earningUpdates.length, 0);

    assert.match(
        result.state.payoutUpdates[0].query,
        /SET status = 'failed'/
    );

    assert.match(
        result.state.attemptUpdates[0].query,
        /SET status = 'failed'/
    );

    assert.equal(result.state.auditInserted, true);

    assert.match(
        getRedirect(result.response).searchParams.get('notice'),
        /verified: failed/
    );
});

test('verified reversal returns paid earnings to available', async () => {
    const result = await runVerification({
        current: {
            payout_status: 'success',
            attempt_status: 'success'
        },
        earning: {
            earnings_status: 'paid'
        },
        providerResult: successfulProviderResult('reversed')
    });

    assert.equal(result.state.committed, 1);
    assert.equal(result.state.rolledBack, 0);

    assert.equal(result.state.earningUpdates.length, 1);
    assert.match(
        result.state.earningUpdates[0].query,
        /SET voi\.earnings_status = 'available'/
    );

    assert.match(
        result.state.payoutUpdates[0].query,
        /SET status = 'reversed'/
    );

    assert.match(
        result.state.attemptUpdates[0].query,
        /SET status = 'reversed'/
    );

    assert.equal(result.state.auditInserted, true);
});

test('reversal of a failed transfer also releases held earnings', async () => {
    const result = await runVerification({
        current: {
            payout_status: 'failed',
            attempt_status: 'failed'
        },
        providerResult: successfulProviderResult('reversed')
    });

    assert.equal(result.state.committed, 1);

    assert.match(
        result.state.earningUpdates[0].query,
        /earnings_status IN \('held', 'paid'\)/
    );

    assert.match(
        result.state.payoutUpdates[0].query,
        /SET status = 'reversed'/
    );
});

test('pending verification preserves held earnings and processing status', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('pending')
    });

    assert.equal(result.state.committed, 1);
    assert.equal(result.state.earningUpdates.length, 0);

    assert.match(
        result.state.payoutUpdates[0].query,
        /SET status = 'processing'/
    );

    assert.match(
        result.state.attemptUpdates[0].query,
        /SET status = 'pending'/
    );
});

test('duplicate successful verification does not settle earnings twice', async () => {
    const result = await runVerification({
        current: {
            payout_status: 'success',
            attempt_status: 'success'
        },
        earning: {
            earnings_status: 'paid'
        },
        providerResult: successfulProviderResult('success')
    });

    assert.equal(result.state.committed, 1);
    assert.equal(result.state.rolledBack, 0);

    assert.equal(result.state.earningUpdates.length, 0);
    assert.equal(result.state.payoutUpdates.length, 0);
    assert.equal(result.state.attemptUpdates.length, 0);
    assert.equal(result.state.auditInserted, false);

    assert.match(
        getRedirect(result.response).searchParams.get('notice'),
        /already verified and settled/
    );
});

test('duplicate failed verification is idempotent while earnings remain held', async () => {
    const result = await runVerification({
        current: {
            payout_status: 'failed',
            attempt_status: 'failed'
        },
        providerResult: successfulProviderResult('failed')
    });

    assert.equal(result.state.committed, 1);
    assert.equal(result.state.rolledBack, 0);

    assert.equal(result.state.earningUpdates.length, 0);
    assert.equal(result.state.payoutUpdates.length, 0);
    assert.equal(result.state.attemptUpdates.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('notice'),
        /already verified/
    );
});

test('duplicate reversed verification is idempotent when earnings are available', async () => {
    const result = await runVerification({
        current: {
            payout_status: 'reversed',
            attempt_status: 'reversed'
        },
        earning: {
            earnings_status: 'available'
        },
        providerResult: successfulProviderResult('reversed')
    });

    assert.equal(result.state.committed, 1);
    assert.equal(result.state.rolledBack, 0);

    assert.equal(result.state.earningUpdates.length, 0);
    assert.equal(result.state.payoutUpdates.length, 0);
    assert.equal(result.state.attemptUpdates.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('notice'),
        /already verified/
    );
});

test('Paystack reference mismatch prevents database settlement', async () => {
    const providerResult = successfulProviderResult('success');
    providerResult.data.reference = 'ccp_wrong_reference_123456';

    const result = await runVerification({ providerResult });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.state, undefined);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /reference does not match/
    );
});

test('Paystack amount mismatch prevents database settlement', async () => {
    const providerResult = successfulProviderResult('success');
    providerResult.data.amount = 100000;

    const result = await runVerification({ providerResult });

    assert.equal(result.state, undefined);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /amount does not match/
    );
});

test('Paystack currency mismatch prevents database settlement', async () => {
    const providerResult = successfulProviderResult('success');
    providerResult.data.currency = 'USD';

    const result = await runVerification({ providerResult });

    assert.equal(result.state, undefined);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /currency does not match/
    );
});

test('Paystack recipient mismatch prevents database settlement', async () => {
    const providerResult = successfulProviderResult('success');
    providerResult.data.recipient.recipient_code = 'RCP_WRONG';

    const result = await runVerification({ providerResult });

    assert.equal(result.state, undefined);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /recipient does not match/
    );
});

test('Paystack transfer-code mismatch prevents settlement', async () => {
    const providerResult = successfulProviderResult('success');
    providerResult.data.transfer_code = 'TRF_WRONG';

    const result = await runVerification({ providerResult });

    assert.equal(result.state?.committed || 0, 0);
    assert.equal(result.state?.rolledBack || 0, 1);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /transfer code does not match/
    );
});

test('missing linked earning prevents settlement', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('success'),
        earning: {
            earning_id: null
        }
    });

    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.earningUpdates.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /missing or cross-vendor/
    );
});

test('cross-vendor earning prevents settlement', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('success'),
        earning: {
            earning_vendor_id: null
        }
    });

    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.earningUpdates.length, 0);
});

test('payout item amount differing from earning prevents settlement', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('success'),
        earning: {
            amount: '5800.00'
        }
    });

    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.earningUpdates.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /amount does not match its earning/
    );
});

test('linked earnings total differing from transfer amount prevents settlement', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('success'),
        earning: {
            amount: '5000.00',
            vendor_amount: '5000.00'
        }
    });

    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.earningUpdates.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /do not match the verified transfer amount/
    );
});

test('success is rejected if linked earnings are no longer held and eligible', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('success'),
        earning: {
            earnings_status: 'available'
        }
    });

    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.earningUpdates.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /remain held and eligible/
    );
});

test('pending response cannot downgrade a confirmed failed payout', async () => {
    const result = await runVerification({
        current: {
            payout_status: 'failed',
            attempt_status: 'failed'
        },
        providerResult: successfulProviderResult('pending')
    });

    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.payoutUpdates.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /cannot downgrade/
    );
});

test('failed response cannot downgrade a successful payout', async () => {
    const result = await runVerification({
        current: {
            payout_status: 'success',
            attempt_status: 'success'
        },
        earning: {
            earnings_status: 'paid'
        },
        providerResult: successfulProviderResult('failed')
    });

    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.payoutUpdates.length, 0);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /conflicts with the saved payout/
    );
});

test('stale pending response cannot downgrade a paid earning', async () => {
    const result = await runVerification({
        current: {
            payout_status: 'success',
            attempt_status: 'success'
        },
        earning: {
            earnings_status: 'paid'
        },
        providerResult: successfulProviderResult('pending')
    });

    assert.equal(result.state.rolledBack, 1);
    assert.equal(result.state.committed, 0);
    assert.equal(result.state.payoutUpdates.length, 0);
});

test('unsupported Paystack status is rejected before opening a transaction', async () => {
    const result = await runVerification({
        providerResult: successfulProviderResult('abandoned')
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.state, undefined);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /unsupported transfer status/
    );
});

test('invalid payout IDs are rejected without database or Paystack calls', async () => {
    for (const id of ['0', '-1', 'abc', '1.5', '9007199254740992']) {
        scenario = {
            initialQueries: []
        };

        providerCalls = 0;

        const response = makeResponse();

        await controller.verifyTransfer(
            makeRequest(id),
            response
        );

        assert.equal(providerCalls, 0, `ID ${id}`);
        assert.equal(scenario.initialQueries.length, 0, `ID ${id}`);

        assert.match(
            getRedirect(response).searchParams.get('error'),
            /Invalid payout ID/
        );
    }
});

test('missing transfer attempt is rejected without calling Paystack', async () => {
    const result = await runVerification({
        savedRows: []
    });

    assert.equal(result.providerCalls, 0);
    assert.equal(result.state, undefined);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /No transfer attempt/
    );
});

test('provider verification error rolls back nothing because no transaction has begun', async () => {
    const result = await runVerification({
        providerError: new Error('Simulated provider timeout')
    });

    assert.equal(result.providerCalls, 1);
    assert.equal(result.state, undefined);

    assert.match(
        getRedirect(result.response).searchParams.get('error'),
        /Simulated provider timeout/
    );
});

