
'use strict';

const db = require('../models/database');
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const UPLOAD_DIR = path.join(
    __dirname,
    '..',
    'public',
    'uploads',
    'vendor-products'
);

const validCapTypes = [
    'Zanna Bukar',
    'Bongol',
    'Atiku',
    'Tinubu/Fila',
    'Miyaram',
    'Kindea',
    'Tangaran',
    'Tonak'
];

function isValidText(value, maxLength) {
    return (
        typeof value === 'string' &&
        value.trim().length > 0 &&
        value.trim().length <= maxLength
    );
}

function isValidOptionalText(value, maxLength) {
    return (
        value === undefined ||
        value === null ||
        (
            typeof value === 'string' &&
            value.length <= maxLength
        )
    );
}

function isValidPrice(value) {
    const text = String(value ?? '').trim();

    if (!/^\d+(\.\d{1,2})?$/.test(text)) {
        return false;
    }

    const amount = Number(text);

    return Number.isFinite(amount) &&
        amount >= 0 &&
        amount <= 99999999.99;
}

function isValidStock(value) {
    return (
        /^\d+$/.test(String(value ?? '').trim()) &&
        Number.isSafeInteger(Number(value)) &&
        Number(value) >= 0 &&
        Number(value) <= 4294967295
    );
}

function parseSizes(value) {
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch (error) {
            return [];
        }
    }

    return Array.isArray(value)
        ? value.map(size => String(size).trim()).filter(Boolean)
        : [];
}

function requiredSizes(category, template, sizes, capType) {
    if (String(category).trim().toLowerCase() === 'caps') {
        return capType === 'Tonak'
            ? ['50', '51', '52', '53', '54', '55']
            : [
                '22',
                '22\u00BD',
                '23',
                '23\u2153',
                '24\u00BD',
                '25'
            ];
    }

    return template === 'size-select'
        ? parseSizes(sizes)
        : [];
}

function toArray(value) {
    if (value === undefined || value === null) {
        return [];
    }

    return Array.isArray(value) ? value : [value];
}

function parseVariantInput(body, sizes) {
    const submittedSizes = toArray(body.variant_size)
        .map(value => String(value).trim());

    const prices = toArray(body.variant_price);
    const stocks = toArray(body.variant_stock);

    if (
        submittedSizes.length !== sizes.length ||
        prices.length !== sizes.length ||
        stocks.length !== sizes.length
    ) {
        throw new Error('Please provide a price and stock quantity for every required size.');
    }

    if (new Set(submittedSizes).size !== submittedSizes.length) {
        throw new Error('Duplicate product sizes are not allowed.');
    }

    const submittedSet = new Set(submittedSizes);

    if (
        submittedSizes.some(size => !sizes.includes(size)) ||
        sizes.some(size => !submittedSet.has(size))
    ) {
        throw new Error('The submitted product sizes do not match the category requirements.');
    }

    return sizes.map(size => {
        const index = submittedSizes.indexOf(size);
        const price = String(prices[index] ?? '').trim();
        const stock = String(stocks[index] ?? '').trim();

        if (!isValidPrice(price) || !isValidStock(stock)) {
            throw new Error(`Invalid price or stock quantity for size ${size}.`);
        }

        return {
            size,
            price: Number(price),
            stock: Number(stock)
        };
    });
}

async function getAssignedCategories(connection, vendorId) {
    const [rows] = await connection.execute(
        `SELECT
            c.id,
            c.name,
            c.slug,
            c.template,
            c.sizes
         FROM vendor_categories vc
         INNER JOIN categories c ON c.id = vc.category_id
         WHERE vc.vendor_id = ?
           AND vc.is_active = 1
           AND c.is_deleted = 0
         ORDER BY c.name ASC`,
        [vendorId]
    );

    return rows.map(category => ({
        ...category,
        sizes: parseSizes(category.sizes)
    }));
}

async function getAssignedCategoryForUpdate(
    connection,
    vendorId,
    categoryName
) {
    const [rows] = await connection.execute(
        `SELECT
            c.id,
            c.name,
            c.template,
            c.sizes
         FROM categories c
         INNER JOIN vendor_categories vc
            ON vc.category_id = c.id
         WHERE vc.vendor_id = ?
           AND vc.is_active = 1
           AND c.is_deleted = 0
           AND LOWER(TRIM(c.name)) = LOWER(TRIM(?))
         LIMIT 1
         FOR UPDATE`,
        [vendorId, categoryName]
    );

    return rows[0] || null;
}

