import nodemailer from 'nodemailer';
import { HttpError } from '../../utils/httpError.js';

let transport;
export const mail = {
  async sendCode(email, purpose, code) {
    const { SMTP_HOST: host, SMTP_PORT, SMTP_SECURE, SMTP_USER: user, SMTP_PASS: pass, EMAIL_FROM: from } = process.env;
    const port = Number(SMTP_PORT);
    if (!host || !user || !pass || !from || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !['true','false'].includes(SMTP_SECURE) || (port === 587 && SMTP_SECURE === 'true')) {
      throw new HttpError(503,'MAIL_UNAVAILABLE','Email delivery is unavailable');
    }
    transport ??= nodemailer.createTransport({ host, port, secure: SMTP_SECURE === 'true',
      requireTLS: SMTP_SECURE !== 'true', auth: { user, pass }, connectionTimeout: 10000,
      socketTimeout: 15000, logger: false, debug: false });
    const action = purpose.startsWith('reset:') ? 'reset your password' : purpose.startsWith('login:') ? 'sign in to ClipForge' : 'verify your email';
    try {
      await transport.sendMail({ from, to: email, subject: 'ClipForge email verification',
        text: 'Your code to ' + action + ' is ' + code + '. It expires in 10 minutes. If you did not request it, ignore this email.' });
    } catch { throw new HttpError(503,'MAIL_UNAVAILABLE','Email delivery is unavailable'); }
  },
};
