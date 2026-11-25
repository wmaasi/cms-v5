'use strict';

/**
 * Acceso por sector para usuarios del CMS.
 *
 * Un usuario admin con registro en `sector-access` es "editor de sector":
 *  - Condiciones RBAC limitan lo que ve/edita a sus sectores.
 *  - Un Document Service middleware valida los sectores al crear/editar.
 */

const { errors } = require('@strapi/utils');

const SECTOR_ACCESS_UID = 'api::sector-access.sector-access';
const SECTOR_UID = 'api::sector.sector';
const SUPER_ADMIN_CODE = 'strapi-super-admin';

// Colecciones con campo `sectors` en las que se aplica la validación al escribir
const SECTOR_SCOPED_UIDS = ['api::webinar.webinar'];

async function getUserSectorDocumentIds(userId) {
  if (!userId) return null;
  const rows = await strapi.db.query(SECTOR_ACCESS_UID).findMany({
    where: { admin_user: { id: userId } },
    populate: { sectors: { select: ['documentId'] } },
  });
  if (!rows.length) return null; // no es editor de sector
  return [...new Set(rows.flatMap((r) => (r.sectors || []).map((s) => s.documentId)))];
}

// ─── Condiciones RBAC ────────────────────────────────────
const conditions = [
  {
    displayName: 'Pertenece a mis sectores',
    name: 'belongs-to-my-sectors',
    async handler(user) {
      const ids = await getUserSectorDocumentIds(user?.id);
      if (!ids?.length) return false;
      return { 'sectors.documentId': { $in: ids } };
    },
  },
  {
    displayName: 'Es uno de mis sectores',
    name: 'is-my-sector',
    async handler(user) {
      const ids = await getUserSectorDocumentIds(user?.id);
      if (!ids?.length) return false;
      return { documentId: { $in: ids } };
    },
  },
];

async function registerConditions() {
  await strapi.admin.services.permission.conditionProvider.registerMany(conditions);
}

// ─── Validación al escribir ──────────────────────────────
function getAdminUser() {
  const ctx = strapi.requestContext.get();
  if (ctx?.state?.auth?.strategy?.name !== 'admin') return null;
  return ctx.state.user || null;
}

// Convierte items de relación (id, documentId u objeto) a documentIds
async function toDocumentIds(items) {
  const list = (Array.isArray(items) ? items : [items]).filter((i) => i !== null && i !== undefined);
  const docIds = [];
  const ids = [];
  for (const item of list) {
    if (typeof item === 'string') docIds.push(item);
    else if (typeof item === 'number') ids.push(item);
    else if (item.documentId) docIds.push(item.documentId);
    else if (item.id !== undefined) ids.push(Number(item.id));
  }
  if (ids.length) {
    const rows = await strapi.db.query(SECTOR_UID).findMany({
      where: { id: { $in: ids } },
      select: ['documentId'],
    });
    docIds.push(...rows.map((r) => r.documentId));
  }
  return docIds;
}

async function resolveFinalSectors(input, current) {
  if (input === null) return [];
  if (Array.isArray(input)) return toDocumentIds(input);
  if (input.set !== undefined) return toDocumentIds(input.set);

  const result = new Set(current);
  if (input.disconnect) (await toDocumentIds(input.disconnect)).forEach((d) => result.delete(d));
  if (input.connect) (await toDocumentIds(input.connect)).forEach((d) => result.add(d));
  return [...result];
}

async function validateSectors(context, mine) {
  const { action, contentType, params } = context;
  const data = params?.data || {};
  const mineSet = new Set(mine);

  let current = [];
  if (action === 'update') {
    if (!('sectors' in data)) return; // no se tocan los sectores
    const doc = await strapi.documents(contentType.uid).findOne({
      documentId: params.documentId,
      populate: { sectors: { fields: ['documentId'] } },
    });
    current = (doc?.sectors || []).map((s) => s.documentId);
  }

  const final = await resolveFinalSectors(data.sectors, current);

  if (!final.some((d) => mineSet.has(d))) {
    throw new errors.ValidationError('El registro debe tener al menos uno de tus sectores.');
  }

  const foreignBefore = new Set(current.filter((d) => !mineSet.has(d)));
  const foreignAfter = new Set(final.filter((d) => !mineSet.has(d)));
  const changed =
    foreignBefore.size !== foreignAfter.size || [...foreignAfter].some((d) => !foreignBefore.has(d));
  if (changed) {
    throw new errors.ValidationError('No puedes agregar ni quitar sectores que no tienes asignados.');
  }
}

const documentsMiddleware = async (context, next) => {
  if (
    (context.action === 'create' || context.action === 'update') &&
    SECTOR_SCOPED_UIDS.includes(context.contentType?.uid)
  ) {
    const user = getAdminUser();
    const isSuperAdmin = user?.roles?.some((r) => r.code === SUPER_ADMIN_CODE);
    if (user && !isSuperAdmin) {
      const mine = await getUserSectorDocumentIds(user.id);
      if (mine) await validateSectors(context, mine);
    }
  }
  return next();
};

module.exports = { registerConditions, documentsMiddleware, SECTOR_ACCESS_UID };
