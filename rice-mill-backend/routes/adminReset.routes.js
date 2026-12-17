const router = require('express').Router();
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../models/index');
const { verifyAccessToken } = require('../helpers/jwt.helper');
const { attachUser, authorize } = require('../middlewares/auth.middleware');
const error = require('http-errors');
const keep = new Set(['users', 'roles', 'permissions', 'role_permissions', 'user_permissions', 'unit_migrations', 'SequelizeMeta']);
const quote = name => '`' + String(name).replace(/`/g, '``') + '`';
let running = false;
router.post('/', verifyAccessToken, attachUser, authorize('admin'), async (req, res, next) => {
  if (req.user.is_deleted || !req.user.is_active) return next(error(403, 'Active admin required'));
  if (req.body.confirmation !== 'CLEAR ALL DATA') return next(error(400, 'Exact confirmation required'));
  if (running) return next(error(409, 'Reset already running'));
  running = true;
  try {
    const result = await sequelize.transaction(async transaction => {
      const select = sql => sequelize.query(sql, { type: QueryTypes.SELECT, transaction });
      const run = sql => sequelize.query(sql, { transaction });
      const tables = await select("SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'");
      const known = new Set(Object.values(sequelize.models).map(m => m.getTableName()).map(t => typeof t === 'string' ? t : t.tableName));
      const targets = tables.filter(t => !keep.has(t.name));
      if (targets.some(t => !known.has(t.name) || t.engine !== 'InnoDB')) throw error(409, 'Reset blocked: unrecognized or non-transactional database table. Contact administrator.');
      const pending = new Set(targets.map(t => t.name));
      const fks = await select(`SELECT k.TABLE_NAME AS child, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS parent, k.REFERENCED_TABLE_SCHEMA AS parentSchema, DATABASE() AS db, c.IS_NULLABLE AS nullable FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA=k.TABLE_SCHEMA AND c.TABLE_NAME=k.TABLE_NAME AND c.COLUMN_NAME=k.COLUMN_NAME WHERE k.TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL`);
      // Retain accounts but remove their assignment to deleted plant records.
      for (const fk of fks) {
        if (!pending.has(fk.parent) || fk.parentSchema !== fk.db) continue;
        if (keep.has(fk.child) || fk.child === fk.parent) {
          if (fk.nullable !== 'YES' || (keep.has(fk.child) && !(fk.child === 'users' && fk.col === 'plant_id'))) throw error(409, 'Reset blocked by a protected database relationship');
          await run(`UPDATE ${quote(fk.child)} SET ${quote(fk.col)}=NULL WHERE ${quote(fk.col)} IS NOT NULL`);
        }
      }
      const order = [];
      while (pending.size) {
        const leaf = [...pending].find(name => !fks.some(f => f.parentSchema === f.db && f.parent === name && f.child !== name && pending.has(f.child)));
        if (!leaf) throw error(409, 'Reset blocked by circular database dependencies');
        await run(`DELETE FROM ${quote(leaf)}`);
        pending.delete(leaf); order.push(leaf);
      }
      return { tablesCleared: order.length };
    });
    res.json({ success: true, ...result });
  } catch (err) { next(err); }
  finally { running = false; }
});
router.blockDuringReset = (req, res, next) => {
  if (running && req.path.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next(error(503, 'Database reset in progress'));
  next();
};
module.exports = router;
