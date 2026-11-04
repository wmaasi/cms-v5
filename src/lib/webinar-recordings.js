'use strict';

const { errors } = require('@strapi/utils');
const { Storage } = require('@google-cloud/storage');

const UID = 'api::webinar.webinar';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const COPY_AFTER = 30 * MIN;   // esperar a que Zoom procese la grabación
const COPY_WINDOW = 30 * DAY;  // Zoom borra las grabaciones a los 30 días
const LINK_TTL = 4 * 60 * MIN; // los enlaces de la grabación duran 4 horas

const storage = new Storage();
const bucket = () => storage.bucket(process.env.RECORDINGS_BUCKET);

const slugify = (s) =>
  (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

// Webinars de Zoom ya terminados que todavía no tienen grabación copiada
async function listPending() {
  const now = Date.now();
  const webinars = await strapi.documents(UID).findMany({
    status: 'published',
    filters: {
      provider: 'zoom',
      event_status: { $ne: 'cancelled' },
      zoom_webinar_id: { $notNull: true },
      recording_path: { $null: true },
      start_datetime: { $gte: new Date(now - COPY_WINDOW).toISOString(), $lte: new Date(now).toISOString() },
    },
    fields: ['title', 'event_date', 'start_datetime', 'duration_minutes', 'zoom_webinar_id'],
    limit: 200,
  });

  return webinars
    .filter((w) => now > new Date(w.start_datetime).getTime() + (w.duration_minutes || 0) * MIN + COPY_AFTER)
    .map((w) => ({
      documentId: w.documentId,
      zoomWebinarId: w.zoom_webinar_id,
      title: w.title,
      folder: `webinars/${w.event_date}_${slugify(w.title)}_${w.documentId}`,
    }));
}

// El job avisa que terminó de copiar. Se escribe en ambas versiones del webinar
// (borrador y publicada) sin publicar, para no resincronizar con Zoom ni notificar.
async function markComplete(documentId, recordingPath) {
  if (!documentId || !recordingPath) throw new errors.ValidationError('Faltan documentId o recordingPath');
  const result = await strapi.db.query(UID).updateMany({
    where: { documentId },
    data: { recording_path: recordingPath, recording_status: 'available' },
  });
  return result?.count ?? 0;
}

// Enlaces temporales para ver la grabación (ruta pública)
async function getRecordingLinks(documentId) {
  const w = await strapi.documents(UID).findOne({ documentId, status: 'published' });
  if (!w || w.recording_status !== 'available' || !w.recording_path) {
    throw new errors.NotFoundError('Grabación no disponible');
  }
  if (w.access_type === 'paid') {
    throw new errors.ApplicationError('Esta grabación requiere un código de acceso');
  }

  const expires = Date.now() + LINK_TTL;
  const sign = async (path) => {
    const file = bucket().file(path);
    const [exists] = await file.exists();
    if (!exists) return null;
    const [url] = await file.getSignedUrl({ version: 'v4', action: 'read', expires });
    return url;
  };

  const folder = w.recording_path.slice(0, w.recording_path.lastIndexOf('/'));
  const [video, transcript, captions] = await Promise.all([
    sign(w.recording_path),
    sign(`${folder}/transcript.vtt`),
    sign(`${folder}/captions.vtt`),
  ]);
  if (!video) throw new errors.NotFoundError('Grabación no disponible');

  return { video, transcript, captions, expiresAt: new Date(expires).toISOString() };
}

module.exports = { listPending, markComplete, getRecordingLinks };
