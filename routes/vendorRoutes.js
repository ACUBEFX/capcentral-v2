
'use strict';

const express = require('express');
const router = express.Router();

const vendorController = require('../controllers/vendorController');
const vendorProductController = require('../controllers/vendorProductController');

const requireVendor = require('../middlewares/vendorMiddleware');

const {
    generateToken
} = require('../middlewares/csrfProtection');

const {
    upload,
    verifyUploadCsrf
} = require('../middlewares/vendorProductUpload');

// CSRF token for vendor pages.
router.use('/vendor', (req, res, next) => {
    res.locals.csrfToken = generateToken(req);
    next();
});

// Vendor authentication.
router.get('/vendor/login', vendorController.renderLogin);
router.post('/vendor/login', vendorController.login);
router.post('/vendor/logout', vendorController.logout);

// Vendor dashboard.
router.get(
    '/vendor/dashboard',
    requireVendor,
    vendorController.dashboard
);

// Product listing.
router.get(
    '/vendor/products',
    requireVendor,
    vendorProductController.listProducts
);

// Add product form.
router.get(
    '/vendor/products/add',
    requireVendor,
    vendorProductController.renderAddProduct
);

// Create product with image upload.
router.post(
    '/vendor/products/add',
    requireVendor,
    upload.single('product_image'),
    verifyUploadCsrf,
    vendorProductController.addProduct
);

// Edit product form.
router.get(
    '/vendor/products/:id/edit',
    requireVendor,
    vendorProductController.renderEditProduct
);

// Update product with optional replacement image.
router.post(
    '/vendor/products/:id/edit',
    requireVendor,
    upload.single('product_image'),
    verifyUploadCsrf,
    vendorProductController.updateProduct
);

// Activate or deactivate product.
router.post(
    '/vendor/products/:id/toggle',
    requireVendor,
    vendorProductController.toggleProduct
);

// Update product stock.
router.post(
    '/vendor/products/:id/stock',
    requireVendor,
    vendorProductController.updateStock
);

module.exports = router;
