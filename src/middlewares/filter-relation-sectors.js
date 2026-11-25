'use strict';

/**
 * En el selector de sectores del CMS solo se muestran los sectores de Agexport
 * (se ocultan Banguat y EBOPS). Aplica únicamente a la lista de sectores
 * disponibles (/content-manager/relations/:model/sectors), no a los ya relacionados.
 */
module.exports = (config, { strapi }) => {
  return async (ctx, next) => {
    const segments = ctx.path.split('/').filter(Boolean);
    const isAvailableSectors =
      ctx.method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'content-manager' &&
      segments[1] === 'relations' &&
      segments[3] === 'sectors';

    if (isAvailableSectors) {
      const query = ctx.query || {};
      ctx.query = {
        ...query,
        filters: { ...(query.filters || {}), source: { $eq: 'Agexport' } },
      };
    }

    await next();
  };
};
