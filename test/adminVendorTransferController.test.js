'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

let dependencyCalls = 0;

const fakeDb = {
    promise() {
        dependencyCalls++;

        throw new Error(
            'Database must not be accessed in validation-only tests.'
        );
    }
};

const fakePaystack = {
    initiateTransfer: async () => {
        dependencyCalls++;
        throw new Error('Paystack must not be called in these tests.');
    },

    verifyTransfer: async () => {
        dependencyCalls++;
        throw new Error('Paystack must not be called in these tests.');
    },

    finalizeTransfer: async () => {
        dependencyCalls++;
        throw new Error('Paystack must not be called in these tests.');
    }
};

const controllerPath = path.resolve(
    __dirname,
    '../controllers/adminVendorTransferController.js'
);

const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === controllerPath) {
        if (request === '../models/database') {
            return fakeDb;
        }

        if (request === '../services/paystackTransfer') {
            return fakePaystack;
        }
    }

    return originalLoad.call(this, request, parent, isMain);
};

let controller;

try {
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

function makeRequest(id, body = {}) {
    return {
        params: { id: String(id) },
        body,
        admin: { id: 8 },
        ip: '127.0.0.1'
    };
}

function assertRedirect(response, expectedMessage) {
    assert.ok(response.location, 'Expected a redirect response.');

    const url = new URL(
        response.location,
        'http://localhost'
    );

    assert.equal(
        url.pathname,
        '/admin/vendor-payouts'
    );

    assert.equal(
        url.searchParams.get('error'),
        expectedMessage
    );
}

async function withTransfersDisabled(callback) {
    const previous = process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED;

    process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED = 'false';

    try {
        await callback();
    } finally {
        if (previous === undefined) {
            delete process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED;
        } else {
            process.env.VENDOR_PAYOUT_TRANSFERS_ENABLED = previous;
        }
    }
}

test('invalid payout IDs are rejected without database access', async () => {
    const handlers = [
        controller.initiateTransfer,
        controller.verifyTransfer,
        controller.finalizeTransfer,
        controller.releaseFailedTransferEarnings
    ];

    for (const handler of handlers) {
        for (const id of ['0', '-1', 'abc', '1.5', '']) {
            const response = makeResponse();

            await handler(
                makeRequest(id, {
                    otp: '123456',
                    reason: 'Verified failed transfer recovery'
                }),
                response
            );

            assertRedirect(response, 'Invalid payout ID.');
        }
    }

    assert.equal(dependencyCalls, 0);
});

test('transfer initiation remains blocked when transfers are disabled', async () => {
    await withTransfersDisabled(async () => {
        const response = makeResponse();

        await controller.initiateTransfer(
            makeRequest('1'),
            response
        );

        assertRedirect(
            response,
            'Vendor transfers are currently disabled. No transfer was initiated.'
        );
    });

    assert.equal(dependencyCalls, 0);
});

test('OTP finalization rejects invalid OTPs before database access', async () => {
    await withTransfersDisabled(async () => {
        for (const otp of ['', '123', '123456789', '12ab56', '12 456']) {
            const response = makeResponse();

            await controller.finalizeTransfer(
                makeRequest('1', { otp }),
                response
            );

            assertRedirect(
                response,
                'Enter a valid numeric OTP.'
            );
        }
    });

    assert.equal(dependencyCalls, 0);
});

test('OTP finalization does not submit an OTP while transfers are disabled', async () => {
    await withTransfersDisabled(async () => {
        const response = makeResponse();

        await controller.finalizeTransfer(
            makeRequest('1', { otp: '123456' }),
            response
        );

        assertRedirect(
            response,
            'Vendor transfers are currently disabled. No OTP was submitted.'
        );
    });

    assert.equal(dependencyCalls, 0);
});

test('failed-transfer recovery rejects invalid reasons before database access', async () => {
    const invalidReasons = [
        '',
        'Too short',
        '   ',
        'x'.repeat(501)
    ];

    for (const reason of invalidReasons) {
        const response = makeResponse();

        await controller.releaseFailedTransferEarnings(
            makeRequest('1', { reason }),
            response
        );

        assertRedirect(
            response,
            'Provide a reason between 10 and 500 characters.'
        );
    }

    assert.equal(dependencyCalls, 0);
});

test('failed-transfer recovery rejects missing reasons before database access', async () => {
    const response = makeResponse();

    await controller.releaseFailedTransferEarnings(
        makeRequest('1', {}),
        response
    );

    assertRedirect(
        response,
        'Provide a reason between 10 and 500 characters.'
    );

    assert.equal(dependencyCalls, 0);
});

test('decimalToKobo converts exact naira amounts without floating point', () => {
    assert.equal(controller.decimalToKobo('1000'), 100000);
    assert.equal(controller.decimalToKobo('1000.5'), 100050);
    assert.equal(controller.decimalToKobo('1000.05'), 100005);
    assert.equal(controller.decimalToKobo('5850.00'), 585000);
});

test('decimalToKobo rejects invalid and unsafe amounts', () => {
    for (const value of [
        '',
        '0',
        '0.00',
        '-100',
        '1.234',
        '1.2.3',
        'abc',
        '1e3',
        '90071992547409.92'
    ]) {
        assert.throws(
            () => controller.decimalToKobo(value),
            /Invalid payout amount|outside the supported range/
        );
    }
});

test('all validation-only tests avoid database and Paystack calls', () => {
    assert.equal(dependencyCalls, 0);
});