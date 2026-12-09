# Day 10: Mastering `ALTER` & Safe Table Evolution with DML (Theory & Queries)

A comprehensive guide to **MySQL 8.x `ALTER` Operations** (`ALTER TABLE`, `ALTER DATABASE`, `ALTER VIEW`) — covering **why `ALTER` is DDL (not DML)**, how `ALTER` interacts with live row data, **column/constraint/index modifications**, **MySQL 8.0 `INVISIBLE` columns & indexes**, **character set conversion pitfalls**, **Metadata Locking (`MDL`) & Online DDL (`INSTANT`/`INPLACE`/`COPY`)**, and the **Expand–Backfill–Enforce–Contract** zero-downtime migration workflow.

---

## 📑 Table of Contents
1. [Clarifying DDL vs DML: Where `ALTER` Belongs](#1-clarifying-ddl-vs-dml-where-alter-belongs)
2. [Anatomy of `ALTER TABLE` (Single-Pass Chaining)](#2-anatomy-of-alter-table-single-pass-chaining)
3. [Column-Level `ALTER` Operations](#3-column-level-alter-operations)
   - [`ADD`, `DROP`, `RENAME COLUMN`, `MODIFY` & `CHANGE`](#add-drop-rename-column-modify--change)
   - [`ALTER COLUMN SET/DROP DEFAULT` & `INVISIBLE` Columns (8.0.23+)](#alter-column-setdrop-default--invisible-columns-8023)
   - [Strict Mode & Type Conversion on Existing Data](#strict-mode--type-conversion-on-existing-data)
4. [Constraints, Keys & Indexes via `ALTER TABLE`](#4-constraints-keys--indexes-via-alter-table)
   - [`PRIMARY KEY` & `AUTO_INCREMENT` Gotcha](#primary-key--auto_increment-gotcha)
   - [`CHECK` Constraints (`ENFORCED` vs `NOT ENFORCED`)](#check-constraints-enforced-vs-not-enforced)
   - [`RENAME INDEX` & `INVISIBLE` Indexes (8.0+)](#rename-index--invisible-indexes-80)
5. [Table-Level `ALTER`: `ENUM`, Charsets & Engines](#5-table-level-alter-enum-charsets--engines)
   - [`DEFAULT CHARSET` vs `CONVERT TO CHARACTER SET` Trap](#default-charset-vs-convert-to-character-set-trap)
   - [`ENUM` Appending vs Reordering](#enum-appending-vs-reordering)
6. [Metadata Locks (`MDL`), `lock_wait_timeout` & Online DDL](#6-metadata-locks-mdl-lock_wait_timeout--online-ddl)
7. [Zero-Downtime Schema Evolution (`ALTER` + DML Backfill)](#7-zero-downtime-schema-evolution-alter--dml-backfill)
8. [`ALTER DATABASE` & `ALTER VIEW`](#8-alter-database--alter-view)
9. [Best Practices & Common Interview Questions](#9-best-practices--common-interview-questions)

---

## 1. Clarifying DDL vs DML: Where `ALTER` Belongs

Developers frequently group `ALTER` mentally with `INSERT`/`UPDATE` because all three modify live database tables. However, SQL strictly separates them:

| Comparison | `UPDATE` / `INSERT` / `DELETE` (**DML**) | `ALTER` (**DDL**) |
| :--- | :--- | :--- |
| **What It Changes** | Row values inside existing columns | Table schema (columns, data types, constraints, indexes, storage) |
| **Implicit `COMMIT`?** | ❌ No (respects `START TRANSACTION`) | ✅ **Yes** (commits open transaction before running) |
| **Can `ROLLBACK`?** | ✅ Yes | ❌ **No** (permanent once executed) |
| **Locking Mechanism** | InnoDB row-level locks | **Metadata Lock (`MDL`)** + optional row rebuild |

**Key Takeaway:** Even though `ALTER` is **DDL**, production schema changes almost always combine **`ALTER` (DDL) + `UPDATE` (DML)** in sequenced steps so existing live rows remain valid!

---

## 2. Anatomy of `ALTER TABLE` (Single-Pass Chaining)

Each standalone `ALTER TABLE` that triggers a table rebuild (`COPY` or `INPLACE` rebuild) scans and rewrites the entire table. **Combine multiple related alterations into a single `ALTER TABLE` statement** whenever possible:

```sql
-- ❌ SLOW: 3 separate table operations
ALTER TABLE orders ADD COLUMN coupon_code VARCHAR(20) NULL;
ALTER TABLE orders ADD COLUMN notes VARCHAR(255) NULL;
ALTER TABLE orders ADD INDEX idx_orders_coupon (coupon_code);

-- ✅ FAST: Single-pass chained ALTER TABLE
ALTER TABLE orders
  ADD COLUMN coupon_code VARCHAR(20) NULL,
  ADD COLUMN notes VARCHAR(255) NULL,
  ADD INDEX idx_orders_coupon (coupon_code);
```

---

## 3. Column-Level `ALTER` Operations

### `ADD`, `DROP`, `RENAME COLUMN`, `MODIFY` & `CHANGE`

| Clause | Action | Notes / Gotchas |
| :--- | :--- | :--- |
| `ADD COLUMN col type [FIRST \| AFTER c]` | Adds a new column | Appending at end uses `ALGORITHM=INSTANT` (8.0.12+); `AFTER`/`FIRST` also `INSTANT` in 8.0.29+ |
| `DROP COLUMN col` | Removes column & data | Fails if referenced by a `FOREIGN KEY` (drop FK first!) |
| `RENAME COLUMN old TO new` *(8.0+)* | Renames column cleanly | Metadata-only; preserves exact type, `NOT NULL`, and `DEFAULT` |
| `MODIFY COLUMN col new_def` | Changes type/constraints/position | **Overwrites full definition!** Omit `NOT NULL` or `DEFAULT` and MySQL wipes them! |
| `CHANGE COLUMN old new new_def` | Renames + redefines column | Same full-definition overwrite trap as `MODIFY COLUMN` |

### `ALTER COLUMN SET/DROP DEFAULT` & `INVISIBLE` Columns (8.0.23+)

```sql
-- Fast metadata-only default changes
ALTER TABLE users ALTER COLUMN tier SET DEFAULT 'SILVER';
ALTER TABLE users ALTER COLUMN tier DROP DEFAULT;

-- MySQL 8.0.23+ INVISIBLE Columns: hidden from `SELECT *` unless explicitly named!
ALTER TABLE users ALTER COLUMN internal_notes SET INVISIBLE;
SELECT * FROM users;                     -- internal_notes is NOT returned
SELECT user_id, internal_notes FROM users; -- Explicit column selection works!
ALTER TABLE users ALTER COLUMN internal_notes SET VISIBLE;
```
**Why `INVISIBLE` Columns Rock:** Before permanently `DROP COLUMN`ing a legacy column in production, mark it `INVISIBLE` first—any broken `SELECT *` or legacy query surfaces immediately while you can still revert in 1 millisecond via `SET VISIBLE`!

### Strict Mode & Type Conversion on Existing Data

When `ALTER TABLE ... MODIFY COLUMN` changes a column type on a populated table:
- **Widening** (`SMALLINT` $\rightarrow$ `INT`, `VARCHAR(40)` $\rightarrow$ `VARCHAR(100)`): Existing values always convert cleanly (watch the 255-byte prefix boundary!).
- **Narrowing / Incompatible Cast** (`VARCHAR(50)` containing `'abc'` $\rightarrow$ `INT`): Under `STRICT_TRANS_TABLES` (MySQL 8 default), MySQL **aborts the `ALTER` safely** with `ERROR 1366: Incorrect integer value` instead of silently turning `'abc'` into `0`!

---

## 4. Constraints, Keys & Indexes via `ALTER TABLE`

### `PRIMARY KEY` & `AUTO_INCREMENT` Gotcha

You cannot run `ALTER TABLE t DROP PRIMARY KEY;` directly if the primary key column has `AUTO_INCREMENT` (`ERROR 1075: Incorrect table definition; there can be only one auto column and it must be defined as a key`).
**Correct two-step order:**
```sql
ALTER TABLE seq_demo
  MODIFY COLUMN id INT NOT NULL, -- Step 1: Strip AUTO_INCREMENT
  DROP PRIMARY KEY;              -- Step 2: Drop PK
```

### `CHECK` Constraints (`ENFORCED` vs `NOT ENFORCED`)

Since MySQL 8.0.16, `CHECK` constraints can be declared `NOT ENFORCED` or toggled:
```sql
-- Attach check without validating dirty historical rows yet
ALTER TABLE products
  ADD CONSTRAINT chk_price CHECK (unit_price >= 0) NOT ENFORCED;

-- Clean up bad legacy data with DML UPDATE, then enforce!
ALTER TABLE products ALTER CHECK chk_price ENFORCED;
ALTER TABLE products DROP CHECK chk_price;
```

### `RENAME INDEX` & `INVISIBLE` Indexes (8.0+)

```sql
-- Rename index without rebuilding the B+ Tree!
ALTER TABLE orders RENAME INDEX idx_old_status TO idx_orders_status;

-- Canary-disable an index so optimizer ignores it (keeps index updated, instant rollback!)
ALTER TABLE orders ALTER INDEX idx_orders_status INVISIBLE;
ALTER TABLE orders ALTER INDEX idx_orders_status VISIBLE;
```

---

## 5. Table-Level `ALTER`: `ENUM`, Charsets & Engines

### `DEFAULT CHARSET` vs `CONVERT TO CHARACTER SET` Trap

| Command | Effect on Existing Columns & Row Data |
| :--- | :--- |
| `ALTER TABLE t DEFAULT CHARACTER SET utf8mb4;` | **Does NOT convert existing columns!** Only applies to *newly added* columns. |
| `ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;` | **Converts ALL existing text columns** (`CHAR`, `VARCHAR`, `TEXT`) and transcodes stored bytes! |

### `ENUM` Appending vs Reordering

- **Appending at the end** (`ENUM('PENDING','PAID')` $\rightarrow$ `ENUM('PENDING','PAID','SHIPPED')` while staying $\le 255$ members): **Metadata-only (`INSTANT`)**!
- **Inserting in the middle or reordering** (`ENUM('PENDING','CANCELLED','PAID')`): Forces a **full table rebuild (`COPY`)**, because every stored 1-byte integer index (`2 = 'PAID'`) has to be rewritten to `3`!

---

## 6. Metadata Locks (`MDL`), `lock_wait_timeout` & Online DDL

1. **The Metadata Lock Pile-Up Hazard**:
   Even `ALGORITHM=INSTANT` needs an **exclusive Metadata Lock (`MDL`)** for a split second at the start/end of the statement. If a slow analytics `SELECT` has been running for 10 minutes on `orders`, your `ALTER TABLE orders` waits for `MDL`, and **every subsequent `SELECT`, `INSERT`, and `UPDATE` queues behind the `ALTER TABLE`**, bringing the app down!
2. **Defense (`lock_wait_timeout`)**:
   Set a short session timeout before running production migrations so `ALTER` fails gracefully instead of freezing traffic:
   ```sql
   SET SESSION lock_wait_timeout = 5;
   ALTER TABLE orders ADD COLUMN gift_wrap BOOLEAN NOT NULL DEFAULT FALSE, ALGORITHM=INSTANT;
   ```
3. **Explicit `ALGORITHM` & `LOCK` Guards**:
   - `ALGORITHM=INSTANT`: Data Dictionary metadata update only (0 row copies).
   - `ALGORITHM=INPLACE, LOCK=NONE`: Concurrent reads/writes allowed while rebuilding indexes/pages.
   - `ALGORITHM=COPY`: Shadow-table copy; blocks writes (`LOCK=SHARED`).

---

## 7. Zero-Downtime Schema Evolution (`ALTER` + DML Backfill)

When adding a mandatory (`NOT NULL UNIQUE`) column to a live table with millions of rows:

```text
Step 1 (EXPAND — DDL):   ALTER TABLE users ADD COLUMN display_handle VARCHAR(40) NULL, ALGORITHM=INSTANT;
Step 2 (BACKFILL — DML): UPDATE users SET display_handle = ... WHERE display_handle IS NULL LIMIT 1000;
Step 3 (ENFORCE — DDL):  ALTER TABLE users MODIFY COLUMN display_handle VARCHAR(40) NOT NULL,
                                           ADD CONSTRAINT uq_handle UNIQUE (display_handle);
Step 4 (CONTRACT — DDL): ALTER TABLE legacy_col SET INVISIBLE -> verify -> DROP COLUMN legacy_col;
```
Notice why trying to jump straight to `ADD COLUMN display_handle VARCHAR(40) NOT NULL UNIQUE` without a `DEFAULT` fails on populated tables—and why combining **DDL (`ALTER`)** with **DML (`UPDATE`)** solves it cleanly!

---

## 8. `ALTER DATABASE` & `ALTER VIEW`

`ALTER` also updates database defaults and existing views:
```sql
-- Update database default charset/collation for future tables
ALTER DATABASE alter_mastery_lab
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

-- Update a view definition in place without dropping permissions
ALTER VIEW v_active_users AS
SELECT user_id, username, display_handle, tier
FROM users
WHERE is_active = TRUE;
```

---

## 9. Best Practices & Common Interview Questions

### Best Practices
1. Always chain multiple `ALTER TABLE` clauses into one statement to avoid repeated table scans.
2. Specify `ALGORITHM=INSTANT` or `ALGORITHM=INPLACE, LOCK=NONE` + `SET SESSION lock_wait_timeout = 5;` on busy tables.
3. Repeat full column definitions (`NOT NULL`, `DEFAULT`, `COMMENT`) when using `MODIFY COLUMN` or `CHANGE COLUMN`; prefer `RENAME COLUMN` when only changing a name.
4. Use `CONVERT TO CHARACTER SET` (not just `DEFAULT CHARSET`) when upgrading legacy `latin1`/`utf8mb3` tables to `utf8mb4`.
5. Stage risky `DROP COLUMN` or `DROP INDEX` removals with MySQL 8.0 `INVISIBLE` first!

### Common Interview Questions
1. **Is `ALTER TABLE` DDL or DML, and why does it matter?**
   `ALTER TABLE` is **DDL**. Unlike DML (`INSERT`/`UPDATE`/`DELETE`), it triggers an implicit `COMMIT`, cannot be rolled back inside a transaction, and acquires a Metadata Lock (`MDL`).
2. **Why can `ALTER TABLE` cause a production outage even when using `ALGORITHM=INSTANT`?**
   If a long-running query holds a shared `MDL`, `ALTER TABLE` blocks waiting for an exclusive `MDL`, which in turn queues all incoming application queries behind it (`Waiting for table metadata lock`). Setting `lock_wait_timeout` prevents cascading outages.
3. **What is the difference between `ALTER TABLE t DEFAULT CHARSET=utf8mb4` and `ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4`?**
   `DEFAULT CHARSET` only changes defaults for future columns, whereas `CONVERT TO CHARACTER SET` converts all existing character columns and row data.
4. **How do you safely test dropping an index or column in MySQL 8.0 without immediate data loss?**
   Use `ALTER INDEX idx INVISIBLE` (8.0.0+) or `ALTER COLUMN col SET INVISIBLE` (8.0.23+) first, observe query plans/application logs, and drop only after confirming zero regressions.
5. **Why does `ALTER TABLE t DROP PRIMARY KEY` fail when `id` is `AUTO_INCREMENT`?**
   MySQL requires any `AUTO_INCREMENT` column to be indexed (typically as the PK); you must first `MODIFY COLUMN` to remove `AUTO_INCREMENT` before dropping the primary key.

---

*Author: Sameer Mohammed | 30 Days of Database Mastery*
