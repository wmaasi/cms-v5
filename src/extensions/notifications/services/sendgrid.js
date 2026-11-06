'use strict';

const sgMail = require('@sendgrid/mail');

const apiKey = process.env.SENDGRID_API_KEY;

console.log("📧 SENDGRID FROM:", process.env.SENDGRID_FROM_EMAIL);
console.log("📧 TEMPLATE DOC:", process.env.SENDGRID_TEMPLATE_DOC);

if (!apiKey) {
  console.warn('SENDGRID_API_KEY no está definido en .env');
} else {
  sgMail.setApiKey(apiKey);
}

/**
 * Convierte Rich Text Blocks (Strapi) a HTML simple
 */
function blocksToHtml(blocks = []) {
  if (!Array.isArray(blocks)) return '';

  return blocks.map(block => {
    if (!block || !block.type) return '';

    // Párrafos
    if (block.type === 'paragraph') {
      const text = (block.children || [])
        .map(child => {
          let t = child.text || '';
          if (child.bold) t = `<strong>${t}</strong>`;
          if (child.italic) t = `<em>${t}</em>`;
          if (child.underline) t = `<u>${t}</u>`;
          return t;
        })
        .join('');

      return `<p>${text}</p>`;
    }

    // Encabezados
    if (block.type === 'heading') {
      const level = block.level || 2;
      const text = (block.children || []).map(c => c.text || '').join('');
      return `<h${level}>${text}</h${level}>`;
    }

    // Listas
    if (block.type === 'list') {
      const tag = block.format === 'ordered' ? 'ol' : 'ul';
      const items = (block.children || [])
        .map(item => {
          const text = (item.children || []).map(c => c.text || '').join('');
          return `<li>${text}</li>`;
        })
        .join('');
      return `<${tag}>${items}</${tag}>`;
    }

    return '';
  }).join('');
}

// Fuera de producción (local o el servicio de dev) nunca se escribe a usuarios reales:
// sin EMAIL_OVERRIDE_TO no se envía nada.
const isNonProduction = () =>
  process.env.SECRETS_PROFILE === 'dev' || process.env.NODE_ENV !== 'production';

// Categoría de SendGrid (tipo de correo) según la plantilla usada.
// Las plantillas compartidas por varios tipos de correo (p. ej. SENDGRID_TEMPLATE_WEBINAR_NOTICE)
// no van aquí: quien envía debe pasar `category` explícitamente.
const CATEGORY_BY_TEMPLATE_ENV = {
  SENDGRID_TEMPLATE_TRADE: 'new_tradeshow',
  SENDGRID_TEMPLATE_OPPORTUNITY: 'new_opportunity',
  SENDGRID_TEMPLATE_DOC: 'new_doc',
  SENDGRID_TEMPLATE_BUYER: 'new_buyer',
  SENDGRID_TEMPLATE_INTEREST: 'new_interest',
  SENDGRID_TEMPLATE_STATISTICS: 'new_statistic',
  SENDGRID_TEMPLATE_WEBINAR: 'new_webinar',
  SENDGRID_TEMPLATE_IMINTEREST: 'new_IMinterest',
};

function categoryForTemplate(templateId) {
  const envKey = Object.keys(CATEGORY_BY_TEMPLATE_ENV).find((k) => process.env[k] === templateId);
  return envKey ? CATEGORY_BY_TEMPLATE_ENV[envKey] : undefined;
}

/**
 * Envía un correo usando una Dynamic Template de SendGrid.
 *
 * @param {Object} opts
 * @param {string} opts.to - Correo destinatario
 * @param {string} opts.templateId - ID de la plantilla dinámica
 * @param {Object} opts.dynamicData - Datos dinámicos para la plantilla
 * @param {string} [opts.category] - Categoría de SendGrid; si no se pasa, se deduce de la plantilla
 * @param {Object} [opts.customArgs] - Datos de seguimiento
 * @param {Array}  [opts.attachments] - Adjuntos: [{ content (base64), filename, type, disposition }]
 */
async function sendDynamicTemplateEmail({ to, templateId, dynamicData, category, customArgs, attachments }) {
  if (!templateId) {
    console.warn('sendDynamicTemplateEmail: templateId no definido');
    return;
  }

  // Interruptor para pruebas: si EMAIL_OVERRIDE_TO está definido, todo correo sale a esa dirección.
  const overrideTo = process.env.EMAIL_OVERRIDE_TO;
  if (overrideTo) {
    console.warn(`📧 EMAIL_OVERRIDE_TO activo: ${JSON.stringify(to)} -> ${overrideTo}`);
  } else if (isNonProduction()) {
    console.warn(`📧 Envío omitido a ${JSON.stringify(to)}: entorno de pruebas sin EMAIL_OVERRIDE_TO`);
    return;
  }

  const msg = {
    to: overrideTo || to,
    from: {
      email: process.env.SENDGRID_FROM_EMAIL,
      name: process.env.SENDGRID_FROM_NAME || 'Portal Brain',
    },
    templateId,
    dynamic_template_data: dynamicData || {},
    custom_args: customArgs || {},
  };
  if (Array.isArray(attachments) && attachments.length) msg.attachments = attachments;

  const resolvedCategory = category || categoryForTemplate(templateId);
  if (resolvedCategory) {
    msg.categories = [resolvedCategory];
  } else {
    console.warn(`📧 Correo sin categoría de SendGrid (templateId ${templateId})`);
  }

  try {
    await sgMail.send(msg);
  } catch (err) {
    // Usamos consola y strapi.log si está disponible
    console.error('Error enviando correo SendGrid:', err.message || err);
    if (global.strapi && strapi.log) {
      strapi.log.error('Error enviando correo SendGrid:', err);
    }
    throw err;
  }
}

module.exports = {
  sendDynamicTemplateEmail,
  blocksToHtml,
};
