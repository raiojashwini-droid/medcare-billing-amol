import jwt from 'jsonwebtoken';
import { prisma } from '../config/db.js';

const JWT_SECRET = process.env.JWT_SECRET || 'medcare_billing_super_secret_key';

export const RESTRICTED_DOCTOR_PROVIDERS = ['prov-anik', 'prov-davs', 'prov-tpi', 'prov-tecar'];
export const ALLOWED_DOCTOR_PROVIDERS = ['prov-josmic', 'prov-counselor'];

export const RESTRICTED_DOCTOR_NOTE_TYPES = [
  'LASER_THERAPY',
  'LASER_PROCEDURE',
  'ESWT',
  'ESWT_SHOCKWAVE',
  'TPI',
  'TRIGGER_POINT_INJECTION',
  'TECAR',
  'TECAR_THERAPY'
];

/**
 * Extract authenticated user info from JWT header or x-user-role header
 */
export const authenticateUser = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, JWT_SECRET);
      req.user = decoded;
      req.authMethod = 'jwt';
    } catch (err) {
      // Token might be invalid or expired; do not fall back to client-asserted role headers
      req.authFailed = true;
    }
  }

  // Fallback to custom role header only when no Authorization Bearer token was attempted
  if (!req.user && !req.authFailed && req.headers['x-user-role']) {
    req.user = {
      role: req.headers['x-user-role'],
      id: req.headers['x-user-id'] || 'demo-user'
    };
    req.authMethod = 'header';
  }

  next();
};

export const FULL_CLINICAL_ACCESS_ROLES = ['Super Admin', 'Billing Staff', 'Receptionist'];

export const COUNSELING_NOTE_TYPES = [
  'COUNSELOR_GENERIC',
  'COUNSELING_INDIVIDUAL_NOTE',
  'COUNSELOR_PROGRESS_NOTE',
  'COUNSELING_SESSION_NOTES',
  'COUNSELING_SESSION_NOTES_PART2'
];

export const isCounselingNoteType = (noteType = '') => {
  const normalized = String(noteType || '').trim().toUpperCase();
  if (!normalized) return false;
  return COUNSELING_NOTE_TYPES.includes(normalized) || normalized.includes('COUNSEL');
};

export const canUserAccessClinicalNote = (user, note) => {
  if (!user || !user.role || !note) return false;
  if (FULL_CLINICAL_ACCESS_ROLES.includes(user.role)) return true;

  if (user.role === 'Doctor') {
    if (RESTRICTED_DOCTOR_PROVIDERS.includes(note.providerId)) return false;
    return ALLOWED_DOCTOR_PROVIDERS.includes(note.providerId);
  }

  if (user.role === 'Therapist') {
    if (note.providerId === 'prov-davs') return true;
    if (note.providerId === 'prov-counselor' && isCounselingNoteType(note.noteType || note.type)) {
      return true;
    }
    return false;
  }

  if (user.role === 'Counselor') {
    return note.providerId === 'prov-counselor';
  }

  return false;
};

export const canUserCreateClinicalNote = (user, providerId, noteType) => {
  if (!user || !user.role) return false;
  if (FULL_CLINICAL_ACCESS_ROLES.includes(user.role)) return true;

  if (user.role === 'Doctor') {
    if (RESTRICTED_DOCTOR_PROVIDERS.includes(providerId)) return false;
    return ALLOWED_DOCTOR_PROVIDERS.includes(providerId);
  }

  if (user.role === 'Therapist') {
    if (providerId === 'prov-davs') return true;
    if (providerId === 'prov-counselor' && isCounselingNoteType(noteType)) return true;
    return false;
  }

  if (user.role === 'Counselor') {
    return providerId === 'prov-counselor';
  }

  return false;
};

export const requireAuthenticatedUser = (req, res, next) => {
  if (req.authFailed || !req.user || !req.user.role) {
    return res.status(401).json({
      error: 'Authentication required. Please provide a valid session token.',
      code: 'AUTH_REQUIRED'
    });
  }
  return next();
};

