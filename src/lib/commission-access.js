'use strict';

/**
 * Acceso por comisión para usuarios del CMS.
 *
 * Un usuario admin con registro en `commission-access` es "editor de comisión":
 *  - Condiciones RBAC limitan lo que ve/edita a sus comisiones.
 *  - Un Document Service middleware valida las comisiones al crear/editar.
 */

const { errors } = require('@strapi/utils');

const COMMISSION_ACCESS_UID = 'api::commission-access.commission-access';
const COMMISSION_UID = 'api::commission.commission';
const FIELD = 'commissions';
const SUPER_ADMIN_CODE = 'strapi-super-admin';

// Colecciones con campo `commissions` en las que se aplica la validación al escribir
const SCOPED_UIDS = ['api::webinar.webinar'];

async function getUserCommissionDocumentIds(userId) {
  if (!userId) return null;
  const rows = await strapi.db.query(COMMISSION_ACCESS_UID).findMany({
    where: { admin_user: { id: userId } },
    populate: { [FIELD]: { select: ['documentId'] } },
  });
  if (!rows.length) return null; // no es editor de comisión
  return [...new Set(rows.flatMap((r) => (r[FIELD] || []).map((c) => c.documentId)))];
}

// ─── Condiciones RBAC ────────────────────────────────────
const conditions = [
  {
    displayName: 'Pertenece a mis comisiones',
    name: 'belongs-to-my-commissions',
    async handler(user) {
      const ids = await getUserCommissionDocumentIds(user?.id);
      if (!ids?.length) return false;
      return { [`${FIELD}.documentId`]: { $in: ids } };
    },
  },
  {
    displayName: 'Es una de mis comisiones',
    name: 'is-my-commission',
    async handler(user) {
      const ids = await getUserCommissionDocumentIds(user?.id);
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
    const rows = await strapi.db.query(COMMISSION_UID).findMany({
      where: { id: { $in: ids } },
      select: ['documentId'],
    });
    docIds.push(...rows.map((r) => r.documentId));
  }
  return docIds;
}

async function resolveFinal(input, current) {
  if (input === null) return [];
  if (Array.isArray(input)) return toDocumentIds(input);
  if (input.set !== undefined) return toDocumentIds(input.set);

  const result = new Set(current);
  if (input.disconnect) (await toDocumentIds(input.disconnect)).forEach((d) => result.delete(d));
  if (input.connect) (await toDocumentIds(input.connect)).forEach((d) => result.add(d));
  return [...result];
}

async function validateCommissions(context, mine) {
  const { action, contentType, params } = context;
  const data = params?.data || {};
  const mineSet = new Set(mine);

  let current = [];
  if (action === 'update') {
    if (!(FIELD in data)) return; // no se tocan las comisiones
    const doc = await strapi.documents(contentType.uid).findOne({
      documentId: params.documentId,
      populate: { [FIELD]: { fields: ['documentId'] } },
    });
    current = (doc?.[FIELD] || []).map((c) => c.documentId);
  }

  const final = await resolveFinal(data[FIELD], current);

  if (!final.some((d) => mineSet.has(d))) {
    throw new errors.ValidationError('El registro debe tener al menos una de tus comisiones.');
  }

  const foreignBefore = new Set(current.filter((d) => !mineSet.has(d)));
  const foreignAfter = new Set(final.filter((d) => !mineSet.has(d)));
  const changed =
    foreignBefore.size !== foreignAfter.size || [...foreignAfter].some((d) => !foreignBefore.has(d));
  if (changed) {
    throw new errors.ValidationError('No puedes agregar ni quitar comisiones que no tienes asignadas.');
  }
}

const documentsMiddleware = async (context, next) => {
  if (
    (context.action === 'create' || context.action === 'update') &&
    SCOPED_UIDS.includes(context.contentType?.uid)
  ) {
    const user = getAdminUser();
    const isSuperAdmin = user?.roles?.some((r) => r.code === SUPER_ADMIN_CODE);
    if (user && !isSuperAdmin) {
      const mine = await getUserCommissionDocumentIds(user.id);
      if (mine) await validateCommissions(context, mine);
    }
  }
  return next();
};

module.exports = { registerConditions, documentsMiddleware, COMMISSION_ACCESS_UID };
