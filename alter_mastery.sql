-- =====================================================================
-- DAY 10: MASTERING ALTER & SAFE SCHEMA EVOLUTION WITH DML
-- Target Engine: MySQL 8.x (8.0.23+ for INVISIBLE columns, InnoDB, utf8mb4)
-- Topics: Single-Pass Chained ALTER, ADD/RENAME/MODIFY/CHANGE/DROP,
--         INVISIBLE Columns & Indexes, CHECK NOT ENFORCED -> ENFORCED,
--         DEFAULT CHARSET vs CONVERT TO CHARACTER SET, ENUM Append,
--         DROP PK w/ AUTO_INCREMENT, Expand-Backfill-Enforce-Contract,
--         ALTER DATABASE & ALTER VIEW
-- =====================================================================

SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
SET SESSION lock_wait_timeout = 10;
SET @prev_safe_updates = @@SQL_SAFE_UPDATES;
SET SQL_SAFE_UPDATES = 0;

DROP DATABASE IF EXISTS alter_mastery_lab;
CREATE DATABASE alter_mastery_lab
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE alter_mastery_lab;

-- =====================================================================
-- 0. BASELINE TABLES
-- =====================================================================

CREATE TABLE users (
  user_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(40) NOT NULL UNIQUE,
  tier ENUM('FREE', 'PRO') NOT NULL DEFAULT 'FREE',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  internal_notes VARCHAR(255) NULL DEFAULT 'Onboarding pending'
) ENGINE=InnoDB;

INSERT INTO users (username, tier, internal_notes) VALUES
  ('sameer', 'PRO',  'Verified developer'),
  ('alice',  'FREE', 'Trial account'),
  ('rahul',  'PRO',  'Early adopter');

CREATE TABLE orders (
  order_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  order_status ENUM('PENDING', 'PAID') NOT NULL DEFAULT 'PENDING',
  amount DECIMAL(10, 2) NOT NULL,
  CONSTRAINT fk_ord_user FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE RESTRICT
) ENGINE=InnoDB;

INSERT INTO orders (user_id, order_status, amount) VALUES
  (1, 'PAID', 2499.00),
  (2, 'PENDING', 999.00);

-- =====================================================================
-- 1. SINGLE-PASS CHAINED ALTER, RENAME COLUMN, MODIFY, DEFAULT & INVISIBLE
-- =====================================================================

-- 1A. Instant single-column addition at end of table
ALTER TABLE users
  ADD COLUMN country_code CHAR(2) NOT NULL DEFAULT 'IN',
  ALGORITHM=INSTANT;

-- 1B. Chaining multiple alterations in ONE ALTER TABLE statement
ALTER TABLE orders
  ADD COLUMN coupon_code VARCHAR(20) NULL AFTER amount,
  ADD COLUMN shipping_fee DECIMAL(8, 2) NOT NULL DEFAULT 0.00,
  ADD INDEX idx_orders_status (order_status);

-- 1C. Clean column rename without restating type (MySQL 8.0+)
ALTER TABLE users
  RENAME COLUMN tier TO subscription_tier;

-- 1D. Fast metadata-only DEFAULT & INVISIBLE column toggle (MySQL 8.0.23+)
ALTER TABLE users
  ALTER COLUMN subscription_tier SET DEFAULT 'PRO',
  ALTER COLUMN internal_notes SET INVISIBLE;

-- Notice: `SELECT *` omits `internal_notes` while it is INVISIBLE!
SELECT * FROM users;
-- Explicit column name still reads `internal_notes`!
SELECT user_id, username, internal_notes FROM users;

ALTER TABLE users
  ALTER COLUMN internal_notes SET VISIBLE;

-- 1E. Safely widening a column (Always restate NOT NULL / DEFAULT; existing UNIQUE index is preserved)
ALTER TABLE users
  MODIFY COLUMN username VARCHAR(60) NOT NULL;

-- =====================================================================
-- 2. EXPAND -> BACKFILL (DML) -> ENFORCE -> CONTRACT WORKFLOW
-- =====================================================================

-- Step 1 (EXPAND - DDL): Add nullable column cleanly via INSTANT
ALTER TABLE users
  ADD COLUMN display_handle VARCHAR(64) NULL,
  ALGORITHM=INSTANT;

-- Step 2 (BACKFILL - DML): Populate existing rows before enforcing NOT NULL / UNIQUE
UPDATE users
SET display_handle = LOWER(CONCAT('@', username))
WHERE user_id > 0 AND display_handle IS NULL;

-- Step 3 (ENFORCE - DDL): Lock in NOT NULL and UNIQUE constraints cleanly
ALTER TABLE users
  MODIFY COLUMN display_handle VARCHAR(64) NOT NULL,
  ADD CONSTRAINT uq_users_handle UNIQUE (display_handle);

-- Step 4 (CANARY CONTRACT): Hide legacy column first, verify app, then DROP COLUMN
ALTER TABLE users ALTER COLUMN internal_notes SET INVISIBLE;
ALTER TABLE users DROP COLUMN internal_notes;

