'use strict';

const db = require('../models/database');

function redirectWithMessage(res, path, parameter, message) {
    return res.redirect(
        `${path}?${parameter}=${encodeURIComponent(message)}`
    );
}

// List only successfully paid orders containing items allocated to this vendor.
exports.listOrders = async (req, res) => {
    try {
        const [items] = await db.promise().execute(
            `SELECT
                voi.id AS vendor_order_item_id,
                voi.order_id,
                voi.product_name,
                voi.quantity,
                voi.item_subtotal,
                voi.discount_allocated,
                voi.commissionable_amount,
                voi.commission_amount,
                voi.vendor_amount,
                voi.fulfillment_status,
                o.order_reference,
                o.customer_name,
                o.created_at
             FROM vendor_order_items voi
             INNER JOIN orders o
                ON o.id = voi.order_id
             WHERE voi.vendor_id = ?
               AND EXISTS (
                    SELECT 1
                    FROM payments p
                    WHERE p.order_id = o.id
                      AND p.payment_status = 'success'
               )
             ORDER BY o.created_at DESC, voi.id DESC`,
            [req.vendor.id]
        );

        return res.render('vendor/orders', {
            vendor: req.vendor,
            vendorUser: req.vendorUser,
            items,
            message: req.query.message || '',
            error: req.query.error || ''
        });
    } catch (error) {
        console.error('Vendor order listing error:', error);
        return res.status(500).send('Unable to load vendor orders.');
    }
};


// Show an order only if it contains items allocated to this vendor.
// Other vendors' order items are never returned.
exports.orderDetails = async (req, res) => {
    const orderId = Number(req.params.id);

    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
        return res.status(404).send('Order not found.');
    }

    try {
        const [orders] = await db.promise().execute(
            `SELECT
                o.id,
                o.order_reference,
                o.customer_name,
                o.customer_email,
                o.customer_phone,
                o.created_at,
                o.order_status
             FROM orders o
             WHERE o.id = ?
               AND EXISTS (
                    SELECT 1
                    FROM vendor_order_items voi
                    WHERE voi.order_id = o.id
                      AND voi.vendor_id = ?
               )
               AND EXISTS (
                    SELECT 1
                    FROM payments p
                    WHERE p.order_id = o.id
                      AND p.payment_status = 'success'
               )
             LIMIT 1`,
            [orderId, req.vendor.id]
        );

        if (!orders.length) {
            return res.status(404).send('Order not found.');
        }

        const [items] = await db.promise().execute(
            `SELECT
                voi.id AS vendor_order_item_id,
                voi.product_name,
                voi.quantity,
                voi.item_subtotal,
                voi.discount_allocated,
                voi.commissionable_amount,
                voi.commission_percent,
                voi.commission_amount,
                voi.vendor_amount,
                voi.fulfillment_status,
                oi.product_size
             FROM vendor_order_items voi
             LEFT JOIN order_items oi
                ON oi.id = voi.order_item_id
             WHERE voi.order_id = ?
               AND voi.vendor_id = ?
             ORDER BY voi.id`,
            [orderId, req.vendor.id]
        );

        const [deliveries] = await db.promise().execute(
            `SELECT
                delivery_option,
                delivery_address,
                delivery_status,
                scheduled_date,
                delivery_notes
             FROM deliveries
             WHERE order_id = ?
             ORDER BY id DESC
             LIMIT 1`,
            [orderId]
        );

        return res.render('vendor/order-details', {
            vendor: req.vendor,
            vendorUser: req.vendorUser,
            order: orders[0],
            items,
            delivery: deliveries[0] || null,
            message: req.query.message || '',
            error: req.query.error || ''
        });
    } catch (error) {
        console.error('Vendor order details error:', error);
        return res.status(500).send('Unable to load order details.');
    }
};


// Vendors may only advance their own item fulfilment status one step at a time.
exports.updateFulfillmentStatus = async (req, res) => {
    const orderId = Number(req.params.orderId);
    const vendorOrderItemId = Number(req.params.vendorOrderItemId);
    const requestedStatus = String(req.body.status || '').trim();

    const detailsPath = `/vendor/orders/${orderId}`;

    if (
        !Number.isSafeInteger(orderId) ||
        orderId <= 0 ||
        !Number.isSafeInteger(vendorOrderItemId) ||
        vendorOrderItemId <= 0
    ) {
        return res.status(400).send('Invalid order item.');
    }

    const nextStatus = {
        pending: 'processing',
        processing: 'shipped',
        shipped: 'delivered'
    };

    let connection;

    try {
        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        const [rows] = await connection.execute(
            `SELECT
                id,
                fulfillment_status
             FROM vendor_order_items
             WHERE id = ?
               AND order_id = ?
               AND vendor_id = ?
             FOR UPDATE`,
            [
                vendorOrderItemId,
                orderId,
                req.vendor.id
            ]
        );

        if (!rows.length) {
            await connection.rollback();

            return redirectWithMessage(
                res,
                '/vendor/orders',
                'error',
                'That order item does not belong to your vendor account.'
            );
        }


        const [paidOrders] = await connection.execute(
    `SELECT o.id
     FROM orders o
     INNER JOIN payments p
        ON p.order_id = o.id
       AND p.payment_status = 'success'
     WHERE o.id = ?
     LIMIT 1
     FOR UPDATE`,
    [orderId]
);

if (!paidOrders.length) {
    await connection.rollback();

    return redirectWithMessage(
        res,
        '/vendor/orders',
        'error',
        'This order has no confirmed successful payment.'
    );
}

        const currentStatus = rows[0].fulfillment_status;

        // Repeated submissions of the current status are harmless.
        if (requestedStatus === currentStatus) {
            await connection.commit();

            return redirectWithMessage(
                res,
                detailsPath,
                'message',
                'This item already has that fulfilment status.'
            );
        }

        if (nextStatus[currentStatus] !== requestedStatus) {
            await connection.rollback();

            return redirectWithMessage(
                res,
                detailsPath,
                'error',
                'That fulfilment status change is not permitted.'
            );
        }

        await connection.execute(
            `UPDATE vendor_order_items
             SET fulfillment_status = ?
             WHERE id = ?
               AND order_id = ?
               AND vendor_id = ?`,
            [
                requestedStatus,
                vendorOrderItemId,
                orderId,
                req.vendor.id
            ]
        );

        await connection.execute(
            `INSERT INTO vendor_audit_logs
                (
                    vendor_id,
                    actor_user_id,
                    actor_role,
                    action,
                    entity_type,
                    entity_id,
                    details,
                    ip_address
                )
             VALUES (?, ?, 'vendor', ?, 'vendor_order_item', ?, ?, ?)`,
            [
                req.vendor.id,
                req.vendorUser.id,
                `fulfillment_${requestedStatus}`,
                String(vendorOrderItemId),
                JSON.stringify({
                    order_id: orderId,
                    previous_status: currentStatus,
                    new_status: requestedStatus
                }),
                req.ip || null
            ]
        );

        await connection.commit();

        return redirectWithMessage(
            res,
            detailsPath,
            'message',
            `Item status updated to ${requestedStatus}.`
        );

    } catch (error) {
        if (connection) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Vendor order rollback error:', rollbackError);
            }
        }

        console.error('Vendor fulfilment update error:', error);

        return redirectWithMessage(
            res,
            detailsPath,
            'error',
            'Unable to update item status. Please try again.'
        );

    } finally {
        if (connection) {
            connection.release();
        }
    }
};
