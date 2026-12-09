/**
 * DAY 10: ALTER & SAFE SCHEMA EVOLUTION (DDL + DML) SIMULATOR
 * Executable Node.js Verification Lab (Zero External Dependencies)
 *
 * Demonstrates & Verifies:
 * 1. ALTER TABLE Implicit Commit Behavior vs Rollbackable DML UPDATE
 * 2. Expand -> Backfill (DML) -> Enforce (NOT NULL / CHECK ENFORCED) -> Canary INVISIBLE -> Contract
 * 3. INVISIBLE Columns (`SELECT *` omits vs explicit SELECT reads) & INVISIBLE Indexes
 * 4. DEFAULT CHARSET Trap vs CONVERT TO CHARACTER SET
 * 5. ENUM End Append (INSTANT) vs Middle Insertion (COPY Index Shift)
 * 6. DROP PRIMARY KEY with Active AUTO_INCREMENT Guard
 * 7. Automated Self-Test Assertions
 */

const assert = require('assert');

console.log("==========================================================");
console.log("DAY 10: ALTER & LIVE TABLE EVOLUTION SIMULATOR & TEST SUITE");
console.log("==========================================================\n");

class SchemaEvolutionEngine {
  constructor() {
    this.tables = new Map();
    this.inTx = false;
    this.txSnapshot = null;
  }

  startTransaction() {
    this.inTx = true;
    this.txSnapshot = JSON.stringify(Array.from(this.tables.entries()));
    return 'START TRANSACTION;';
  }

  rollback() {
    if (!this.inTx) return 'ROLLBACK; (No uncommitted DML)';
    this.tables = new Map(JSON.parse(this.txSnapshot));
    this.inTx = false;
    this.txSnapshot = null;
    return 'ROLLBACK;';
  }

  _implicitCommit(op) {
    if (this.inTx) {
      this.inTx = false;
      this.txSnapshot = null;
      return `⚠️ Implicit COMMIT executed before DDL: ${op}`;
    }
    return null;
  }

  createTable(name, columns, { charset = 'utf8mb4', indexes = [], checks = [] } = {}) {
    this._implicitCommit(`CREATE TABLE ${name}`);
    this.tables.set(name, {
      name,
      tableCharset: charset,
      columns: columns.map(c => ({
        visible: true,
        autoInc: false,
        nullable: true,
        defaultVal: null,
        charset: c.isString ? charset : null,
        ...c
      })),
      indexes: indexes.map(i => ({ visible: true, ...i })),
      checks: checks.map(chk => ({ enforced: true, ...chk })),
      rows: []
    });
  }

  insertRows(name, rows) {
    const t = this.tables.get(name);
    rows.forEach(r => t.rows.push({ ...r }));
  }

  updateRows(name, predicate, mutator) {
    const t = this.tables.get(name);
    let count = 0;
    t.rows.forEach(r => {
      if (predicate(r)) {
        mutator(r);
        count++;
      }
    });
    return count;
  }

  selectStar(name) {
    const t = this.tables.get(name);
    const visibleCols = t.columns.filter(c => c.visible).map(c => c.name);
    return t.rows.map(r => {
      const proj = {};
      visibleCols.forEach(col => { proj[col] = r[col]; });
      return proj;
    });
  }

  selectExplicit(name, colNames) {
    const t = this.tables.get(name);
    return t.rows.map(r => {
      const proj = {};
      colNames.forEach(col => { proj[col] = r[col]; });
      return proj;
    });
  }

  alterAddColumn(name, colDef) {
    const commitNote = this._implicitCommit(`ALTER TABLE ${name} ADD COLUMN ${colDef.name}`);
    const t = this.tables.get(name);
    if (!colDef.nullable && colDef.defaultVal === undefined && t.rows.length > 0) {
      throw new Error(`ERROR 1138: Cannot add NOT NULL column '${colDef.name}' without DEFAULT on populated table`);
    }
    t.columns.push({ visible: true, autoInc: false, charset: colDef.isString ? t.tableCharset : null, ...colDef });
    t.rows.forEach(r => { r[colDef.name] = colDef.defaultVal ?? null; });
    return { algorithm: 'INSTANT', commitNote };
  }

  alterModifyColumn(name, colName, newDef) {
    this._implicitCommit(`ALTER TABLE ${name} MODIFY COLUMN ${colName}`);
    const t = this.tables.get(name);
    const col = t.columns.find(c => c.name === colName);
    if (!col) throw new Error(`Unknown column '${colName}'`);

    if (newDef.nullable === false && t.rows.some(r => r[colName] === null || r[colName] === undefined)) {
      throw new Error(`ERROR 1138: Invalid use of NULL value in '${colName}' — run DML backfill UPDATE first!`);
    }
    Object.assign(col, newDef);
    return { algorithm: 'INPLACE / COPY' };
  }

