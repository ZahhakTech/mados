// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const DEFAULT_TOKEN_VALUES = {
  'colour.primary': '#2563eb',
  'colour.accent': '#6b7280',
  'colour.background': '#ffffff',
  'colour.text': '#1f2937',
  'font.body': 'Helvetica, Arial, sans-serif',
  'font.heading': 'Helvetica, Arial, sans-serif',
  logo: null,
} as const;

export const EMAIL_LOOK = {
  width: 600,
  sectionPadding: 8,
  padding: { text: [8, 24], button: [12, 24], image: [8, 24], divider: [12, 24] },
  heading: { sizes: [26, 22, 18], lineHeight: 1.3 },
  text: { size: 16, lineHeight: 1.5 },
  footer: { size: 12, colour: '#6b7280' },
  button: { size: 16, radius: 6, innerPadding: [12, 20], colour: '#ffffff' },
  divider: { width: 1 },
  logo: { width: 160 },
  review: { star: '#f5a623', starSize: 28 },
  faq: { gap: 16 },
  product: { name: 18, price: 16 },
  spacer: { height: 16, most: 400 },
  fallback: { text: '#1f2937', primary: '#2563eb', accent: '#e5e7eb', background: '#ffffff', font: 'Helvetica, Arial, sans-serif' },
  dark: { background: '#111827', text: '#f3f4f6', muted: '#9ca3af' },
  phoneWidth: 375,
  phoneBreak: 480,
} as const;
