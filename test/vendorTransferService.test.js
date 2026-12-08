'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const originalFetch = global.fetch;
const originalSecret = process.env.PAYSTACK_SECRET_KEY;

const transferService = require('../services/paystackTransfer');

function mockResponse({
    ok = true,
    status = 200,
    body = {}
} = {}) {
    return {
        ok,
        status,
        json: async () => body
    };
}

test.beforeEach(() => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_vendor_transfer_unit_test';
});

test.afterEach(() => {
    global.fetch = originalFetch;

    if (originalSecret === undefined) {
        delete process.env.PAYSTACK_SECRET_KEY;
    } else {
        process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
});

test('initiation sends the exact NGN transfer request', async () => {
    let captured;

    global.fetch = async (url, options) => {
        captured = { url, options };

        return mockResponse({
            body: {
                status: true,
                message: 'Transfer queued',
                data: {
                    reference: 'ccp_unit_test_reference_001',
                    status: 'pending',
                    amount: 585000,
                    currency: 'NGN',
                    recipient: {
                        recipient_code: 'RCP_UnitTest123'
                    }
                }
            }
        });
    };

    const result = await transferService.initiateTransfer({
        amountKobo: 585000,
        recipientCode: 'RCP_UnitTest123',
        reference: 'ccp_unit_test_reference_001',
        reason: 'Unit test payout'
    });

    assert.equal(captured.url, 'https://api.paystack.co/transfer');
    assert.equal(captured.options.method, 'POST');
    assert.equal(
        captured.options.headers.Authorization,
        'Bearer sk_test_vendor_transfer_unit_test'
    );
    assert.equal(
        captured.options.headers['Content-Type'],
        'application/json'
    );

    assert.deepEqual(JSON.parse(captured.options.body), {
        source: 'balance',
        amount: 585000,
        recipient: 'RCP_UnitTest123',
        reference: 'ccp_unit_test_reference_001',
        currency: 'NGN',
        reason: 'Unit test payout'
    });

    assert.ok(captured.options.signal instanceof AbortSignal);
    assert.equal(result.data.status, 'pending');
});

test('initiation rejects invalid amounts without making a request', async () => {
    let calls = 0;
    global.fetch = async () => {
        calls += 1;
        return mockResponse();
    };

    await assert.rejects(
        transferService.initiateTransfer({
            amountKobo: 0,
            recipientCode: 'RCP_UnitTest123',
            reference: 'ccp_unit_test_reference_002'
        }),
        /Invalid transfer amount/
    );

    await assert.rejects(
        transferService.initiateTransfer({
            amountKobo: Number.MAX_SAFE_INTEGER + 1,
            recipientCode: 'RCP_UnitTest123',
            reference: 'ccp_unit_test_reference_002'
        }),
        /Invalid transfer amount/
    );

    assert.equal(calls, 0);
});

test('initiation rejects invalid recipient codes and references', async () => {
    let calls = 0;
    global.fetch = async () => {
        calls += 1;
        return mockResponse();
    };

    await assert.rejects(
        transferService.initiateTransfer({
            amountKobo: 10000,
            recipientCode: 'INVALID',
            reference: 'ccp_unit_test_reference_003'
        }),
        /Invalid Paystack recipient code/
    );

    await assert.rejects(
        transferService.initiateTransfer({
            amountKobo: 10000,
            recipientCode: 'RCP_UnitTest123',
            reference: 'INVALID'
        }),
        /Invalid transfer reference/
    );

    assert.equal(calls, 0);
});

test('initiation rejects mismatched provider references and unexpected statuses', async () => {
    global.fetch = async () => mockResponse({
        body: {
            status: true,
            data: {
                reference: 'different_reference',
                status: 'pending'
            }
        }
    });

    await assert.rejects(
        transferService.initiateTransfer({
            amountKobo: 10000,
            recipientCode: 'RCP_UnitTest123',
            reference: 'ccp_unit_test_reference_004'
        }),
        /unexpected transfer response/
    );

    global.fetch = async () => mockResponse({
        body: {
            status: true,
            data: {
                reference: 'ccp_unit_test_reference_004',
                status: 'failed'
            }
        }
    });

    await assert.rejects(
        transferService.initiateTransfer({
            amountKobo: 10000,
            recipientCode: 'RCP_UnitTest123',
            reference: 'ccp_unit_test_reference_004'
        }),
        /unexpected transfer response/
    );
});

test('provider HTTP and API errors are surfaced', async () => {
    global.fetch = async () => mockResponse({
        ok: false,
        status: 400,
        body: {
            status: false,
            message: 'Mock provider rejection'
        }
    });

    await assert.rejects(
        transferService.initiateTransfer({
            amountKobo: 10000,
            recipientCode: 'RCP_UnitTest123',
            reference: 'ccp_unit_test_reference_005'
        }),
        error => {
            assert.match(error.message, /Mock provider rejection/);
            assert.equal(error.httpStatus, 400);
            return true;
        }
    );
});

test('verification uses the saved reference and checks the returned reference', async () => {
    let captured;

    global.fetch = async (url, options) => {
        captured = { url, options };

        return mockResponse({
            body: {
                status: true,
                message: 'Transfer found',
                data: {
                    reference: 'ccp_unit_test_reference_006',
                    status: 'success',
                    amount: 585000,
                    currency: 'NGN'
                }
            }
        });
    };

    const result = await transferService.verifyTransfer(
        'ccp_unit_test_reference_006'
    );

    assert.equal(
        captured.url,
        'https://api.paystack.co/transfer/verify/ccp_unit_test_reference_006'
    );
    assert.equal(captured.options.method, 'GET');
    assert.equal(result.data.status, 'success');
});

test('verification rejects a mismatched provider reference', async () => {
    global.fetch = async () => mockResponse({
        body: {
            status: true,
            data: {
                reference: 'another_reference',
                status: 'success'
            }
        }
    });

    await assert.rejects(
        transferService.verifyTransfer('ccp_unit_test_reference_007'),
        /verification reference mismatch/
    );
});

test('OTP finalization sends the transfer code and OTP', async () => {
    let captured;

    global.fetch = async (url, options) => {
        captured = { url, options };

        return mockResponse({
            body: {
                status: true,
                message: 'Transfer queued',
                data: {
                    transfer_code: 'TRF_UnitTest123',
                    status: 'pending'
                }
            }
        });
    };

    const result = await transferService.finalizeTransfer({
        transferCode: 'TRF_UnitTest123',
        otp: '123456'
    });

    assert.equal(
        captured.url,
        'https://api.paystack.co/transfer/finalize_transfer'
    );
    assert.equal(captured.options.method, 'POST');
    assert.deepEqual(JSON.parse(captured.options.body), {
        transfer_code: 'TRF_UnitTest123',
        otp: '123456'
    });
    assert.equal(result.data.status, 'pending');
});

test('OTP finalization rejects invalid inputs without making a request', async () => {
    let calls = 0;
    global.fetch = async () => {
        calls += 1;
        return mockResponse();
    };

    await assert.rejects(
        transferService.finalizeTransfer({
            transferCode: 'INVALID',
            otp: '123456'
        }),
        /Invalid Paystack transfer code/
    );

    await assert.rejects(
        transferService.finalizeTransfer({
            transferCode: 'TRF_UnitTest123',
            otp: '12AB56'
        }),
        /Invalid transfer OTP/
    );

    assert.equal(calls, 0);
});

test('OTP finalization rejects a mismatched returned transfer code', async () => {
    global.fetch = async () => mockResponse({
        body: {
            status: true,
            data: {
                transfer_code: 'TRF_DifferentCode',
                status: 'pending'
            }
        }
    });

    await assert.rejects(
        transferService.finalizeTransfer({
            transferCode: 'TRF_UnitTest123',
            otp: '123456'
        }),
        /different transfer code/
    );
});
