
-- ============================================================
-- CAPCENTRAL VENDOR MANAGEMENT SYSTEM
-- Migration: 010_vendor_management.sql
-- MySQL: 8.4+
-- Default platform commission: 10%
-- Non-destructive: creates new tables only.
-- ============================================================

-- 1. VENDORS

CREATE TABLE IF NOT EXISTS vendors (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT NOT NULL,
    business_name VARCHAR(255) NOT NULL,
    business_description TEXT DEFAULT NULL,
    status ENUM(
        'pending',
        'approved',
        'suspended',
        'rejected'
    ) NOT NULL DEFAULT 'pending',
    approved_by INT DEFAULT NULL,
    approved_at DATETIME DEFAULT NULL,
    rejection_reason TEXT DEFAULT NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_vendors_user (user_id),
    KEY idx_vendors_status (status),

    CONSTRAINT fk_vendors_user
        FOREIGN KEY (user_id) REFERENCES signup(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,

    CONSTRAINT fk_vendors_approved_by
        FOREIGN KEY (approved_by) REFERENCES signup(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- 2. VENDOR CATEGORY ASSIGNMENTS
-- Historical assignments are retained.
-- One active vendor per category.
-- Ownership checks are enforced by application code.

CREATE TABLE IF NOT EXISTS vendor_categories (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    vendor_id INT UNSIGNED NOT NULL,
    category_id INT NOT NULL,
    assigned_by INT DEFAULT NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ended_at DATETIME DEFAULT NULL,

    active_category_id INT
        GENERATED ALWAYS AS (
            CASE
                WHEN is_active = 1 THEN category_id
                ELSE NULL
            END
        ) STORED,

    PRIMARY KEY (id),
    UNIQUE KEY uq_vendor_active_category (active_category_id),
    KEY idx_vendor_categories_vendor (vendor_id),
    KEY idx_vendor_categories_category (category_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- 3. VENDOR BANK ACCOUNTS
-- Account numbers must be encrypted by application code.

CREATE TABLE IF NOT EXISTS vendor_bank_accounts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    vendor_id INT UNSIGNED NOT NULL,
    bank_name VARCHAR(150) NOT NULL,
    bank_code VARCHAR(30) NOT NULL,
    account_name VARCHAR(255) NOT NULL,
    encrypted_account_number VARBINARY(512) NOT NULL,
    encryption_iv BINARY(12) NOT NULL,
    encryption_auth_tag BINARY(16) NOT NULL,
    account_last4 CHAR(4) NOT NULL,
    paystack_recipient_code VARCHAR(150) DEFAULT NULL,

    verification_status ENUM(
        'pending',
        'verified',
        'rejected'
    ) NOT NULL DEFAULT 'pending',

    is_primary TINYINT(1) NOT NULL DEFAULT 0,

    active_primary_vendor_id INT UNSIGNED
        GENERATED ALWAYS AS (
            CASE
                WHEN is_primary = 1 THEN vendor_id
                ELSE NULL
            END
        ) STORED,

    reviewed_by INT DEFAULT NULL,
    reviewed_at DATETIME DEFAULT NULL,
    rejection_reason TEXT DEFAULT NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    KEY idx_vendor_bank_vendor (vendor_id),
    KEY idx_vendor_bank_status (verification_status),
    KEY idx_vendor_bank_recipient (paystack_recipient_code),
    UNIQUE KEY uq_vendor_primary_bank (active_primary_vendor_id)
 
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- 4. COMMISSION SETTINGS
-- Only one active global commission setting at a time.

CREATE TABLE IF NOT EXISTS vendor_commission_settings (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    commission_percent DECIMAL(5,2) NOT NULL DEFAULT 10.00,
    is_active TINYINT(1) NOT NULL DEFAULT 1,

    active_slot TINYINT
        GENERATED ALWAYS AS (
            CASE WHEN is_active = 1 THEN 1 ELSE NULL END
        ) STORED,

    effective_from DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_by INT DEFAULT NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_vendor_active_commission (active_slot),

    CONSTRAINT chk_vendor_commission_percent
        CHECK (
            commission_percent >= 0
            AND commission_percent <= 100
        ),

    CONSTRAINT fk_vendor_commission_creator
        FOREIGN KEY (created_by) REFERENCES signup(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


INSERT INTO vendor_commission_settings (
    commission_percent,
    is_active,
    effective_from
)
SELECT 10.00, 1, CURRENT_TIMESTAMP
WHERE NOT EXISTS (
    SELECT 1
    FROM vendor_commission_settings
    WHERE is_active = 1
);


-- 5. VENDOR ORDER ITEMS
-- Financial values are historical snapshots.

CREATE TABLE IF NOT EXISTS vendor_order_items (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    order_item_id INT UNSIGNED NOT NULL,
    order_id INT UNSIGNED NOT NULL,
    vendor_id INT UNSIGNED NOT NULL,
    category_id INT DEFAULT NULL,
    category_name VARCHAR(100) NOT NULL,
    product_id VARCHAR(100) DEFAULT NULL,
    product_name VARCHAR(255) NOT NULL,

    quantity INT UNSIGNED NOT NULL,
    item_subtotal DECIMAL(10,2) NOT NULL,
    discount_allocated DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    commissionable_amount DECIMAL(10,2) NOT NULL,
    commission_percent DECIMAL(5,2) NOT NULL,
    commission_amount DECIMAL(10,2) NOT NULL,
    vendor_amount DECIMAL(10,2) NOT NULL,

    fulfillment_status ENUM(
        'pending',
        'processing',
        'shipped',
        'delivered',
        'cancelled',
        'refunded'
    ) NOT NULL DEFAULT 'pending',

    earnings_status ENUM(
        'pending',
        'available',
        'held',
        'paid',
        'reversed'
    ) NOT NULL DEFAULT 'pending',

    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_vendor_order_item (order_item_id),
    KEY idx_vendor_order (vendor_id, order_id),
    KEY idx_vendor_earnings (vendor_id, earnings_status),
    KEY idx_vendor_fulfillment (vendor_id, fulfillment_status),

    CONSTRAINT fk_vendor_order_item
        FOREIGN KEY (order_item_id) REFERENCES order_items(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,

    CONSTRAINT fk_vendor_order
        FOREIGN KEY (order_id) REFERENCES orders(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,

    CONSTRAINT fk_vendor_order_owner
        FOREIGN KEY (vendor_id) REFERENCES vendors(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,

    CONSTRAINT fk_vendor_order_category
        FOREIGN KEY (category_id) REFERENCES categories(id)
        ON DELETE SET NULL ON UPDATE CASCADE,

    CONSTRAINT chk_vendor_order_amounts
        CHECK (
            item_subtotal >= 0
            AND discount_allocated >= 0
            AND commissionable_amount >= 0
            AND commission_amount >= 0
            AND vendor_amount >= 0
            AND commission_percent >= 0
            AND commission_percent <= 100
        )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- 6. VENDOR PAYOUTS

CREATE TABLE IF NOT EXISTS vendor_payouts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    vendor_id INT UNSIGNED NOT NULL,
    bank_account_id BIGINT UNSIGNED NOT NULL,
    payout_reference VARCHAR(100) NOT NULL,
    transfer_code VARCHAR(150) DEFAULT NULL,
    amount DECIMAL(12,2) NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'NGN',

    status ENUM(
        'pending',
        'approved',
        'processing',
        'success',
        'failed',
        'reversed',
        'cancelled'
    ) NOT NULL DEFAULT 'pending',

    requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    approved_by INT DEFAULT NULL,
    approved_at DATETIME DEFAULT NULL,
    processed_at DATETIME DEFAULT NULL,
    failure_reason TEXT DEFAULT NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_vendor_payout_reference (payout_reference),
    UNIQUE KEY uq_vendor_transfer_code (transfer_code),
    KEY idx_vendor_payout_status (vendor_id, status),

    CONSTRAINT fk_vendor_payout_vendor
        FOREIGN KEY (vendor_id) REFERENCES vendors(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,

    CONSTRAINT fk_vendor_payout_bank
        FOREIGN KEY (bank_account_id) REFERENCES vendor_bank_accounts(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,

    CONSTRAINT fk_vendor_payout_approver
        FOREIGN KEY (approved_by) REFERENCES signup(id)
        ON DELETE SET NULL ON UPDATE CASCADE,

    CONSTRAINT chk_vendor_payout_amount
        CHECK (amount > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- 7. PAYOUT ITEM ALLOCATION
-- Prevents duplicate payment of the same earning.

CREATE TABLE IF NOT EXISTS vendor_payout_items (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    payout_id BIGINT UNSIGNED NOT NULL,
    vendor_order_item_id BIGINT UNSIGNED NOT NULL,
    amount DECIMAL(10,2) NOT NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_vendor_payout_earning (vendor_order_item_id),
    KEY idx_vendor_payout_items_payout (payout_id),

    CONSTRAINT fk_vendor_payout_item_payout
        FOREIGN KEY (payout_id) REFERENCES vendor_payouts(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,

    CONSTRAINT fk_vendor_payout_item_earning
        FOREIGN KEY (vendor_order_item_id)
        REFERENCES vendor_order_items(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,

    CONSTRAINT chk_vendor_payout_item_amount
        CHECK (amount > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


-- 8. VENDOR AUDIT LOGS

CREATE TABLE IF NOT EXISTS vendor_audit_logs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    vendor_id INT UNSIGNED DEFAULT NULL,
    actor_user_id INT DEFAULT NULL,

    actor_role ENUM(
        'admin',
        'vendor',
        'system'
    ) NOT NULL,

    action VARCHAR(100) NOT NULL,
    entity_type VARCHAR(100) NOT NULL,
    entity_id VARCHAR(100) DEFAULT NULL,
    details JSON DEFAULT NULL,
    ip_address VARCHAR(45) DEFAULT NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    KEY idx_vendor_audit_vendor (vendor_id),
    KEY idx_vendor_audit_actor (actor_user_id),
    KEY idx_vendor_audit_created (created_at),

    CONSTRAINT fk_vendor_audit_vendor
        FOREIGN KEY (vendor_id) REFERENCES vendors(id)
        ON DELETE SET NULL ON UPDATE CASCADE,

    CONSTRAINT fk_vendor_audit_actor
        FOREIGN KEY (actor_user_id) REFERENCES signup(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ============================================================
-- END OF MIGRATION
-- ============================================================
