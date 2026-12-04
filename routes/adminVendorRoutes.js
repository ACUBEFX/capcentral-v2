'use strict';

const express = require('express');
const router = express.Router();

const requireAdmin = require('../middlewares/adminMiddleware');
const vendorController = require('../controllers/adminVendorController');

router.get('/admin/vendors', requireAdmin, vendorController.listVendors);
router.post('/admin/vendors', requireAdmin, vendorController.createVendor);
router.post('/admin/vendors/:id/edit', requireAdmin, vendorController.updateVendor);
router.post('/admin/vendors/:id/status', requireAdmin, vendorController.updateVendorStatus);

module.exports = router;
