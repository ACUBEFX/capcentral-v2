
'use strict';

const bcrypt = require('bcryptjs');
const db = require('../models/database');
const { generateToken } = require('../middlewares/csrfProtection');

function renderLogin(req, res) {
    res.set('Cache-Control', 'no-store');

    const messages = {
        pending: 'Your vendor account is awaiting administrator approval.',
        rejected: 'Your vendor application was rejected. Please contact the administrator.',
        suspended: 'Your vendor account is currently suspended. Please contact the administrator.',
        unavailable: 'This account is not currently eligible for vendor access.'
    };

    return res.render('vendor/login', {
        csrfToken: generateToken(req),
        error: null,
        notice: messages[req.query.status] || null
    });
}

async function login(req, res) {
    const email = typeof req.body.email === 'string'
        ? req.body.email.trim().toLowerCase()
        : '';

    const password = typeof req.body.password === 'string'
        ? req.body.password
        : '';

    if (!email || !password) {
        return res.status(400).render('vendor/login', {
            csrfToken: generateToken(req),
            error: 'Enter your email address and password.',
            notice: null
        });
    }

    try {
        const [rows] = await db.promise().execute(
            `SELECT
                s.id,
                s.username,
                s.email,
                s.password,
                s.is_verified,
                s.is_active,
                s.is_admin,
                v.id AS vendor_id,
                v.status AS vendor_status
             FROM signup s
             INNER JOIN vendors v ON v.user_id = s.id
             WHERE LOWER(s.email) = ?
             LIMIT 1`,
            [email]
        );

        if (!rows.length) {
            return res.status(401).render('vendor/login', {
                csrfToken: generateToken(req),
                error: 'Invalid email or password.',
                notice: null
            });
        }

        const account = rows[0];
        const passwordMatches = await bcrypt.compare(password, account.password);

        if (!passwordMatches) {
            return res.status(401).render('vendor/login', {
                csrfToken: generateToken(req),
                error: 'Invalid email or password.',
                notice: null
            });
        }

        if (!account.is_active || !account.is_verified || account.is_admin) {
            return res.status(403).render('vendor/login', {
                csrfToken: generateToken(req),
                error: 'This account is not currently eligible for vendor access.',
                notice: null
            });
        }

        if (account.vendor_status !== 'approved') {
            const messages = {
                pending: 'Your vendor account is awaiting administrator approval.',
                rejected: 'Your vendor application was rejected. Please contact the administrator.',
                suspended: 'Your vendor account is suspended. Please contact the administrator.'
            };

            return res.status(403).render('vendor/login', {
                csrfToken: generateToken(req),
                error: messages[account.vendor_status] || 'Your vendor account is not approved.',
                notice: null
            });
        }

        req.session.regenerate((sessionError) => {
            if (sessionError) {
                console.error('Vendor session regeneration error:', sessionError);
                return res.status(500).render('vendor/login', {
                    csrfToken: generateToken(req),
                    error: 'Unable to start your session. Please try again.',
                    notice: null
                });
            }

            req.session.user = {
                id: account.id,
                username: account.username,
                email: account.email,
                role: 'vendor'
            };

            req.session.save((saveError) => {
                if (saveError) {
                    console.error('Vendor session save error:', saveError);
                    return res.status(500).send('Unable to save your session.');
                }

                return res.redirect('/vendor/dashboard');
            });
        });
    } catch (error) {
        console.error('Vendor login error:', error);

        return res.status(500).render('vendor/login', {
            csrfToken: generateToken(req),
            error: 'A server error occurred. Please try again.',
            notice: null
        });
    }
}

