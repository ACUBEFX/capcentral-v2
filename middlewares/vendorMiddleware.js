'use strict';

const db = require('../models/database');

async function requireVendor(req, res, next) {
    if (!req.session || !req.session.user || !req.session.user.id) {
        return res.redirect('/vendor/login');
    }

    try {
        const [rows] = await db.promise().execute(
            `SELECT
                s.id AS user_id,
                s.username,
                s.email,
                s.is_verified,
                s.is_active,
                s.is_admin,
                v.id AS vendor_id,
                v.business_name,
                v.business_description,
                v.status AS vendor_status
             FROM signup s
             INNER JOIN vendors v ON v.user_id = s.id
             WHERE s.id = ?
             LIMIT 1`,
            [req.session.user.id]
        );

        if (!rows.length) {
            return res.redirect('/vendor/login');
        }

        const account = rows[0];

        if (!account.is_active || !account.is_verified || account.is_admin) {
            return res.redirect('/vendor/login?status=unavailable');
        }

        if (account.vendor_status !== 'approved') {
            return res.redirect(
                `/vendor/login?status=${encodeURIComponent(account.vendor_status)}`
            );
        }

        req.vendorUser = {
            id: account.user_id,
            username: account.username,
            email: account.email
        };

        req.vendor = {
            id: account.vendor_id,
            business_name: account.business_name,
            business_description: account.business_description,
            status: account.vendor_status
        };

        return next();
    } catch (error) {
        console.error('Vendor authentication error:', error);
        return res.status(500).send('Unable to verify vendor access.');
    }
}

module.exports = requireVendor;