async function getOwnedProduct(
    connection,
    vendorId,
    productId,
    lock = false
) {
    const sql = `
        SELECT
            p.id,
            p.product_code,
            p.name,
            p.description,
            p.category,
            p.cap_type,
            p.price,
            p.stock_quantity,
            p.image_url,
            p.is_active
        FROM products p
        INNER JOIN categories c
            ON LOWER(TRIM(c.name)) = LOWER(TRIM(p.category))
        INNER JOIN vendor_categories vc
            ON vc.category_id = c.id
        WHERE p.id = ?
          AND vc.vendor_id = ?
          AND vc.is_active = 1
          AND c.is_deleted = 0
        LIMIT 1
        ${lock ? 'FOR UPDATE' : ''}
    `;

    const [rows] = await connection.execute(
        sql,
        [productId, vendorId]
    );

    return rows[0] || null;
}

async function loadVariants(connection, productId, lock = false) {
    const [rows] = await connection.execute(
        `SELECT
            id,
            product_id,
            size,
            price,
            stock_quantity,
            is_active
         FROM product_variants
         WHERE product_id = ?
         ORDER BY size ASC
         ${lock ? 'FOR UPDATE' : ''}`,
        [productId]
    );

    return rows;
}

async function writeAudit(
    connection,
    req,
    action,
    entityType,
    entityId,
    details = {}
) {
    await connection.execute(
        `INSERT INTO vendor_audit_logs (
            vendor_id,
            actor_user_id,
            actor_role,
            action,
            entity_type,
            entity_id,
            details,
            ip_address
         ) VALUES (?, ?, 'vendor', ?, ?, ?, ?, ?)`,
        [
            req.vendor.id,
            req.vendorUser.id,
            action,
            entityType,
            entityId === null ? null : String(entityId),
            JSON.stringify(details),
            req.ip || null
        ]
    );
}

