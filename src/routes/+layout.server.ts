import type { LayoutServerLoad } from './$types';
import { canariBaseUrl } from '#lib/server/canari-url.js';

// Canari public base (same domain as the profile API) to build client-side
// "Profile" links: <canariUrl>/profile/<sub>.
const CANARI_URL = canariBaseUrl();

export const load: LayoutServerLoad = ({ locals }) => {
  return {
    user: locals.user || null,
    canariUrl: CANARI_URL,
  };
};