  alterColumnVisibility(name, colName, visible) {
    this._implicitCommit(`ALTER COLUMN ${colName} SET ${visible ? 'VISIBLE' : 'INVISIBLE'}`);
    const t = this.tables.get(name);
    const col = t.columns.find(c => c.name === colName);
    col.visible = visible;
  }

  alterDropColumn(name, colName) {
    this._implicitCommit(`DROP COLUMN ${colName}`);
    const t = this.tables.get(name);
    t.columns = t.columns.filter(c => c.name !== colName);
    t.rows.forEach(r => { delete r[colName]; });
  }

  alterDefaultCharset(name, newCharset) {
    this._implicitCommit(`DEFAULT CHARACTER SET ${newCharset}`);
    const t = this.tables.get(name);
    t.tableCharset = newCharset;
    // Note: Existing column charsets remain unchanged!
    return t.columns.filter(c => c.isString).map(c => ({ column: c.name, charset: c.charset }));
  }

  alterConvertToCharset(name, newCharset) {
    this._implicitCommit(`CONVERT TO CHARACTER SET ${newCharset}`);
    const t = this.tables.get(name);
    t.tableCharset = newCharset;
    t.columns.filter(c => c.isString).forEach(c => { c.charset = newCharset; });
    return t.columns.filter(c => c.isString).map(c => ({ column: c.name, charset: c.charset }));
  }

  alterAddCheck(name, checkName, fn, enforced = true) {
    this._implicitCommit(`ADD CONSTRAINT ${checkName} CHECK`);
    const t = this.tables.get(name);
    if (enforced && t.rows.some(r => !fn(r))) {
      throw new Error(`ERROR 3819: Check constraint '${checkName}' is violated by existing rows!`);
    }
    t.checks.push({ name: checkName, fn, enforced });
  }

  alterCheckEnforced(name, checkName, enforced) {
    this._implicitCommit(`ALTER CHECK ${checkName} ${enforced ? 'ENFORCED' : 'NOT ENFORCED'}`);
    const t = this.tables.get(name);
    const chk = t.checks.find(c => c.name === checkName);
    if (enforced && t.rows.some(r => !chk.fn(r))) {
      throw new Error(`ERROR 3819: Cannot enforce '${checkName}' until dirty rows are fixed via UPDATE!`);
    }
    chk.enforced = enforced;
  }

  alterDropPrimaryKey(name) {
    this._implicitCommit(`DROP PRIMARY KEY`);
    const t = this.tables.get(name);
    if (t.columns.some(c => c.isPk && c.autoInc)) {
      throw new Error(`ERROR 1075: Cannot DROP PRIMARY KEY while AUTO_INCREMENT is active — remove AUTO_INCREMENT first!`);
    }
    t.columns.forEach(c => { c.isPk = false; });
  }

  classifyEnumChange(oldValues, newValues) {
    const isAppendOnly =
      newValues.length >= oldValues.length &&
      oldValues.every((val, i) => newValues[i] === val) &&
      newValues.length <= 255;
    return {
      algorithm: isAppendOnly ? 'INSTANT (Metadata-only)' : 'COPY (Full Table Rebuild)',
      reason: isAppendOnly
        ? 'Appended at end within 1-byte index limit (<=255); existing stored integers stay valid.'
        : 'Inserted/reordered existing ENUM indices; MySQL must rewrite existing row bytes!'
    };
  }
}

// -----------------------------------------------------------------
// EXECUTE SCENARIOS
// -----------------------------------------------------------------
const db = new SchemaEvolutionEngine();

console.log("--- 1. Expand -> Backfill (DML) -> Enforce -> INVISIBLE -> Drop ---");
db.createTable('users', [
  { name: 'user_id', isPk: true, autoInc: true, nullable: false },
  { name: 'username', nullable: false, isString: true },
  { name: 'legacy_note', nullable: true, isString: true }
]);
db.insertRows('users', [
  { user_id: 1, username: 'Sameer', legacy_note: 'Old tag' },
  { user_id: 2, username: 'Alice', legacy_note: 'Trial' }
]);

// Step 1: Expand (nullable)
console.log("Step 1 (EXPAND):", db.alterAddColumn('users', { name: 'handle', nullable: true, isString: true }));

