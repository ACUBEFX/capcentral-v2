
'use strict';

const bcrypt = require('bcryptjs');
const db = require('../models/database');

function validId(value) {
    const id = Number(value);

    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function categoryIdsFrom(body) {
    const raw = body.category_ids;

    const values = raw === undefined
        ? []
        : Array.isArray(raw)
            ? raw
            : [raw];

    const ids = values.map(Number);

    if (ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
        throw new Error('Invalid category selection.');
    }

    return [...new Set(ids)];
}

/**
 * Assign categories to a vendor.
 * Each category can have only one active vendor.
 *
 * assignedBy is passed explicitly. Do not reference req here.
 */
async function assignCategories(
    connection,
    vendorId,
    categoryIds,
    assignedBy
) {
    if (categoryIds.length) {
        const placeholders = categoryIds.map(() => '?').join(',');

        const [categories] = await connection.query(
            `SELECT id
             FROM categories
             WHERE is_deleted = 0
               AND id IN (${placeholders})
             FOR UPDATE`,
            categoryIds
        );

        if (categories.length !== categoryIds.length) {
            throw new Error(
                'One or more selected categories are unavailable.'
            );
        }

        const [conflicts] = await connection.query(
            `SELECT c.name
             FROM vendor_categories vc
             INNER JOIN categories c
                ON c.id = vc.category_id
             WHERE vc.is_active = 1
               AND vc.vendor_id <> ?
               AND vc.category_id IN (${placeholders})`,
            [vendorId, ...categoryIds]
        );

        if (conflicts.length) {
            throw new Error(
                'These categories are already assigned to another vendor: ' +
                conflicts.map(row => row.name).join(', ')
            );
        }
    }

    const [current] = await connection.query(
        `SELECT category_id
         FROM vendor_categories
         WHERE vendor_id = ?
           AND is_active = 1
         FOR UPDATE`,
        [vendorId]
    );

    const selected = new Set(categoryIds);

    // Deactivate categories that are no longer selected.
    for (const row of current) {
        if (!selected.has(Number(row.category_id))) {
            await connection.query(
                `UPDATE vendor_categories
                 SET is_active = 0,
                     ended_at = NOW()
                 WHERE vendor_id = ?
                   AND category_id = ?
                   AND is_active = 1`,
                [vendorId, row.category_id]
            );
        }
    }

    // Insert newly selected categories.
    for (const categoryId of categoryIds) {
        const alreadyAssigned = current.some(
            row => Number(row.category_id) === categoryId
        );

        if (!alreadyAssigned) {
            await connection.query(
                `INSERT INTO vendor_categories
                    (vendor_id, category_id, assigned_by, is_active)
                 VALUES (?, ?, ?, 1)`,
                [vendorId, categoryId, assignedBy]
            );
        }
    }
}

/**
 * List vendors and available categories.
 */
exports.listVendors = async (req, res) => {
    try {
        const [vendors] = await db.promise().query(`
            SELECT
                v.id AS vendor_id,
                v.user_id,
                v.business_name,
                v.business_description,
                v.status,
                v.created_at,
                v.approved_at,
                s.username,
                s.email,
                s.is_active,

                GROUP_CONCAT(
                    DISTINCT c.name
                    ORDER BY c.name
                    SEPARATOR ', '
                ) AS assigned_categories,

                GROUP_CONCAT(
                    DISTINCT vc.category_id
                    ORDER BY vc.category_id
                    SEPARATOR ','
                ) AS assigned_category_ids

            FROM vendors v

            INNER JOIN signup s
                ON s.id = v.user_id

            LEFT JOIN vendor_categories vc
                ON vc.vendor_id = v.id
                AND vc.is_active = 1

            LEFT JOIN categories c
                ON c.id = vc.category_id

            GROUP BY
                v.id,
                v.user_id,
                v.business_name,
                v.business_description,
                v.status,
                v.created_at,
                v.approved_at,
                s.username,
                s.email,
                s.is_active

            ORDER BY v.created_at DESC, v.id DESC
        `);

        const [categories] = await db.promise().query(`
            SELECT id, name
            FROM categories
            WHERE is_deleted = 0
            ORDER BY name ASC
        `);

        let notice = null;

        if (req.query.created === '1') {
            notice = 'Vendor account created successfully.';
        } else if (req.query.updated === '1') {
            notice = 'Vendor details updated successfully.';
        } else if (req.query.status === '1') {
            notice = 'Vendor status updated successfully.';
        }

        return res.render('admin/vendors', {
            admin: req.admin,
            vendors,
            categories,
            notice,
            error: null
        });

    } catch (error) {
        console.error('Admin vendor list error:', error);

        return res.status(500).send(
            'Unable to load vendor management.'
        );
    }
};

/**
 * Create a vendor account.
 * New vendors start with pending approval.
 */
exports.createVendor = async (req, res) => {
    const username = String(req.body.username || '').trim();

    const email = String(req.body.email || '')
        .trim()
        .toLowerCase();

    const businessName = String(
        req.body.business_name || ''
    ).trim();

    const description = String(
        req.body.business_description || ''
    ).trim();

    const password = typeof req.body.password === 'string'
        ? req.body.password
        : '';

    if (
        !username ||
        username.length > 255 ||
        !email ||
        email.length > 255 ||
        !businessName ||
        businessName.length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        password.length < 12 ||
        password.length > 128 ||
        description.length > 10000
    ) {
        return res.status(400).send(
            'Enter valid account details. The temporary password must be at least 12 characters.'
        );
    }

    let categoryIds;

    try {
        categoryIds = categoryIdsFrom(req.body);
    } catch (error) {
        return res.status(400).send(error.message);
    }

    const connection = await db.promise().getConnection();

    try {
        await connection.beginTransaction();

        const [existing] = await connection.query(
            `SELECT id
             FROM signup
             WHERE email = ?
             LIMIT 1
             FOR UPDATE`,
            [email]
        );

        if (existing.length) {
            await connection.rollback();

            return res.status(409).send(
                'An account with this email address already exists.'
            );
        }

        const passwordHash = await bcrypt.hash(password, 12);

        const [userResult] = await connection.query(
            `INSERT INTO signup
                (
                    username,
                    email,
                    password,
                    is_verified,
                    is_admin,
                    is_active
                )
             VALUES (?, ?, ?, 1, 0, 1)`,
            [
                username,
                email,
                passwordHash
            ]
        );

        const [vendorResult] = await connection.query(
            `INSERT INTO vendors
                (
                    user_id,
                    business_name,
                    business_description,
                    status
                )
             VALUES (?, ?, ?, 'pending')`,
            [
                userResult.insertId,
                businessName,
                description || null
            ]
        );

        await assignCategories(
            connection,
            vendorResult.insertId,
            categoryIds,
            req.admin.id
        );

        await connection.commit();

        return res.redirect('/admin/vendors?created=1');

    } catch (error) {
        await connection.rollback();

        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).send(
                'The email, username or category assignment already exists.'
            );
        }

        console.error('Create vendor error:', error);

        return res.status(400).send(
            error.message || 'Unable to create vendor account.'
        );

    } finally {
        connection.release();
    }
};

