// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { layoutEmail, renderSystemEmail, SYSTEM_EMAIL_ACTIONS, SYSTEM_EMAIL_REASONS, type EmailBrand, type LaidOutEmail, type SystemEmailKind } from '@mados/shared';

export function emailConfirmEmail(look: EmailBrand, facts: { link: string }): LaidOutEmail {
  return layoutEmail({
    brand: look,
    subject: `Confirm your email for ${look.name}`,
    preheader: 'Confirm your email so you can always get back into your workspace.',
    body: [
      { kind: 'heading', text: 'Confirm your email' },
      { kind: 'text', text: `Your ${look.name} workspace is ready. Confirm this is your email, so you can choose a password and get back in from any device.` },
      { kind: 'button', label: 'Confirm your email', url: facts.link },
      { kind: 'note', text: 'If you did not sign up, ignore this email: nothing happens until it is confirmed.' },
    ],
    footer: { why: `You got this email because someone signed up for ${look.name} with this address.` },
  });
}

export function signupTakenEmail(look: EmailBrand, facts: { signIn: string | null }): LaidOutEmail {
  return layoutEmail({
    brand: look,
    subject: `Signing up for ${look.name}`,
    body: [
      { kind: 'heading', text: 'You already have an account' },
      { kind: 'text', text: `Someone asked to sign up for ${look.name} with this email, which already has an account.` },
      ...(facts.signIn === null
        ? [{ kind: 'text' as const, text: 'Use the workspace address you normally sign in at, or ask your workspace administrator for its address.' }]
        : [{ kind: 'button' as const, label: 'Sign in to your workspace', url: facts.signIn }, { kind: 'text' as const, text: 'Forgot your password? Reset it there.' }]),
      { kind: 'note', text: 'If it was not you, ignore this email.' },
    ],
    footer: { why: `You got this email because someone tried to sign up for ${look.name} with this address.` },
  });
}

export function signupNotifyEmail(look: EmailBrand, facts: { business: string; rows: readonly (readonly [string, string])[] }): LaidOutEmail {
  return layoutEmail({
    brand: look,
    subject: `New sign-up: ${facts.business}`,
    body: [{ kind: 'rows', rows: facts.rows }],
    footer: { why: 'You got this email because this install sends each new sign-up to this address (MADOS_SIGNUP_NOTIFY_EMAIL).' },
  });
}

export function workspaceReadyEmail(look: EmailBrand, facts: { workspace: string; link: string }): LaidOutEmail {
  return layoutEmail({
    brand: look,
    subject: `Your workspace sign-in for ${facts.workspace}`,
    preheader: 'Keep this email: it has the address you sign in at.',
    body: [
      { kind: 'heading', text: 'Your workspace is ready' },
      { kind: 'text', text: `Your ${facts.workspace} workspace is ready. Save this address to sign in again or to reset your password.` },
      { kind: 'button', label: 'Sign in to your workspace', url: facts.link },
    ],
    footer: { why: `You got this email because you signed up for ${look.name}.` },
  });
}

export function signInEmail(look: EmailBrand, kind: SystemEmailKind, facts: { subject: string; heading: string; lead: string; after?: string; link: string }): LaidOutEmail {
  return layoutEmail({
    brand: look,
    subject: facts.subject,
    body: [
      { kind: 'heading', text: facts.heading },
      { kind: 'text', text: facts.lead },
      { kind: 'button', label: SYSTEM_EMAIL_ACTIONS[kind], url: facts.link },
      ...(facts.after === undefined ? [] : [{ kind: 'note' as const, text: facts.after }]),
    ],
    footer: { why: SYSTEM_EMAIL_REASONS[kind](look.name) },
  });
}

export function invitationEmail(look: EmailBrand, facts: { place: string | null; where: string; role: string | null; link: string }): LaidOutEmail {
  return signInEmail(look, 'invitation', {
    subject: facts.place === null ? `You are invited to ${look.name}` : `You are invited to ${facts.place}`,
    heading: 'You are invited',
    lead: `You are invited to work in ${facts.where}${facts.role === null ? '' : ` as ${facts.role}`}. Accept within 7 days to choose a password and sign in.`,
    link: facts.link,
  });
}

export function passwordResetEmail(look: EmailBrand, facts: { link: string }): LaidOutEmail {
  return signInEmail(look, 'password-reset', {
    subject: `Reset your ${look.name} password`,
    heading: 'Reset your password',
    lead: `Someone asked to reset your ${look.name} password. Choose a new one within an hour.`,
    after: 'If it was not you, ignore this email.',
    link: facts.link,
  });
}

export function signInPausedEmail(look: EmailBrand, facts: { minutes: number; link: string }): LaidOutEmail {
  return signInEmail(look, 'sign-in-paused', {
    subject: `Sign-in to ${look.name} is paused`,
    heading: 'Sign-in is paused',
    lead: `Someone entered a wrong password for your ${look.name} account many times, so sign-in is paused for ${facts.minutes} minutes. If it was you, try again later.\n\nIf it was not you, choose a new password within an hour.`,
    link: facts.link,
  });
}

export function wordedSignInEmail(look: EmailBrand, kind: SystemEmailKind, wording: { subject: string; body: string }, values: Readonly<Record<string, string>>): LaidOutEmail {
  return renderSystemEmail({ subject: '', body: wording.body }, values, { kind, brand: look, subject: wording.subject });
}

export function notificationEmail(look: EmailBrand, facts: { title: string; body: string; lang: string; rows?: readonly { label: string; value: string }[]; link?: string | null }): LaidOutEmail {
  const rows = facts.rows ?? [];
  return layoutEmail({
    brand: look,
    subject: `${facts.title} (${look.name})`,
    lang: facts.lang,
    body: [
      { kind: 'heading', text: facts.title },
      ...(facts.body.trim() === '' ? [] : [{ kind: 'text' as const, text: facts.body }]),
      ...(rows.length === 0 ? [] : [{ kind: 'rows' as const, rows: rows.map((r) => [r.label, r.value] as const) }]),
      ...(facts.link === undefined || facts.link === null ? [] : [{ kind: 'button' as const, label: `Open in ${look.name}`, url: facts.link }]),
    ],
    footer: { why: `You got this email because your ${look.name} Notification settings send this kind of Notification by email.` },
  });
}

const ACCOUNT_REASONS: Readonly<Record<'informational:report' | 'informational:warning', (brand: string) => string>> = {
  'informational:report': (brand) => `You got this email because you get this scheduled report from ${brand}.`,
  'informational:warning': (brand) => `You got this email because you get this warning from ${brand}.`,
};

export function accountEmail(look: EmailBrand, facts: { subject: string; text: string; purpose: 'informational:report' | 'informational:warning'; unsubscribe?: string }): LaidOutEmail {
  return layoutEmail({
    brand: look,
    subject: facts.subject,
    body: [{ kind: 'text', text: facts.text }],
    text: facts.text,
    footer: { why: ACCOUNT_REASONS[facts.purpose](look.name), ...(facts.unsubscribe === undefined ? {} : { links: [{ label: 'Unsubscribe', url: facts.unsubscribe }] }) },
  });
}