// Verify enforcing NOT NULL before backfill fails!
let failedBeforeBackfill = false;
try {
  db.alterModifyColumn('users', 'handle', { nullable: false });
} catch (err) {
  failedBeforeBackfill = true;
  console.log("Blocked premature NOT NULL:", err.message);
}

// Step 2: Backfill with DML UPDATE
const updated = db.updateRows('users', r => r.handle === null, r => {
  r.handle = `@${r.username.toLowerCase()}`;
});
console.log(`Step 2 (BACKFILL DML): Updated ${updated} rows.`);

// Step 3: Enforce NOT NULL
console.log("Step 3 (ENFORCE):", db.alterModifyColumn('users', 'handle', { nullable: false }));

// Step 4: Canary INVISIBLE before DROP
db.alterColumnVisibility('users', 'legacy_note', false);
console.log("Step 4 (SELECT * while legacy_note INVISIBLE):", db.selectStar('users'));
console.log("Explicit SELECT still accesses legacy_note  :", db.selectExplicit('users', ['user_id', 'legacy_note']));
db.alterDropColumn('users', 'legacy_note');

console.log("\n--- 2. DEFAULT CHARSET vs CONVERT TO CHARACTER SET ---");
db.createTable('legacy_notes', [
  { name: 'id', isPk: true, nullable: false },
  { name: 'body', nullable: false, isString: true }
], { charset: 'latin1' });

const afterDefaultOnly = db.alterDefaultCharset('legacy_notes', 'utf8mb4');
console.log("After DEFAULT CHARSET only (note: body STILL latin1!):", afterDefaultOnly);
const afterConvert = db.alterConvertToCharset('legacy_notes', 'utf8mb4');
console.log("After CONVERT TO CHARACTER SET (body now utf8mb4!)  :", afterConvert);

console.log("\n--- 3. CHECK NOT ENFORCED -> DML Cleanup -> ENFORCED ---");
db.createTable('products', [
  { name: 'id', isPk: true, nullable: false },
  { name: 'price', nullable: false }
]);
db.insertRows('products', [{ id: 1, price: 499 }, { id: 2, price: -25 }]);
db.alterAddCheck('products', 'chk_price', r => r.price >= 0, false);

let blockedEnforce = false;
try {
  db.alterCheckEnforced('products', 'chk_price', true);
} catch (err) {
  blockedEnforce = true;
  console.log("Blocked ENFORCED while dirty row exists:", err.message);
}
db.updateRows('products', r => r.price < 0, r => { r.price = 99; });
db.alterCheckEnforced('products', 'chk_price', true);
console.log("CHECK constraint enforced cleanly after DML cleanup!");

console.log("\n--- 4. ENUM Evolution & DROP PRIMARY KEY Guard ---");
console.log("Append ENUM at end  :", db.classifyEnumChange(['PENDING', 'PAID'], ['PENDING', 'PAID', 'SHIPPED']));
console.log("Insert ENUM in middle:", db.classifyEnumChange(['PENDING', 'PAID'], ['PENDING', 'CANCELLED', 'PAID']));

let blockedPkDrop = false;
try {
  db.alterDropPrimaryKey('users');
} catch (err) {
  blockedPkDrop = true;
  console.log("Blocked DROP PK w/ AUTO_INCREMENT:", err.message);
}

console.log("\n--- 5. Implicit Commit Before ALTER TABLE ---");
db.startTransaction();
db.updateRows('products', r => r.id === 1, r => { r.price = 550; });
const addRes = db.alterAddColumn('products', { name: 'sku_tag', nullable: true, defaultVal: 'STD', isString: true });
console.log(addRes.commitNote);
db.rollback();
console.log("Product #1 price after ROLLBACK (550 persisted due to implicit commit!):", db.tables.get('products').rows[0].price);

// -----------------------------------------------------------------
// 6. AUTOMATED SELF-TEST ASSERTIONS
// -----------------------------------------------------------------
assert.strictEqual(failedBeforeBackfill, true);
assert.strictEqual(updated, 2);
assert.strictEqual(db.tables.get('users').columns.some(c => c.name === 'legacy_note'), false);
assert.strictEqual(afterDefaultOnly[0].charset, 'latin1');
assert.strictEqual(afterConvert[0].charset, 'utf8mb4');
assert.strictEqual(blockedEnforce, true);
assert.strictEqual(db.tables.get('products').checks[0].enforced, true);
assert.strictEqual(blockedPkDrop, true);
assert.strictEqual(db.tables.get('products').rows[0].price, 550);

console.log("\n==========================================================");
console.log("✅ All Day 10 MySQL ALTER & Evolution Tests Passed!");
console.log("==========================================================");
