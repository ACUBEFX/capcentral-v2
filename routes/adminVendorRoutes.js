'use strict';

const express = require('express');
const router = express.Router();

const requireAdmin = require('../middlewares/adminMiddleware');
const vendorController = require('../controllers/adminVendorController');
const payoutController = require('../controllers/adminVendorPayoutController');
const transferController = require('../controllers/adminVendorTransferController');

router.get('/admin/vendors', requireAdmin, vendorController.listVendors);
router.post('/admin/vendors', requireAdmin, vendorController.createVendor);
router.post('/admin/vendors/:id/edit', requireAdmin, vendorController.updateVendor);
router.post('/admin/vendors/:id/status', requireAdmin, vendorController.updateVendorStatus);

router.get(
    '/admin/vendor-bank-accounts',
    requireAdmin,
    vendorController.listBankAccounts
);

router.post(
    '/admin/vendor-bank-accounts/:id/approve',
    requireAdmin,
    vendorController.approveBankAccount
);

router.post(
    '/admin/vendor-bank-accounts/:id/create-recipient',
    requireAdmin,
    vendorController.createBankAccountRecipient
);

router.post(
    '/admin/vendor-bank-accounts/:id/reject',
    requireAdmin,
    vendorController.rejectBankAccount
);


// Vendor payout administration.
router.get(
    '/admin/vendor-payouts',
    requireAdmin,
    payoutController.listPayouts
);

router.post(
    '/admin/vendor-payouts/:id/approve',
    requireAdmin,
    payoutController.approvePayout
);

router.post(
    '/admin/vendor-payouts/:id/transfer',
    requireAdmin,
    transferController.initiateTransfer
);

router.post(
    '/admin/vendor-payouts/:id/verify-transfer',
    requireAdmin,
    transferController.verifyTransfer
);

router.post(
    '/admin/vendor-payouts/:id/finalize-transfer',
    requireAdmin,
    transferController.finalizeTransfer
);

router.post(
    '/admin/vendor-payouts/:id/reject',
    requireAdmin,
    payoutController.rejectPayout
);

router.post(
    '/admin/vendor-payouts/:id/release-failed-earnings',
    requireAdmin,
    transferController.releaseFailedTransferEarnings
);

module.exports = router;
