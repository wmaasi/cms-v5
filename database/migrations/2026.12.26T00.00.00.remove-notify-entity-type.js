'use strict';

/**
 * Notificaciones: "entity_type" deja de ser una opción del componente notify.
 * El filtro por tipo de entidad ahora sale solo del campo entity_types.
 * Borra los selectores con kind = 'entity_type' y sus vínculos.
 */
const COMPONENT_TABLE = 'components_notifications_notification_selectors';
const COMPONENT_UID = 'notifications.notification-selector';
const CMPS_TABLES = ['buyers_cmps', 'docs_cmps', 'opportunities_cmps', 'statistics_cmps', 'tradeshows_cmps', 'webinars_cmps'];

module.exports = {
  async up(knex) {
    if (!(await knex.schema.hasTable(COMPONENT_TABLE))) return;
    const ids = (await knex(COMPONENT_TABLE).where('kind', 'entity_type').select('id')).map((r) => r.id);
    if (!ids.length) return;

    for (const table of CMPS_TABLES) {
      if (await knex.schema.hasTable(table)) {
        await knex(table).where('component_type', COMPONENT_UID).whereIn('cmp_id', ids).del();
      }
    }
    await knex(COMPONENT_TABLE).whereIn('id', ids).del();
  },
};
