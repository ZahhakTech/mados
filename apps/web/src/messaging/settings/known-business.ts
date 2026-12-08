// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export function registrationOf(country: string | null, companyNumber: string | null, taxId: string | null): { register: string; number: string } | null {
  if ((country === 'US' || country === 'CA') && taxId) return { register: country === 'US' ? 'US:EIN' : 'CA:CBN', number: taxId };
  if ((country === 'GB' || country === 'AU') && companyNumber) return { register: country === 'GB' ? 'UK:CRN' : 'AU:ACN', number: companyNumber };
  return null;
}

export function contactOf(profile: { contactName: string | null; email: string | null } | undefined, user: { name: string; email: string } | null | undefined): { name: string; email: string | null } | null {
  if (profile?.contactName) return { name: profile.contactName, email: profile.email };
  return user ? { name: user.name, email: user.email } : null;
}