async function dashboard(req, res) {
    try {
        const vendorId = req.vendor.id;

        const [categories] = await db.promise().execute(
            `SELECT c.id, c.name
             FROM vendor_categories vc
             INNER JOIN categories c ON c.id = vc.category_id
             WHERE vc.vendor_id = ?
               AND vc.is_active = 1
             ORDER BY c.name ASC`,
            [vendorId]
        );

        // Only successfully paid orders contribute to revenue.
        const [summaryRows] = await db.promise().execute(
            `SELECT
                COALESCE(SUM(
                    CASE
                        WHEN voi.earnings_status <> 'reversed'
                         AND voi.fulfillment_status NOT IN ('cancelled', 'refunded')
                        THEN voi.item_subtotal
                        ELSE 0
                    END
                ), 0) AS gross_sales,

                COALESCE(SUM(
                    CASE
                        WHEN voi.earnings_status <> 'reversed'
                         AND voi.fulfillment_status NOT IN ('cancelled', 'refunded')
                        THEN voi.discount_allocated
                        ELSE 0
                    END
                ), 0) AS discounts,

                COALESCE(SUM(
                    CASE
                        WHEN voi.earnings_status <> 'reversed'
                         AND voi.fulfillment_status NOT IN ('cancelled', 'refunded')
                        THEN voi.commissionable_amount
                        ELSE 0
                    END
                ), 0) AS net_sales,

                COALESCE(SUM(
                    CASE
                        WHEN voi.earnings_status <> 'reversed'
                         AND voi.fulfillment_status NOT IN ('cancelled', 'refunded')
                        THEN voi.commission_amount
                        ELSE 0
                    END
                ), 0) AS platform_commission,

                COALESCE(SUM(
                    CASE
                        WHEN voi.earnings_status <> 'reversed'
                         AND voi.fulfillment_status NOT IN ('cancelled', 'refunded')
                        THEN voi.vendor_amount
                        ELSE 0
                    END
                ), 0) AS total_vendor_earnings,

                COALESCE(SUM(
                    CASE WHEN voi.earnings_status = 'pending'
                         THEN voi.vendor_amount ELSE 0 END
                ), 0) AS pending_earnings,

                COALESCE(SUM(
                    CASE WHEN voi.earnings_status = 'available'
                         THEN voi.vendor_amount ELSE 0 END
                ), 0) AS available_earnings,

                COALESCE(SUM(
                    CASE WHEN voi.earnings_status = 'paid'
                         THEN voi.vendor_amount ELSE 0 END
                ), 0) AS paid_earnings,

                COALESCE(SUM(
                    CASE WHEN voi.earnings_status = 'held'
                         THEN voi.vendor_amount ELSE 0 END
                ), 0) AS held_earnings,

                COALESCE(SUM(
                    CASE WHEN voi.earnings_status = 'reversed'
                         THEN voi.vendor_amount ELSE 0 END
                ), 0) AS reversed_earnings

             FROM vendor_order_items voi
             WHERE voi.vendor_id = ?
               AND EXISTS (
                   SELECT 1
                   FROM payments p
                   WHERE p.order_id = voi.order_id
                     AND p.payment_status = 'success'
               )`,
            [vendorId]
        );

        // Recent order and earnings history for this vendor only.
        const [recentItems] = await db.promise().execute(
            `SELECT
                voi.id,
                voi.order_id,
                o.order_reference,
                voi.product_name,
                voi.quantity,
                voi.item_subtotal,
                voi.discount_allocated,
                voi.commission_percent,
                voi.commission_amount,
                voi.vendor_amount,
                voi.fulfillment_status,
                voi.earnings_status,
                voi.created_at
             FROM vendor_order_items voi
             INNER JOIN orders o ON o.id = voi.order_id
             WHERE voi.vendor_id = ?
               AND EXISTS (
                   SELECT 1
                   FROM payments p
                   WHERE p.order_id = voi.order_id
                     AND p.payment_status = 'success'
               )
             ORDER BY voi.created_at DESC, voi.id DESC
             LIMIT 10`,
            [vendorId]
        );

        const summary = summaryRows[0] || {};

        return res.render('vendor/dashboard', {
            vendor: req.vendor,
            vendorUser: req.vendorUser,
            categories,
            summary,
            recentItems
        });

    } catch (error) {
        console.error('Vendor dashboard error:', error);
        return res.status(500).send('Unable to load your vendor dashboard.');
    }
}

function logout(req, res) {
    if (!req.session) {
        return res.redirect('/vendor/login');
    }

    req.session.destroy((error) => {
        if (error) {
            console.error('Vendor logout error:', error);
            return res.status(500).send('Unable to log out.');
        }

        res.clearCookie('connect.sid');
        return res.redirect('/vendor/login');
    });
}

module.exports = {
    renderLogin,
    login,
    dashboard,
    logout
};
