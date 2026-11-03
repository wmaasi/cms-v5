'use strict';

const { errors } = require('@strapi/utils');
const zoom = require('./zoom');
const emails = require('./webinar-emails');

const UID = 'api::webinar.webinar';

// Texto plano desde el campo "blocks" de Strapi (Zoom acepta máximo 2000 caracteres)
function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return '';
  const walk = (node) => {
    if (typeof node?.text === 'string') return node.text;
    if (Array.isArray(node?.children)) return node.children.map(walk).join('');
    return '';
  };
  return blocks.map(walk).filter(Boolean).join('\n').slice(0, 2000);
}

// Fecha y hora locales de Guatemala, para llenar event_date y las horas existentes
function localParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zoom.TIMEZONE,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}.000`,
  };
}

const toZoomTime = (date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
const normEmail = (e) => (e || '').trim().toLowerCase();

// Deja en Zoom exactamente los panelistas con correo que hay en Strapi.
// Devuelve los recién agregados (para invitarlos) y todos los vigentes, con su enlace personal.
async function syncPanelists(webinarId, panelists) {
  const desired = new Map();
  for (const p of panelists || []) {
    const email = normEmail(p.email);
    if (email) desired.set(email, { name: p.name, email });
  }

  const current = await zoom.listPanelists(webinarId);
  const currentEmails = new Set(current.map((p) => normEmail(p.email)));

  for (const p of current) {
    if (!desired.has(normEmail(p.email))) await zoom.removePanelist(webinarId, p.id);
  }
  const toAdd = [...desired.values()].filter((p) => !currentEmails.has(p.email));
  if (toAdd.length) await zoom.addPanelists(webinarId, toAdd);

  const after = toAdd.length ? await zoom.listPanelists(webinarId) : current;
  const added = new Set(toAdd.map((p) => p.email));
  const valid = after.filter((p) => desired.has(normEmail(p.email)));
  return {
    added: valid.filter((p) => added.has(normEmail(p.email))),
    existing: valid.filter((p) => !added.has(normEmail(p.email))),
  };
}

// Se ejecuta antes de publicar. Devuelve una función con los correos a enviar
// cuando la publicación termine bien (o null si no hay nada que enviar).
async function syncBeforePublish(documentId) {
  const draft = await strapi.documents(UID).findOne({ documentId, status: 'draft', populate: { panelists: true } });
  if (!draft || draft.provider !== 'zoom') return null; // los webinars externos no se tocan

  const published = await strapi.documents(UID).findOne({ documentId, status: 'published' });

  const missing = [];
  if (!draft.title) missing.push('título');
  if (!draft.start_datetime) missing.push('fecha y hora de inicio (start_datetime)');
  if (!draft.duration_minutes) missing.push('duración (duration_minutes)');
  if (missing.length) {
    throw new errors.ApplicationError(`Para publicar un webinar de Zoom falta: ${missing.join(', ')}.`);
  }

  const start = new Date(draft.start_datetime);
  const end = new Date(start.getTime() + draft.duration_minutes * 60_000);
  const zoomData = {
    topic: draft.title.slice(0, 200),
    agenda: blocksToText(draft.description),
    startTime: toZoomTime(start),
    durationMinutes: draft.duration_minutes,
  };

  const data = {};
  const actions = []; // correos que se envían después de publicar
  const webinarForEmail = () => ({ ...draft, ...data });

  try {
    if (draft.event_status === 'cancelled') {
      if (draft.zoom_webinar_id && published?.event_status !== 'cancelled') {
        try {
          await zoom.cancelWebinar(draft.zoom_webinar_id);
        } catch (err) {
          if (err.status !== 404) throw err; // si ya no existe en Zoom, se da por cancelado
        }
        const panelists = (draft.panelists || []).filter((p) => p.email);
        actions.push(() => emails.sendEventCancelled(webinarForEmail()));
        actions.push(() => emails.sendPanelistsEventCancelled(webinarForEmail(), panelists));
      }
    } else if (!draft.zoom_webinar_id) {
      const created = await zoom.createWebinar(zoomData);
      data.zoom_webinar_id = created.id;
      data.zoom_passcode = created.password;
      const { added } = await syncPanelists(created.id, draft.panelists);
      if (added.length) actions.push(() => emails.sendPanelistInvitations(webinarForEmail(), added));
    } else {
      await zoom.updateWebinar(draft.zoom_webinar_id, zoomData);
      const { added, existing } = await syncPanelists(draft.zoom_webinar_id, draft.panelists);
      if (added.length) actions.push(() => emails.sendPanelistInvitations(webinarForEmail(), added));

      const previousStart = published?.start_datetime ? new Date(published.start_datetime).getTime() : null;
      if (previousStart && previousStart !== start.getTime()) {
        actions.push(() => emails.sendScheduleChanged(webinarForEmail()));
        if (existing.length) actions.push(() => emails.sendPanelistsScheduleChanged(webinarForEmail(), existing));
      }
    }
  } catch (err) {
    strapi.log.error(`[webinar-sync] ${err.message} ${JSON.stringify(err.body || {})}`);
    await strapi.documents(UID).update({
      documentId,
      data: { zoom_sync_status: 'error', zoom_sync_error: String(err.message).slice(0, 2000) },
    });
    throw new errors.ApplicationError(`No se pudo sincronizar con Zoom: ${err.message}`);
  }

  const s = localParts(start);
  const e = localParts(end);
  Object.assign(data, {
    event_date: s.date,
    event_start_time: s.time,
    event_end_time: e.time,
    zoom_sync_status: 'synced',
    zoom_sync_error: null,
  });

  // Se guarda en el borrador; la publicación que sigue lo lleva a la versión publicada
  await strapi.documents(UID).update({ documentId, data });

  if (!actions.length) return null;
  return async () => {
    for (const action of actions) {
      await action().catch((err) => strapi.log.error(`[webinar-emails] ${err.message}`));
    }
  };
}

module.exports = { syncBeforePublish };
