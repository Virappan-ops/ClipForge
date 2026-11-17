import { z } from 'zod';

const BCRYPT_MAX_BYTES = 72;

const withinBcryptLimit = (value) =>
  Buffer.byteLength(value, 'utf8') <= BCRYPT_MAX_BYTES;

const password = z.string().min(12).max(72).refine(
  withinBcryptLimit,
  'Password must be at most 72 UTF-8 bytes',
);

const loginPassword = z.string().min(1).refine(
  withinBcryptLimit,
  'Password must be at most 72 UTF-8 bytes',
);

export const registerSchema = z.strictObject({
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  password,
  name: z.string().trim().min(1).max(100),
});

export const loginSchema = z.strictObject({
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  password: loginPassword,
});