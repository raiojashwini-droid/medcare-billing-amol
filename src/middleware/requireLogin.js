import { authenticateUser, requireAuthenticatedUser } from './authMiddleware.js';

// Everything under /v1 needs a login except these (login itself and public self-booking)
const PUBLIC_ROUTES = new Set([
  'POST /auth/login',
  'POST /auth/mfa/verify',
  'GET /auth/me',
  'GET /status',
  'GET /settings',
  'GET /providers',
  'GET /appointments/available-slots',
  'POST /appointments/auto-book'
]);

export const requireLogin = (req, res, next) => {
  const path = req.path.toLowerCase().replace(/\/+$/, '');
  if (PUBLIC_ROUTES.has(`${req.method} ${path}`)) {
    return authenticateUser(req, res, next);
  }
  authenticateUser(req, res, () => requireAuthenticatedUser(req, res, next));
};
