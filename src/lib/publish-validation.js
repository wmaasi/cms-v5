'use strict';

/**
 * Validación al publicar (documento "BRAIN: campos obligatorios y dependencias en Strapi").
 *
 * - create/update: normaliza nombres de Author y Tag y llena validUntil por tipo en Doc.
 * - publish: valida campos obligatorios, relaciones, imágenes, duplicados y reglas D1 a D8.
 *   Los borradores se pueden guardar incompletos; solo se bloquea la publicación.
 */

const { errors } = require('@strapi/utils');

const TZ = 'America/Guatemala';

// ─── Configuración ───────────────────────────────────────
const IMAGE_RULES = {
  cover: { width: 1200, height: 675, maxKB: 300, exact: true, label: 'El cover' },
  logo: { width: 800, height: 600, maxKB: 200, exact: false, label: 'El logo' },
};
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp'];

// Doc: años de vigencia por tipo. Solo estos tipos exigen validUntil.
const VALID_UNTIL_YEARS = {
  'Estudios y Briefs de Mercado': 3,
  'Oportunidades País': 1,
  Boletines: 1,
  Ley: 5,
  'Normas y Regulaciones': 5,
  Reglamento: 5,
};

// D3: tipos de Doc que requieren archivo adjunto
const ATTACHMENT_TYPES = ['Estudios y Briefs de Mercado', 'Normas y Regulaciones', 'Ley', 'Reglamento'];

// D8: tipo de notificación → campo que debe estar lleno
const NOTIFY_FIELD = { sector: 'sectors', commission: 'commissions', committee: 'committees', user_tags: 'tags' };

// ─── Helpers ─────────────────────────────────────────────
const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ }); // YYYY-MM-DD

function addYears(dateStr, years) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y + years, m - 1, d));
  return dt.toISOString().slice(0, 10);
}