async function recordStockMovement(
    connection,
    product,
    variant,
    previousStock,
    newStock,
    reason
) {
    const change = newStock - previousStock;

    if (change === 0) {
        return;
    }

    await connection.execute(
        `INSERT INTO stock_movements (
            product_code,
            variant_id,
            variant_size,
            change_quantity,
            previous_quantity,
            new_quantity,
            reason,
            order_reference,
            admin_user_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        [
            product.product_code,
            variant ? variant.id : null,
            variant ? variant.size : null,
            change,
            previousStock,
            newStock,
            reason
        ]
    );
}

async function saveProductImage(file) {
    if (!file || !file.buffer) {
        return null;
    }

    const image = sharp(file.buffer, {
        limitInputPixels: 40000000
    });

    const metadata = await image.metadata();

    if (!['jpeg', 'png', 'webp'].includes(metadata.format)) {
        throw new Error('The uploaded image must be a valid JPG, PNG or WebP image.');
    }

    const filename = `${crypto.randomUUID()}.webp`;

    await fs.mkdir(UPLOAD_DIR, { recursive: true });

    const output = await image
        .rotate()
        .resize({
            width: 1600,
            height: 1600,
            fit: 'inside',
            withoutEnlargement: true
        })
        .webp({ quality: 82 })
        .toBuffer();

    await fs.writeFile(
        path.join(UPLOAD_DIR, filename),
        output,
        { flag: 'wx' }
    );

    return `/uploads/vendor-products/${filename}`;
}

async function deleteProductImage(imageUrl) {
    if (
        typeof imageUrl !== 'string' ||
        !imageUrl.startsWith('/uploads/vendor-products/')
    ) {
        return;
    }

    const filename = path.basename(imageUrl);

    if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/i.test(filename)
    ) {
        return;
    }

    const filePath = path.resolve(UPLOAD_DIR, filename);

    if (path.dirname(filePath) !== path.resolve(UPLOAD_DIR)) {
        return;
    }

    await fs.unlink(filePath).catch(error => {
        if (error.code !== 'ENOENT') {
            console.error('Unable to remove old vendor product image:', error);
        }
    });
}

function validProductId(value) {
    return /^\d+$/.test(String(value)) &&
        Number.isSafeInteger(Number(value)) &&
        Number(value) > 0;
}

// --------------------------------------------------
// PRODUCT LIST
// --------------------------------------------------

exports.listProducts = async (req, res) => {
    try {
        const [products] = await db.promise().execute(
            `SELECT
                p.id,
                p.product_code,
                p.name,
                p.description,
                p.category,
                p.cap_type,
                p.price,
                p.stock_quantity,
                p.image_url,
                p.is_active
             FROM products p
             INNER JOIN categories c
                ON LOWER(TRIM(c.name)) = LOWER(TRIM(p.category))
             INNER JOIN vendor_categories vc
                ON vc.category_id = c.id
             WHERE vc.vendor_id = ?
               AND vc.is_active = 1
               AND c.is_deleted = 0
             ORDER BY p.category ASC, p.name ASC`,
            [req.vendor.id]
        );

        const productIds = products.map(product => product.id);

        let variants = [];

        if (productIds.length) {
            const placeholders = productIds.map(() => '?').join(',');

            const [rows] = await db.promise().execute(
                `SELECT
                    id,
                    product_id,
                    size,
                    price,
                    stock_quantity,
                    is_active
                 FROM product_variants
                 WHERE product_id IN (${placeholders})
                 ORDER BY product_id ASC, size ASC`,
                productIds
            );

            variants = rows;
        }

        const variantsByProduct = {};

        variants.forEach(variant => {
            if (!variantsByProduct[variant.product_id]) {
                variantsByProduct[variant.product_id] = [];
            }

            variantsByProduct[variant.product_id].push({
                ...variant,
                price: Number(variant.price),
                stock_quantity: Number(variant.stock_quantity)
            });
        });

        products.forEach(product => {
            product.price = Number(product.price);
            product.stock_quantity = Number(product.stock_quantity);
            product.variants = variantsByProduct[product.id] || [];
        });

        return res.render('vendor/products', {
            products,
            vendor: req.vendor,
            csrfToken: res.locals.csrfToken,
            message: null,
            error: null
        });
    } catch (error) {
        console.error('Vendor product listing error:', error);
        return res.status(500).send('Unable to load your products.');
    }
};

// --------------------------------------------------
// ADD PRODUCT FORM
// --------------------------------------------------

exports.renderAddProduct = async (req, res) => {
    try {
        const categories = await getAssignedCategories(
            db.promise(),
            req.vendor.id
        );

        return res.render('vendor/product-form', {
            vendor: req.vendor,
            categories,
            product: null,
            variants: [],
            csrfToken: res.locals.csrfToken,
            error: null
        });
    } catch (error) {
        console.error('Vendor add product form error:', error);
        return res.status(500).send('Unable to load the product form.');
    }
};

// --------------------------------------------------
// ADD PRODUCT
// --------------------------------------------------

exports.addProduct = async (req, res) => {
    let connection;
    let savedImage = null;
    let committed = false;

    try {
        const productCode = String(req.body.product_code || '').trim();
        const name = String(req.body.name || '').trim();
        const categoryName = String(req.body.category || '').trim();
        const description = req.body.description || null;

        if (!isValidText(productCode, 100)) {
            return res.status(400).send('Enter a valid product code.');
        }

        if (!isValidText(name, 255)) {
            return res.status(400).send('Enter a valid product name.');
        }

        if (!isValidText(categoryName, 100)) {
            return res.status(400).send('Select a valid product category.');
        }

        if (!isValidOptionalText(description, 5000)) {
            return res.status(400).send('The product description is too long.');
        }

        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        const category = await getAssignedCategoryForUpdate(
            connection,
            req.vendor.id,
            categoryName
        );

        if (!category) {
            throw new Error('You are not assigned to this product category.');
        }

        const capType = category.name.toLowerCase() === 'caps'
            ? String(req.body.cap_type || '').trim()
            : null;

        if (
            category.name.toLowerCase() === 'caps' &&
            !validCapTypes.includes(capType)
        ) {
            throw new Error('Select a valid cap type.');
        }

        const sizes = requiredSizes(
            category.name,
            category.template,
            category.sizes,
            capType
        );

        let variantInput = [];
        let productPrice;
        let productStock;

        if (sizes.length) {
            variantInput = parseVariantInput(req.body, sizes);

            productPrice = Math.min(
                ...variantInput.map(variant => variant.price)
            );

            productStock = variantInput.reduce(
                (total, variant) => total + variant.stock,
                0
            );
        } else {
            if (
                !isValidPrice(req.body.price) ||
                !isValidStock(req.body.stock_quantity)
            ) {
                throw new Error('Enter a valid product price and stock quantity.');
            }

            productPrice = Number(req.body.price);
            productStock = Number(req.body.stock_quantity);
        }

        savedImage = req.file
            ? await saveProductImage(req.file)
            : null;

        const [result] = await connection.execute(
            `INSERT INTO products (
                product_code,
                name,
                description,
                price,
                stock_quantity,
                image_url,
                category,
                cap_type,
                is_active
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
                productCode,
                name,
                description,
                productPrice,
                productStock,
                savedImage,
                category.name,
                capType
            ]
        );

        const product = {
            id: result.insertId,
            product_code: productCode
        };

        for (const variant of variantInput) {
            const [variantResult] = await connection.execute(
                `INSERT INTO product_variants (
                    product_id,
                    size,
                    price,
                    stock_quantity,
                    is_active
                 ) VALUES (?, ?, ?, ?, 1)`,
                [
                    product.id,
                    variant.size,
                    variant.price,
                    variant.stock
                ]
            );

            if (variant.stock > 0) {
                await recordStockMovement(
                    connection,
                    product,
                    {
                        id: variantResult.insertId,
                        size: variant.size
                    },
                    0,
                    variant.stock,
                    'Vendor product created'
                );
            }
        }

        if (!sizes.length && productStock > 0) {
            await recordStockMovement(
                connection,
                product,
                null,
                0,
                productStock,
                'Vendor product created'
            );
        }

        await writeAudit(
            connection,
            req,
            'product_created',
            'product',
            product.id,
            {
                product_code: productCode,
                name,
                category: category.name,
                variants: variantInput.length,
                image_uploaded: Boolean(savedImage)
            }
        );

        await connection.commit();
        committed = true;

        return res.redirect('/vendor/products');
    } catch (error) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Vendor add product error:', error);

        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).send('That product code already exists.');
        }

        return res.status(400).send(
            error.message || 'Unable to create the product.'
        );
    } finally {
        if (connection) {
            connection.release();
        }

        if (savedImage && !committed) {
            await deleteProductImage(savedImage);
        }
    }
};