export const authorizeCounselingVisits = (req, res, next) => {
  const allowedRoles = ['Super Admin', 'Billing Staff', 'Receptionist', 'Therapist', 'Counselor'];
  if (!req.user || !allowedRoles.includes(req.user.role)) {
    return res.status(403).json({
      error: 'Access Denied: You are not authorized to access counseling visit billing records.',
      code: 'COUNSELING_VISITS_FORBIDDEN'
    });
  }
  return next();
};

export const BILLING_LEDGER_ROLES = ['Super Admin', 'Billing Staff', 'Counselor'];

export const authorizeBillingLedger = (req, res, next) => {
  if (!req.user || !BILLING_LEDGER_ROLES.includes(req.user.role)) {
    return res.status(403).json({
      error: 'Access Denied: You are not authorized to access Provider Bill Ledger appointment billing.',
      code: 'BILLING_LEDGER_FORBIDDEN'
    });
  }

  const targetProviderId = req.query.providerId || req.body?.providerId;
  if (req.user.role === 'Counselor' && targetProviderId && targetProviderId !== 'prov-counselor') {
    return res.status(403).json({
      error: 'Access Denied: Counselor role may only bill prov-counselor appointments.',
      code: 'BILLING_LEDGER_PROVIDER_FORBIDDEN'
    });
  }

  return next();
};

/**
 * Middleware: Strictly block Doctor role from accessing or modifying restricted assessment forms
 */
export const restrictDoctorAssessments = async (req, res, next) => {
  const userRole = req.user?.role;

  // Only apply restrictions if user is a Doctor
  if (userRole !== 'Doctor') {
    return next();
  }

  // 1. Check providerId in query or body
  const targetProviderId = req.query.providerId || req.body?.providerId;
  if (targetProviderId && RESTRICTED_DOCTOR_PROVIDERS.includes(targetProviderId)) {
    return res.status(403).json({
      error: 'Access forbidden: Doctor role is restricted to Pain Management and Counseling assessment forms only.',
      code: 'DOCTOR_ASSESSMENT_FORBIDDEN'
    });
  }

  // 2. Check noteType in query or body
  const targetNoteType = (req.query.type || req.body?.type || req.body?.noteType || '').toUpperCase();
  if (targetNoteType && RESTRICTED_DOCTOR_NOTE_TYPES.some(rt => targetNoteType.includes(rt))) {
    return res.status(403).json({
      error: 'Access forbidden: Doctor role is restricted to Pain Management and Counseling assessment forms only.',
      code: 'DOCTOR_ASSESSMENT_FORBIDDEN'
    });
  }

  // 3. For route params with note ID (GET /:id, PUT /:id/sign, PUT /:id/amend, DELETE /:id)
  if (req.params?.id) {
    try {
      const note = await prisma.clinicalNote.findUnique({
        where: { id: req.params.id },
        select: { providerId: true, noteType: true }
      });

      if (note) {
        const isRestrictedProvider = RESTRICTED_DOCTOR_PROVIDERS.includes(note.providerId);
        const isRestrictedType = RESTRICTED_DOCTOR_NOTE_TYPES.some(rt => (note.noteType || '').toUpperCase().includes(rt));

        if (isRestrictedProvider || isRestrictedType) {
          return res.status(403).json({
            error: 'Access forbidden: Doctor role is restricted to Pain Management and Counseling assessment forms only.',
            code: 'DOCTOR_ASSESSMENT_FORBIDDEN'
          });
        }
      }
    } catch (e) {
      console.error('Error in assessment permission check:', e);
    }
  }

  // 4. For list query without providerId: automatically filter to allowed providers if Doctor
  if (req.method === 'GET' && !req.query.providerId && !req.params?.id) {
    req.doctorFilterAllowedOnly = true;
  }

  next();
};