/**
 * Edit vendor business information and category assignments.
 */
exports.updateVendor = async (req, res) => {
    const vendorId = validId(req.params.id);

    const businessName = String(
        req.body.business_name || ''
    ).trim();

    const description = String(
        req.body.business_description || ''
    ).trim();

    if (
        !vendorId ||
        !businessName ||
        businessName.length > 255 ||
        description.length > 10000
    ) {
        return res.status(400).send(
            'Invalid vendor details.'
        );
    }

    let categoryIds;

    try {
        categoryIds = categoryIdsFrom(req.body);
    } catch (error) {
        return res.status(400).send(error.message);
    }

    const connection = await db.promise().getConnection();

    try {
        await connection.beginTransaction();

        const [vendors] = await connection.query(
            `SELECT id
             FROM vendors
             WHERE id = ?
             FOR UPDATE`,
            [vendorId]
        );

        if (!vendors.length) {
            await connection.rollback();

            return res.status(404).send(
                'Vendor not found.'
            );
        }

        await connection.query(
            `UPDATE vendors
             SET business_name = ?,
                 business_description = ?
             WHERE id = ?`,
            [
                businessName,
                description || null,
                vendorId
            ]
        );

        await assignCategories(
            connection,
            vendorId,
            categoryIds,
            req.admin.id
        );

        await connection.commit();

        return res.redirect('/admin/vendors?updated=1');

    } catch (error) {
        await connection.rollback();

        console.error('Update vendor error:', error);

        return res.status(400).send(
            error.message || 'Unable to update vendor.'
        );

    } finally {
        connection.release();
    }
};

/**
 * Approve, reject, suspend or return a vendor to pending.
 */
exports.updateVendorStatus = async (req, res) => {
    const vendorId = validId(req.params.id);

    const status = String(
        req.body.status || ''
    ).trim();

    const allowed = [
        'pending',
        'approved',
        'rejected',
        'suspended'
    ];

    const rejectionReason = String(
        req.body.rejection_reason || ''
    ).trim();

    if (!vendorId || !allowed.includes(status)) {
        return res.status(400).send(
            'Invalid vendor status.'
        );
    }

    if (
        status === 'rejected' &&
        rejectionReason.length > 2000
    ) {
        return res.status(400).send(
            'Rejection reason is too long.'
        );
    }

    try {
        const [result] = await db.promise().execute(
            `UPDATE vendors
             SET
                status = ?,

                approved_by = CASE
                    WHEN ? = 'approved' THEN ?
                    ELSE approved_by
                END,

                approved_at = CASE
                    WHEN ? = 'approved'
                    THEN COALESCE(approved_at, NOW())
                    ELSE approved_at
                END,

                rejection_reason = CASE
                    WHEN ? = 'rejected' THEN ?
                    WHEN ? = 'approved' THEN NULL
                    ELSE rejection_reason
                END

             WHERE id = ?`,
            [
                status,
                status,
                req.admin.id,
                status,
                status,
                rejectionReason || null,
                status,
                vendorId
            ]
        );

        if (!result.affectedRows) {
            return res.status(404).send(
                'Vendor not found.'
            );
        }

        return res.redirect('/admin/vendors?status=1');

    } catch (error) {
        console.error('Update vendor status error:', error);

        return res.status(500).send(
            'Unable to update vendor status.'
        );
    }
};
