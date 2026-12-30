import 'dotenv/config';

if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  throw new Error('JWT_SECRET must be set in production.');
}

export const JWT_SECRET = process.env.JWT_SECRET || 'local_development_only_secret';