const cleanName = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : s);
const normName = (s) =>
  cleanName(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

function hasBlocksContent(nodes) {
  if (!Array.isArray(nodes)) return false;
  return nodes.some(
    (n) =>
      n &&
      (n.type === 'image' ||
        (typeof n.text === 'string' && n.text.trim() !== '') ||
        hasBlocksContent(n.children)),
  );
}

function blocksHasImage(nodes) {
  if (!Array.isArray(nodes)) return false;
  return nodes.some((n) => n && (n.type === 'image' || blocksHasImage(n.children)));
}

function isFilled(attr, value) {
  if (value === null || value === undefined) return false;
  if (attr?.type === 'blocks') return hasBlocksContent(value);
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return value.trim() !== '';
  return true;
}

const ids = (list) => (Array.isArray(list) ? list : list ? [list] : []).map((x) => x.documentId);

// ─── Reglas comunes ──────────────────────────────────────
function checkRequiredAttributes(model, entry, add) {
  for (const [name, attr] of Object.entries(model.attributes)) {
    if (attr.required && !isFilled(attr, entry[name])) add(name, `El campo ${name} es obligatorio`);
  }
}

function checkRelations(entry, fields, add) {
  for (const f of fields) {
    if (!ids(entry[f]).length) add(f, `Seleccione al menos un valor en ${f}`);
  }
}

function checkHierarchy(entry, add) {
  // D1: comisiones dentro de los sectores elegidos
  if (Array.isArray(entry.commissions) && entry.commissions.length) {
    const sectors = new Set(ids(entry.sectors));
    const bad = entry.commissions.filter((c) => !c.sector || !sectors.has(c.sector.documentId));
    if (bad.length) {
      add('commissions', `Las comisiones ${bad.map((c) => c.name).join(', ')} no pertenecen a los sectores seleccionados`);
    }
  }
  // D2: comités dentro de las comisiones elegidas
  if (Array.isArray(entry.committees) && entry.committees.length) {
    const commissions = new Set(ids(entry.commissions));
    const bad = entry.committees.filter((c) => !c.commission || !commissions.has(c.commission.documentId));
    if (bad.length) {
      add('committees', `Los comités ${bad.map((c) => c.name).join(', ')} no pertenecen a las comisiones seleccionadas`);
    }
  }
}

function checkNotifications(model, entry, add) {
  if (!model.attributes.notificationMode) return;
  const mode = entry.notificationMode;
  // D7
  if ((mode === 'test' || mode === 'both') && !isFilled({}, entry.notificationTestEmail)) {
    add('notificationTestEmail', 'Ingrese el correo de prueba para notificar en modo test');
  }
  const notify = Array.isArray(entry.notify) ? entry.notify : [];
  if ((mode === 'normal' || mode === 'both') && !notify.length) {
    add('notify', 'Agregue al menos un grupo en notify para notificar en modo normal');
  }
  // D8
  if (mode && mode !== 'none' && mode !== 'test') {
    for (const n of notify) {
      const field = NOTIFY_FIELD[n.kind];
      if (field && !ids(entry[field]).length) add(field, `Para notificar por ${n.kind} debe llenar ${field}`);
    }
  }
}

function checkImage(entry, field, add) {
  const rule = IMAGE_RULES[field];
  const img = entry[field];
  if (!rule || !img) return;
  const ext = (img.ext || '').toLowerCase();
  if (!IMAGE_EXT.includes(ext)) {
    add(field, `${rule.label} debe ser JPG, PNG o WEBP`);
    return;
  }
  const sizeOk = rule.exact
    ? img.width === rule.width && img.height === rule.height
    : img.width <= rule.width && img.height <= rule.height;
  if (!sizeOk) {
    const expected = rule.exact ? `${rule.width} x ${rule.height} px` : `${rule.width} x ${rule.height} px o menor`;
    add(field, `${rule.label} debe medir ${expected} (actual: ${img.width} x ${img.height} px)`);
  }
  if (typeof img.size === 'number' && img.size > rule.maxKB) {
    add(field, `${rule.label} debe pesar menos de ${rule.maxKB} KB (actual: ${Math.round(img.size)} KB)`);
  }
}

async function checkDuplicateName(uid, entry, add) {
  const target = normName(entry.name);
  if (!target) return;
  const rows = await strapi.db.query(uid).findMany({
    select: ['documentId', 'name'],
    where: { publishedAt: { $notNull: true }, documentId: { $ne: entry.documentId } },
  });
  const dup = rows.find((r) => normName(r.name) === target);
  if (dup) add('name', `Ya existe "${dup.name}". Use la entrada existente en lugar de crear otra`);
}

// ─── Reglas por colección ────────────────────────────────
const HIERARCHY_POPULATE = {
  sectors: { fields: ['documentId', 'name'] },
  commissions: { fields: ['documentId', 'name'], populate: { sector: { fields: ['documentId'] } } },
  committees: { fields: ['documentId', 'name'], populate: { commission: { fields: ['documentId'] } } },
};
const rel = { fields: ['documentId'] };

const RULES = {
  'api::doc.doc': {
    populate: {
      ...HIERARCHY_POPULATE,
      authors: rel,
      tags: rel,
      cover: true,
      related_documents: true,
      notify: true,
    },
    check(entry, add) {
      checkRelations(entry, ['authors', 'sectors'], add);
      checkImage(entry, 'cover', add);

      // D3
      const files = Array.isArray(entry.related_documents) ? entry.related_documents : [];
      const hasUrl = isFilled({}, entry.url);
      const hasContent = hasBlocksContent(entry.content);
      if (ATTACHMENT_TYPES.includes(entry.type)) {
        if (!files.length) add('related_documents', `El tipo ${entry.type} requiere un archivo adjunto`);
      } else if (entry.type === 'Noticias') {
        if (!hasUrl && !hasContent) add('url', 'Las noticias requieren url o content');
      } else if (entry.type === 'Infografía') {
        const hasImg = files.some((f) => (f.mime || '').startsWith('image/')) || blocksHasImage(entry.content);
        if (!hasImg) add('related_documents', 'La infografía requiere una imagen, como archivo o en content');
      } else if (entry.type && !files.length && !hasUrl && !hasContent) {
        add('related_documents', 'Agregue un archivo, url o content');
      }

      // validUntil
      if (VALID_UNTIL_YEARS[entry.type] && !entry.validUntil) {
        add('validUntil', `El tipo ${entry.type} requiere fecha de vigencia (validUntil)`);
      }
      if (entry.validUntil && String(entry.validUntil).slice(0, 10) <= todayStr()) {
        add('validUntil', 'La fecha de vigencia (validUntil) debe ser futura');
      }
    },
  },

  'api::statistic.statistic': {
    populate: { ...HIERARCHY_POPULATE, author: rel, tags: rel, notify: true },
    check(entry, add) {
      checkRelations(entry, ['author', 'sectors'], add);
      // D4
      if (['bar', 'line'].includes(entry.chart_type)) {
        if (!isFilled({}, entry.axisTitleX)) add('axisTitleX', 'Las gráficas de barras y líneas requieren título del eje X');
        if (!isFilled({}, entry.axisTitleY)) add('axisTitleY', 'Las gráficas de barras y líneas requieren título del eje Y');
      }
    },
  },

  'api::webinar.webinar': {
    populate: { ...HIERARCHY_POPULATE, tags: rel, cover: true, notify: true },
    check(entry, add) {
      checkRelations(entry, ['sectors'], add);
      checkImage(entry, 'cover', add);
      // D6
      if (entry.provider === 'external' && entry.registration_enabled !== false && !isFilled({}, entry.signup_url)) {
        add('signup_url', 'Las sesiones externas con inscripción requieren signup_url');
      }
      if (entry.access_type === 'paid' && !(Number(entry.price) > 0)) {
        add('price', 'Los webinars pagados requieren un precio');
      }
    },
  },

  'api::buyer.buyer': {
    populate: {
      ...HIERARCHY_POPULATE,
      countries: rel,
      buyer_classifications: rel,
      tags: rel,
      logo: true,
      notify: true,
    },
    check(entry, add) {
      checkRelations(entry, ['countries', 'sectors', 'buyer_classifications', 'tags'], add);
      checkImage(entry, 'logo', add);
    },
  },

  'api::opportunity.opportunity': {
    populate: { ...HIERARCHY_POPULATE, countries: rel, tags: rel, notify: true },
    check(entry, add) {
      checkRelations(entry, ['countries', 'sectors', 'tags'], add);
      // D5
      if (entry.date_end && String(entry.date_end).slice(0, 10) < todayStr()) {
        add('date_end', 'La fecha de cierre ya pasó');
      }
    },
  },

  'api::tradeshow.tradeshow': {
    populate: { ...HIERARCHY_POPULATE, country: rel, tags: rel, cover: true, notify: true },
    check(entry, add) {
      checkRelations(entry, ['country', 'sectors'], add);
      checkImage(entry, 'cover', add);
      // D5
      if (entry.date_start && entry.date_end && String(entry.date_end) < String(entry.date_start)) {
        add('date_end', 'El último día no puede ser anterior al primero');
      }
    },
  },

  'api::service.service': {
    populate: { ...HIERARCHY_POPULATE, entity_types: rel, cover: true },
    check(entry, add) {
      checkRelations(entry, ['entity_types'], add);
      checkImage(entry, 'cover', add);
    },
  },

  'api::author.author': {
    populate: {},
    async check(entry, add) {
      await checkDuplicateName('api::author.author', entry, add);
    },
  },

  'api::tag.tag': {
    populate: {},
    async check(entry, add) {
      await checkDuplicateName('api::tag.tag', entry, add);
    },
  },
};

// ─── Ejecución ───────────────────────────────────────────
async function validatePublish(uid, params) {
  const rule = RULES[uid];
  const entry = await strapi.documents(uid).findOne({
    documentId: params.documentId,
    locale: params.locale,
    status: 'draft',
    populate: rule.populate,
  });
  if (!entry) return;

  const model = strapi.getModel(uid);
  const found = [];
  const add = (path, message) => found.push({ path: [path], message, name: 'ValidationError' });

  checkRequiredAttributes(model, entry, add);
  if (model.attributes.commissions || model.attributes.committees) checkHierarchy(entry, add);
  checkNotifications(model, entry, add);
  await rule.check(entry, add);

  if (found.length) {
    throw new errors.ValidationError(
      `No se puede publicar: ${found.map((e) => e.message).join('. ')}.`,
      { errors: found },
    );
  }
}

function normalizeData(uid, data) {
  if ((uid === 'api::tag.tag' || uid === 'api::author.author') && typeof data.name === 'string') {
    data.name = cleanName(data.name);
  }
  if (uid === 'api::doc.doc' && !data.validUntil && VALID_UNTIL_YEARS[data.type]) {
    const base = data.date_creation ? String(data.date_creation).slice(0, 10) : todayStr();
    data.validUntil = addYears(base, VALID_UNTIL_YEARS[data.type]);
  }
}

const documentsMiddleware = async (context, next) => {
  const uid = context.contentType?.uid;
  const { action, params } = context;

  if ((action === 'create' || action === 'update') && params?.data && RULES[uid]) {
    normalizeData(uid, params.data);
  }
  if (action === 'publish' && RULES[uid] && params?.documentId) {
    await validatePublish(uid, params);
  }
  return next();
};

module.exports = { documentsMiddleware, RULES };