// --------------------------------------------------
// EDIT PRODUCT FORM
// --------------------------------------------------

exports.renderEditProduct = async (req, res) => {
    try {
        if (!validProductId(req.params.id)) {
            return res.status(400).send('Invalid product ID.');
        }

        const connection = db.promise();

        const product = await getOwnedProduct(
            connection,
            req.vendor.id,
            Number(req.params.id)
        );

        if (!product) {
            return res.status(404).send('Product not found.');
        }

        const [categories, variants] = await Promise.all([
            getAssignedCategories(connection, req.vendor.id),
            loadVariants(connection, product.id)
        ]);

        product.price = Number(product.price);
        product.stock_quantity = Number(product.stock_quantity);

        return res.render('vendor/product-form', {
            vendor: req.vendor,
            categories,
            product,
            variants: variants.map(variant => ({
                ...variant,
                price: Number(variant.price),
                stock: Number(variant.stock_quantity),
                active: Boolean(variant.is_active)
            })),
            csrfToken: res.locals.csrfToken,
            error: null
        });
    } catch (error) {
        console.error('Vendor edit product form error:', error);
        return res.status(500).send('Unable to load the product.');
    }
};

// --------------------------------------------------
// UPDATE PRODUCT
// --------------------------------------------------

exports.updateProduct = async (req, res) => {
    let connection;
    let savedImage = null;
    let oldImage = null;
    let committed = false;

    try {
        if (!validProductId(req.params.id)) {
            return res.status(400).send('Invalid product ID.');
        }

        const productId = Number(req.params.id);
        const name = String(req.body.name || '').trim();
        const description = req.body.description || null;

        if (!isValidText(name, 255)) {
            return res.status(400).send('Enter a valid product name.');
        }

        if (!isValidOptionalText(description, 5000)) {
            return res.status(400).send('The product description is too long.');
        }

        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        const product = await getOwnedProduct(
            connection,
            req.vendor.id,
            productId,
            true
        );

        if (!product) {
            throw new Error('Product not found or no longer assigned to your account.');
        }

        oldImage = product.image_url;

        const category = await getAssignedCategoryForUpdate(
            connection,
            req.vendor.id,
            product.category
        );

        if (!category) {
            throw new Error('You no longer have access to this product category.');
        }

        if (
            req.body.category &&
            String(req.body.category).trim().toLowerCase() !==
            String(product.category).trim().toLowerCase()
        ) {
            throw new Error('Product categories cannot be changed here.');
        }

        const capType = category.name.toLowerCase() === 'caps'
            ? String(req.body.cap_type || '').trim()
            : null;

        if (
            category.name.toLowerCase() === 'caps' &&
            !validCapTypes.includes(capType)
        ) {
            throw new Error('Select a valid cap type.');
        }

        const sizes = requiredSizes(
            category.name,
            category.template,
            category.sizes,
            capType
        );

        const existingVariants = await loadVariants(
            connection,
            productId,
            true
        );

        let variantInput = [];
        let productPrice;
        let productStock;

        if (sizes.length) {
            variantInput = parseVariantInput(req.body, sizes);

            const requiredSet = new Set(sizes);

            for (const oldVariant of existingVariants) {
                if (
                    !requiredSet.has(oldVariant.size) &&
                    Number(oldVariant.stock_quantity) > 0
                ) {
                    throw new Error(
                        `Size ${oldVariant.size} still has stock. Sell or adjust that stock before removing the size.`
                    );
                }
            }

            productPrice = Math.min(
                ...variantInput.map(variant => variant.price)
            );

            productStock = variantInput.reduce(
                (total, variant) => total + variant.stock,
                0
            );
        } else {
            if (
                !isValidPrice(req.body.price) ||
                !isValidStock(req.body.stock_quantity)
            ) {
                throw new Error('Enter a valid product price and stock quantity.');
            }

            for (const oldVariant of existingVariants) {
                if (Number(oldVariant.stock_quantity) > 0) {
                    throw new Error(
                        'This product has variant stock. Adjust the variant stock before changing it to a standard product.'
                    );
                }
            }

            productPrice = Number(req.body.price);
            productStock = Number(req.body.stock_quantity);
        }

        savedImage = req.file
            ? await saveProductImage(req.file)
            : null;

        await connection.execute(
            `UPDATE products
             SET name = ?,
                 description = ?,
                 price = ?,
                 stock_quantity = ?,
                 image_url = ?,
                 cap_type = ?
             WHERE id = ?`,
            [
                name,
                description,
                productPrice,
                productStock,
                savedImage || product.image_url,
                capType,
                productId
            ]
        );

        const existingBySize = new Map(
            existingVariants.map(variant => [
                variant.size,
                variant
            ])
        );

        if (sizes.length) {
            const requiredSet = new Set(sizes);

            // Deactivate obsolete variants; never delete historical rows.
            for (const oldVariant of existingVariants) {
                if (!requiredSet.has(oldVariant.size)) {
                    await connection.execute(
                        `UPDATE product_variants
                         SET is_active = 0
                         WHERE id = ?`,
                        [oldVariant.id]
                    );
                }
            }

            for (const variant of variantInput) {
                const existing = existingBySize.get(variant.size);

                if (existing) {
                    const previousStock = Number(existing.stock_quantity);

                    await connection.execute(
                        `UPDATE product_variants
                         SET price = ?,
                             stock_quantity = ?,
                             is_active = 1
                         WHERE id = ?`,
                        [
                            variant.price,
                            variant.stock,
                            existing.id
                        ]
                    );

                    await recordStockMovement(
                        connection,
                        product,
                        existing,
                        previousStock,
                        variant.stock,
                        'Vendor product stock adjustment'
                    );
                } else {
                    const [result] = await connection.execute(
                        `INSERT INTO product_variants (
                            product_id,
                            size,
                            price,
                            stock_quantity,
                            is_active
                         ) VALUES (?, ?, ?, ?, 1)`,
                        [
                            productId,
                            variant.size,
                            variant.price,
                            variant.stock
                        ]
                    );

                    if (variant.stock > 0) {
                        await recordStockMovement(
                            connection,
                            product,
                            {
                                id: result.insertId,
                                size: variant.size
                            },
                            0,
                            variant.stock,
                            'Vendor variant created'
                        );
                    }
                }
            }
        } else {
            for (const oldVariant of existingVariants) {
                await connection.execute(
                    `UPDATE product_variants
                     SET is_active = 0
                     WHERE id = ?`,
                    [oldVariant.id]
                );
            }

            await recordStockMovement(
                connection,
                product,
                null,
                Number(product.stock_quantity),
                productStock,
                'Vendor product stock adjustment'
            );
        }

        await writeAudit(
            connection,
            req,
            'product_updated',
            'product',
            productId,
            {
                name,
                category: product.category,
                variants: variantInput.length,
                image_replaced: Boolean(savedImage)
            }
        );

        await connection.commit();
        committed = true;

        if (savedImage && oldImage) {
            await deleteProductImage(oldImage);
        }

        return res.redirect('/vendor/products');
    } catch (error) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Vendor update product error:', error);

        return res.status(
            error.message && error.message.includes('not found') ? 404 : 400
        ).send(error.message || 'Unable to update the product.');
    } finally {
        if (connection) {
            connection.release();
        }

        if (savedImage && !committed) {
            await deleteProductImage(savedImage);
        }
    }
};

