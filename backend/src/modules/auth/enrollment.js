import { z } from 'zod';
import { User } from '../../models/user.js';
import { HttpError } from '../../utils/httpError.js';

export function requireEnrollment(email) {
  const mode = process.env.ENROLLMENT_MODE || (process.env.NODE_ENV === 'production' ? 'restricted' : 'open');
  if (!['open', 'restricted'].includes(mode)) throw new Error('ENROLLMENT_MODE must be open or restricted');
  if (mode === 'open') return;
  const entries = (process.env.ENROLLMENT_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (entries.some(value => value.includes('*') || !z.email().safeParse(value).success)) {
    throw new Error('ENROLLMENT_EMAILS must contain exact email addresses');
  }
  if (!entries.includes(email.toLowerCase())) {
    throw new HttpError(403, 'ENROLLMENT_RESTRICTED', 'New accounts require an invitation. Contact the deployment owner.');
  }
}

export async function requireRegistrationEnrollment(email) {
  // Existing users retain their existing registration-completion/sign-in behavior.
  if (!await User.exists({ email })) requireEnrollment(email);
}