SELECT user_id, username, display_handle, subscription_tier, country_code FROM users;

-- =====================================================================
-- 3. ENUM APPEND & CHARSET TRAP (DEFAULT CHARSET vs CONVERT TO)
-- =====================================================================

-- 3A. Append new ENUM value at the END (fast metadata change, preserves 1-byte indices)
ALTER TABLE orders
  MODIFY COLUMN order_status ENUM('PENDING', 'PAID', 'SHIPPED', 'CANCELLED') NOT NULL DEFAULT 'PENDING';

-- 3B. Charset Conversion Pitfall Demo
CREATE TABLE legacy_notes (
  note_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  note_text VARCHAR(200) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

INSERT INTO legacy_notes (note_text) VALUES ('Legacy ASCII note');

-- ⚠️ TRAP: Changing DEFAULT CHARSET leaves existing `note_text` column as latin1!
ALTER TABLE legacy_notes DEFAULT CHARACTER SET utf8mb4;

SELECT COLUMN_NAME, CHARACTER_SET_NAME, COLLATION_NAME
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = 'alter_mastery_lab' AND TABLE_NAME = 'legacy_notes';

-- ✅ FIX: CONVERT TO CHARACTER SET transcodes existing columns & stored data to utf8mb4!
ALTER TABLE legacy_notes
  CONVERT TO CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

SELECT COLUMN_NAME, CHARACTER_SET_NAME, COLLATION_NAME
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = 'alter_mastery_lab' AND TABLE_NAME = 'legacy_notes';

-- Now 4-byte Unicode emojis insert cleanly into `legacy_notes`!
INSERT INTO legacy_notes (note_text) VALUES ('Upgraded to full utf8mb4 🚀');
SELECT * FROM legacy_notes;

-- =====================================================================
-- 4. CONSTRAINTS, INDEXES (RENAME / INVISIBLE) & DROP PK GOTCHA
-- =====================================================================

-- 4A. CHECK Constraint: Add NOT ENFORCED -> Clean Data (DML) -> ENFORCED (MySQL 8.0.16+)
CREATE TABLE products (
  product_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  sku VARCHAR(20) NOT NULL UNIQUE,
  unit_price DECIMAL(10, 2) NOT NULL
) ENGINE=InnoDB;

INSERT INTO products (sku, unit_price) VALUES
  ('SKU-OK',  499.00),
  ('SKU-BAD', -25.00); -- Dirty historical negative price!

ALTER TABLE products
  ADD CONSTRAINT chk_prod_price CHECK (unit_price >= 0) NOT ENFORCED;

-- Fix dirty row via DML UPDATE before enforcing
UPDATE products SET unit_price = 99.00 WHERE product_id > 0 AND unit_price < 0;

ALTER TABLE products
  ALTER CHECK chk_prod_price ENFORCED;

-- 4B. RENAME INDEX & INVISIBLE Index Canary Testing (MySQL 8.0+)
ALTER TABLE orders
  RENAME INDEX idx_orders_status TO idx_ord_status;

ALTER TABLE orders
  ALTER INDEX idx_ord_status INVISIBLE;

SHOW INDEX FROM orders;

ALTER TABLE orders
  ALTER INDEX idx_ord_status VISIBLE;

-- 4C. Dropping PRIMARY KEY when AUTO_INCREMENT is active
CREATE TABLE seq_demo (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT UNSIGNED NOT NULL,
  label VARCHAR(40) NOT NULL
) ENGINE=InnoDB;

-- Must strip AUTO_INCREMENT before DROP PRIMARY KEY!
ALTER TABLE seq_demo
  MODIFY COLUMN id INT UNSIGNED NOT NULL,
  DROP PRIMARY KEY,
  ADD PRIMARY KEY (tenant_id, id);

SHOW CREATE TABLE seq_demo;

-- =====================================================================
-- 5. ALTER DATABASE, ALTER VIEW & METADATA INSPECTION
-- =====================================================================

ALTER DATABASE alter_mastery_lab
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

CREATE VIEW v_active_users AS
SELECT user_id, username
FROM users
WHERE is_active = TRUE;

-- Update view structure in place without dropping permissions
ALTER VIEW v_active_users AS
SELECT user_id, username, display_handle, subscription_tier
FROM users
WHERE is_active = TRUE;

SELECT * FROM v_active_users;

SHOW FULL COLUMNS FROM users;

SELECT
  CONSTRAINT_NAME,
  CONSTRAINT_TYPE,
  TABLE_NAME,
  ENFORCED
FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
WHERE TABLE_SCHEMA = 'alter_mastery_lab'
ORDER BY TABLE_NAME, CONSTRAINT_TYPE;

-- Restore safe updates & default lock wait timeout
SET SQL_SAFE_UPDATES = @prev_safe_updates;
SET SESSION lock_wait_timeout = DEFAULT;
