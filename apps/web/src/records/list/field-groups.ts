// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Translate } from '../../i18n/translator.ts';
import { kindWord } from '../kinds.ts';
import type { RecordKindConfig } from '../types.ts';
import type { FieldRef } from '../values.tsx';
import { LINKED_FOLDER } from './linked-fields.ts';

export interface FieldGroup {
  id: string;
  label: string;
  fields: FieldRef[];
}

type CustomRef = Extract<FieldRef, { source: 'custom' }>;
const isCustom = (ref: FieldRef): ref is CustomRef => ref.source === 'custom';

export function fieldGroups(t: Translate, kind: RecordKindConfig, fields: readonly FieldRef[], folders: readonly { id: string; name: string; position: number }[]): FieldGroup[] {
  const standard = fields.filter((ref) => ref.source === 'standard');
  const custom = fields.filter(isCustom);
  const groups: FieldGroup[] = standard.length ? [{ id: 'standard', label: kindWord(t, kind, 'details'), fields: standard }] : [];
  const ordered = [...folders].sort((a, b) => a.position - b.position);
  for (const folder of ordered) {
    const inFolder = custom.filter((ref) => ref.field.folderId === folder.id);
    if (inFolder.length) groups.push({ id: folder.id, label: folder.name, fields: inFolder });
  }
  const rest = custom.filter((ref) => ref.field.folderId !== LINKED_FOLDER && !ordered.some((folder) => folder.id === ref.field.folderId));
  if (rest.length) groups.push({ id: 'other', label: t('records.fields.other'), fields: rest });
  const linked = custom.filter((ref) => ref.field.folderId === LINKED_FOLDER);
  if (linked.length) groups.push({ id: LINKED_FOLDER, label: t('records.linked.group'), fields: linked });
  return groups;
}

export function matchesField(label: string, query: string): boolean {
  const q = query.trim().toLocaleLowerCase();
  return q === '' || label.toLocaleLowerCase().includes(q);
}