// --------------------------------------------------
// ACTIVATE / DEACTIVATE PRODUCT
// --------------------------------------------------

exports.toggleProduct = async (req, res) => {
    let connection;

    try {
        if (!validProductId(req.params.id)) {
            return res.status(400).send('Invalid product ID.');
        }

        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        const product = await getOwnedProduct(
            connection,
            req.vendor.id,
            Number(req.params.id),
            true
        );

        if (!product) {
            throw new Error('Product not found or not assigned to your account.');
        }

        const newStatus = Number(product.is_active) === 1 ? 0 : 1;

        await connection.execute(
            `UPDATE products
             SET is_active = ?
             WHERE id = ?`,
            [newStatus, product.id]
        );

        await writeAudit(
            connection,
            req,
            newStatus ? 'product_activated' : 'product_deactivated',
            'product',
            product.id,
            {
                product_code: product.product_code,
                is_active: newStatus
            }
        );

        await connection.commit();

        return res.redirect('/vendor/products');
    } catch (error) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Vendor toggle product error:', error);

        return res.status(400).send(
            error.message || 'Unable to change product status.'
        );
    } finally {
        if (connection) {
            connection.release();
        }
    }
};

// --------------------------------------------------
// UPDATE STANDARD PRODUCT STOCK
// --------------------------------------------------

