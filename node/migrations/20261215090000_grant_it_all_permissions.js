// Fix (2026-12-15): on a new database the IT role did not exist yet when
// 20261015120000_create_permissions.js ran (the seed creates it afterwards), so IT
// ended up with no permissions and its whole menu was hidden. The approved matrix (H3)
// gives IT every permission, so this grants every key IT is missing. Running it on a
// database that is already correct changes nothing.
exports.up = async function (knex) {
  const it = await knex('roles').where({ name: 'IT' }).first('id');
  if (!it) return;
  const permissions = await knex('permissions').select('id');
  if (!permissions.length) return;
  await knex('role_permissions')
    .insert(permissions.map((p) => ({ role_id: it.id, permission_id: p.id })))
    .onConflict(['role_id', 'permission_id'])
    .ignore();
};

// Nothing to undo: IT is meant to hold every permission, and removing grants here could
// take away ones that existed before this migration.
exports.down = async function () {};
