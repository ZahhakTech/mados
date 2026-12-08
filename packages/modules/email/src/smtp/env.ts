// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type SmtpTls = 'starttls' | 'tls' | 'off';

export interface SmtpSettings {
  host: string;
  port: number;
  tls: SmtpTls;
  auth: { user: string; pass: string } | null;
  from: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const set = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
};

const ADDRESS = /^[^\s@<>"(),;:]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const DEFAULT_PORT: Readonly<Record<SmtpTls, number>> = { starttls: 587, tls: 465, off: 25 };

export function smtpFromEnv(env: Env): SmtpSettings | null {
  const host = set(env, 'MADOS_SMTP_HOST');
  if (host === undefined) return null;
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host)) throw new Error(`MADOS_SMTP_HOST is not a host name or address: ${host}`);
  const portText = set(env, 'MADOS_SMTP_PORT');
  const port = portText === undefined ? undefined : Number(portText);
  if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65_535)) throw new Error(`MADOS_SMTP_PORT is not a port: ${portText ?? ''}`);
  const tlsText = set(env, 'MADOS_SMTP_TLS')?.toLowerCase();
  if (tlsText !== undefined && tlsText !== 'starttls' && tlsText !== 'tls' && tlsText !== 'off') throw new Error(`MADOS_SMTP_TLS is starttls, tls or off, not ${tlsText}`);
  const tls: SmtpTls = tlsText ?? (port === 465 ? 'tls' : 'starttls');
  const user = set(env, 'MADOS_SMTP_USER');
  const pass = env['MADOS_SMTP_PASSWORD'] === undefined || env['MADOS_SMTP_PASSWORD'] === '' ? undefined : env['MADOS_SMTP_PASSWORD'];
  if ((user === undefined) !== (pass === undefined)) throw new Error('MADOS_SMTP_USER and MADOS_SMTP_PASSWORD are set together or not at all');
  const from = set(env, 'MADOS_SMTP_FROM');
  if (from === undefined) throw new Error('MADOS_SMTP_FROM is not set: SMTP sends every email from that address, one your SMTP server sends from');
  if (!ADDRESS.test(from)) throw new Error(`MADOS_SMTP_FROM is not an email address: ${from}`);
  return { host, port: port ?? DEFAULT_PORT[tls], tls, auth: user === undefined || pass === undefined ? null : { user, pass }, from: from.toLowerCase() };
}