exports.updateStock = async (req, res) => {
    let connection;

    try {
        if (!validProductId(req.params.id)) {
            return res.status(400).send('Invalid product ID.');
        }

        if (!isValidStock(req.body.stock_quantity)) {
            return res.status(400).send('Enter a valid stock quantity.');
        }

        connection = await db.promise().getConnection();
        await connection.beginTransaction();

        const product = await getOwnedProduct(
            connection,
            req.vendor.id,
            Number(req.params.id),
            true
        );

        if (!product) {
            throw new Error('Product not found or not assigned to your account.');
        }

        const variants = await loadVariants(
            connection,
            product.id,
            true
        );

        if (variants.some(variant => Number(variant.is_active) === 1)) {
            throw new Error(
                'This product uses sizes. Update its stock through the product edit page.'
            );
        }

        const previousStock = Number(product.stock_quantity);
        const newStock = Number(req.body.stock_quantity);

        await connection.execute(
            `UPDATE products
             SET stock_quantity = ?
             WHERE id = ?`,
            [newStock, product.id]
        );

        await recordStockMovement(
            connection,
            product,
            null,
            previousStock,
            newStock,
            'Vendor stock adjustment'
        );

        await writeAudit(
            connection,
            req,
            'product_stock_updated',
            'product',
            product.id,
            {
                previous_stock: previousStock,
                new_stock: newStock
            }
        );

        await connection.commit();

        return res.redirect('/vendor/products');
    } catch (error) {
        if (connection) {
            await connection.rollback().catch(() => {});
        }

        console.error('Vendor stock update error:', error);

        return res.status(400).send(
            error.message || 'Unable to update product stock.'
        );
    } finally {
        if (connection) {
            connection.release();
        }
    }
};
