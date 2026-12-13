/* global __ENV */
import { ROUTES, SLO_THRESHOLDS, get } from '../lib/public-api.js';

// ROUTE = index into ROUTES: 0 candles, 1 training-status, 2 audit-events.
const route = /^\d+$/.test(__ENV.ROUTE ?? '') && ROUTES[__ENV.ROUTE];
if (!route) throw new Error(`ROUTE must be 0..${ROUTES.length - 1}, got "${__ENV.ROUTE ?? ''}"`);

export const options = {
  stages: [{ duration: '30s', target: 10 }, { duration: '1m', target: 25 }, { duration: '30s', target: 0 }],
  thresholds: SLO_THRESHOLDS,
};

export default () => get(route);
