// Central configuration. Every secret comes from the environment or the
// encrypted credential vault — nothing sensitive is hardcoded here.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');

const bool = (v, d = false) => (v === undefined ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const int = (v, d) => (v === undefined || v === '' ? d : parseInt(v, 10));

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: int(process.env.PORT, 3000),
  publicUrl: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${int(process.env.PORT, 3000)}`,
  internalUrl: process.env.INTERNAL_URL || `http://127.0.0.1:${int(process.env.PORT, 3000)}`,

  // Demo mode: seeds sandbox data, mounts the sandbox CRM/carrier mock APIs and
  // shows demo MFA codes on the login screen. Refused when NODE_ENV=production.
  demoMode: bool(process.env.DEMO_MODE, true) && (process.env.NODE_ENV !== 'production'),

  dbFile: process.env.DB_FILE || path.join(DATA_DIR, 'agency-csr.sqlite'),

  security: {
    // 32-byte key, base64. In production supply it from a KMS / secret manager.
    masterKey: process.env.APP_MASTER_KEY || null,
    sessionIdleMinutes: int(process.env.SESSION_IDLE_MINUTES, 15),
    sessionAbsoluteHours: int(process.env.SESSION_ABSOLUTE_HOURS, 8),
    maxFailedLogins: int(process.env.MAX_FAILED_LOGINS, 5),
    lockoutMinutes: int(process.env.LOCKOUT_MINUTES, 30),
    requireMfa: bool(process.env.REQUIRE_MFA, true),
    secureCookies: bool(process.env.SECURE_COOKIES, process.env.NODE_ENV === 'production'),
    tls: { certFile: process.env.TLS_CERT_FILE || null, keyFile: process.env.TLS_KEY_FILE || null },
  },

  ai: {
    // The AI provider only receives data when it has been vetted and is under
    // contract. Until AI_PROVIDER_APPROVED=true the deterministic engine is used.
    providerApproved: bool(process.env.AI_PROVIDER_APPROVED, false),
    model: process.env.AI_MODEL || 'claude-opus-5-5',
    effort: process.env.AI_EFFORT || 'medium',
    maxToolRounds: int(process.env.AI_MAX_TOOL_ROUNDS, 8),
  },

  email: {
    smtpUrl: process.env.SMTP_URL || null, // e.g. smtps://user:pass@smtp.example.com
    from: process.env.EMAIL_FROM || 'AI CSR <no-reply@agency.local>',
  },
  sms: {
    provider: process.env.SMS_PROVIDER || null, // 'twilio'
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || null,
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || null,
    from: process.env.SMS_FROM || null,
  },

  scheduler: {
    enabled: bool(process.env.SCHEDULER_ENABLED, true),
    tickSeconds: int(process.env.SCHEDULER_TICK_SECONDS, 60),
  },
};

if (process.env.NODE_ENV === 'production') {
  if (!config.security.masterKey) throw new Error('APP_MASTER_KEY is required in production');
  if (!config.security.secureCookies) throw new Error('SECURE_COOKIES must be on in production');
}
