import nodemailer from 'nodemailer';
import { config } from './config.ts';
import { logError, logInfo } from './logger.ts';

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isSmtpConfigured(): boolean {
  return Boolean(config.smtp.host && config.smtp.port > 0);
}

export function getSmtpPublicStatus() {
  return {
    configured: isSmtpConfigured(),
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    tlsRejectUnauthorized: config.smtp.tlsRejectUnauthorized,
    user: config.smtp.user,
    from: config.smtp.from,
  };
}

function createTransporter() {
  if (!isSmtpConfigured()) {
    throw new Error('Outbound SMTP email server is not configured in .env (SMTP_HOST is empty).');
  }

  return nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    ...(config.smtp.tlsRejectUnauthorized ? {} : { tls: { rejectUnauthorized: false } }),
    ...(config.smtp.user
      ? {
          auth: {
            user: config.smtp.user,
            pass: config.smtp.password,
          },
        }
      : {}),
  });
}

export async function sendVerificationEmail(opts: {
  to: string;
  username: string;
  verifyUrl: string;
}): Promise<void> {
  const transporter = createTransporter();
  const safeUsername = escapeHtml(opts.username);
  const safeUrl = escapeHtml(opts.verifyUrl);

  try {
    await transporter.sendMail({
      from: config.smtp.from,
      to: opts.to,
      subject: 'Verify your Folio Book Server reader account',
      text: [
        `Hello ${opts.username},`,
        '',
        'Please verify your email address to activate your Folio Book Server account:',
        opts.verifyUrl,
        '',
        'This verification link expires in 24 hours. If you did not register for an account, you can safely ignore this email.',
      ].join('\n'),
      html: `
        <div style="font-family: Georgia, serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #1C1917; background: #FBF9F5; border: 1px solid #E7E5E4; border-radius: 8px;">
          <h1 style="font-size: 22px; margin: 0 0 12px;">Folio Book Server</h1>
          <p style="font-family: sans-serif; font-size: 14px; line-height: 1.6; color: #44403C;">
            Hello <strong>${safeUsername}</strong>,
          </p>
          <p style="font-family: sans-serif; font-size: 14px; line-height: 1.6; color: #44403C;">
            Confirm your email address to activate your Reader account and start reading or listening to books from your library.
          </p>
          <p style="margin: 24px 0;">
            <a href="${safeUrl}" style="display: inline-block; padding: 10px 20px; background: #9A3412; color: #FFFFFF; text-decoration: none; font-family: sans-serif; font-size: 14px; font-weight: 600; border-radius: 6px;">
              Verify Email Address
            </a>
          </p>
          <p style="font-family: monospace; font-size: 12px; color: #78716C; word-break: break-all;">
            ${safeUrl}
          </p>
          <p style="font-family: sans-serif; font-size: 12px; color: #78716C; margin-top: 20px;">
            This verification link expires in 24 hours. If you did not create this account, you can ignore this message.
          </p>
        </div>
      `,
    });
    logInfo('mail', `Sent verification email to "${opts.to}" via ${config.smtp.host}:${config.smtp.port}`);
  } catch (err) {
    logError('mail', `Failed to send verification email to "${opts.to}"`, err);
    throw err;
  }
}

export async function sendSmtpTestEmail(to: string): Promise<void> {
  const transporter = createTransporter();
  await transporter.sendMail({
    from: config.smtp.from,
    to,
    subject: 'Folio Book Server — SMTP Configuration Test',
    text: `Your Folio Book Server SMTP settings (${config.smtp.host}:${config.smtp.port}) are working properly.`,
  });
  logInfo('mail', `Sent SMTP test email to "${to}" via ${config.smtp.host}:${config.smtp.port}`);
}
