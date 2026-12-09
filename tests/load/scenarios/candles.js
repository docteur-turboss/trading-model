import { ROUTES, SCENARIO_OPTIONS, get } from '../lib/public-api.js';

export const options = SCENARIO_OPTIONS;

export default () => get(ROUTES[0]);
