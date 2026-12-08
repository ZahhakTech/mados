// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { FieldType } from '@mados/record-core';

export interface TemplateField {
  name: string;
  type: FieldType;
  folder: string | null;
  options?: string[];
}

export interface ObjectTemplate {
  id: string;
  name: string;
  category: string;
  singular: string;
  plural: string;
  nameField: string;
  fields: TemplateField[];
  links: { toKind: string; name: string; otherName: string }[];
}

export const TEMPLATES: readonly ObjectTemplate[] = [
  {
    id: 'real-estate-properties',
    name: 'Properties',
    category: 'real-estate',
    singular: 'Property',
    plural: 'Properties',
    nameField: 'Address',
    fields: [
      { name: 'Address', type: 'text', folder: null },
      { name: 'City', type: 'text', folder: null },
      { name: 'Price', type: 'money', folder: 'Listing' },
      { name: 'Status', type: 'single-choice', folder: 'Listing', options: ['For sale', 'Under offer', 'Sold'] },
      { name: 'Bedrooms', type: 'number', folder: 'Details' },
      { name: 'Floor area', type: 'number', folder: 'Details' },
    ],
    links: [{ toKind: 'contact', name: 'Seller', otherName: 'Property' }],
  },
  {
    id: 'automotive-vehicles',
    name: 'Vehicles',
    category: 'automotive',
    singular: 'Vehicle',
    plural: 'Vehicles',
    nameField: 'Registration',
    fields: [
      { name: 'Registration', type: 'text', folder: null },
      { name: 'Make', type: 'text', folder: 'Vehicle' },
      { name: 'Model', type: 'text', folder: 'Vehicle' },
      { name: 'Year', type: 'number', folder: 'Vehicle' },
      { name: 'Mileage', type: 'number', folder: 'Service' },
      { name: 'Next service', type: 'date', folder: 'Service' },
    ],
    links: [{ toKind: 'contact', name: 'Owner', otherName: 'Vehicle' }],
  },
  {
    id: 'pets',
    name: 'Pets',
    category: 'pets',
    singular: 'Pet',
    plural: 'Pets',
    nameField: 'Pet name',
    fields: [
      { name: 'Pet name', type: 'text', folder: null },
      { name: 'Species', type: 'single-choice', folder: null, options: ['Dog', 'Cat', 'Bird', 'Rabbit', 'Other'] },
      { name: 'Breed', type: 'text', folder: null },
      { name: 'Birthday', type: 'date', folder: null },
    ],
    links: [{ toKind: 'contact', name: 'Owner', otherName: 'Pet' }],
  },
];

export function templateOut(t: ObjectTemplate) {
  const folders = [...new Set(t.fields.flatMap((f) => (f.folder === null ? [] : [f.folder])))];
  return {
    id: t.id,
    name: t.name,
    category: t.category,
    singular: t.singular,
    plural: t.plural,
    fields: t.fields.map((f) => ({ name: f.name, type: f.type, folder: f.folder })),
    folders,
    links: t.links.map((l) => ({ toKind: l.toKind, name: l.name })),
  };
}
