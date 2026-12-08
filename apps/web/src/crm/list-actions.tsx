// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon, Menu, MenuContent, MenuItem, MenuTrigger } from '@mados/ui';
import { useNavigate } from '@tanstack/react-router';
import { CopyCheck, GitMerge, MoreHorizontal, Plus, Settings2, Trash2, Upload } from 'lucide-react';
import { useState } from 'react';
import { useApp } from '../app-context.tsx';
import { IfMay } from '../shared/may.tsx';
import { kindWord } from '../records/kinds.ts';
import type { BulkContext } from '../records/list/record-list.tsx';
import type { RecordKindConfig } from '../records/types.ts';
import { AddRecordDialog } from './add-record.tsx';
import { AddToPipelineButton } from './add-to-pipeline.tsx';
import { MergeDialog } from './duplicates.tsx';
import { ExportButton } from './export.tsx';
import { ImportDialog, type ImportConfig } from './import-dialog.tsx';

export interface ListActionsProps {
  kind: RecordKindConfig;
  subAccountId: string;
  importConfig?: ImportConfig;
  duplicatesPath?: 'contacts/duplicates' | 'companies/duplicates';
  trash?: boolean;
  allCustom?: boolean;
}

export function ListActions({ kind, subAccountId, importConfig, duplicatesPath, trash, allCustom }: ListActionsProps) {
  const { t } = useApp();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  return (
    <>
      {importConfig ? (
        <IfMay tool={importConfig.tools.start}>
          <Button variant="secondary" onClick={() => setImporting(true)} data-testid="import-button">
            <Icon icon={Upload} size="sm" />
            {t('crm.import.button')}
          </Button>
        </IfMay>
      ) : null}
      {duplicatesPath || trash ? (
        <Menu>
          <MenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={t('crm.list.more')} data-testid="list-more">
              <Icon icon={MoreHorizontal} />
            </Button>
          </MenuTrigger>
          <MenuContent>
            {duplicatesPath ? (
              <MenuItem onSelect={() => void navigate({ to: duplicatesPath === 'contacts/duplicates' ? '/s/$subAccountId/contacts/duplicates' : '/s/$subAccountId/companies/duplicates', params: { subAccountId } })} data-testid="open-duplicates">
                <Icon icon={CopyCheck} size="sm" />
                {t('crm.duplicates.open')}
              </MenuItem>
            ) : null}
            {trash ? (
              <MenuItem onSelect={() => void navigate({ to: '/s/$subAccountId/contacts/trash', params: { subAccountId } })} data-testid="open-trash">
                <Icon icon={Trash2} size="sm" />
                {t('crm.trash.open')}
              </MenuItem>
            ) : null}
            {trash ? (
              <MenuItem onSelect={() => void navigate({ to: '/s/$subAccountId/settings/$section', params: { subAccountId, section: 'contacts' } })} data-testid="open-contact-settings">
                <Icon icon={Settings2} size="sm" />
                {t('crm.list.contactSettings')}
              </MenuItem>
            ) : null}
          </MenuContent>
        </Menu>
      ) : null}
      {kind.tools.create ? (
        <IfMay tool={kind.tools.create}>
          <Button variant="primary" onClick={() => setAdding(true)} data-testid="add-record-button">
            <Icon icon={Plus} size="sm" />
            {t('crm.add.button', { record: kindWord(t, kind, 'one') })}
          </Button>
        </IfMay>
      ) : null}
      {kind.tools.create ? <AddRecordDialog kind={kind} subAccountId={subAccountId} open={adding} onClose={() => setAdding(false)} {...(allCustom ? { allCustom } : {})} /> : null}
      {importConfig ? <ImportDialog config={importConfig} open={importing} onClose={() => setImporting(false)} /> : null}
    </>
  );
}

export function ListBulkActions({ kind, subAccountId, bulk, lead, allowed }: { kind: RecordKindConfig; subAccountId: string; bulk: BulkContext; lead: readonly string[]; allowed: (key: string) => boolean }) {
  const { t } = useApp();
  const [merging, setMerging] = useState<[string, string] | null>(null);
  const [a, b] = bulk.ids;
  return (
    <>
      <ExportButton kind={kind} bulk={bulk} lead={lead} allowed={allowed} />
      {kind.kind === 'contact' ? (
        <IfMay tool="opportunities.create">
          <AddToPipelineButton bulk={bulk} subAccountId={subAccountId} />
        </IfMay>
      ) : null}
      {kind.tools.duplicates && bulk.ids.length === 2 && a && b ? (
        <Button variant="ghost" size="sm" onClick={() => setMerging([a, b])} data-testid="bulk-merge">
          <Icon icon={GitMerge} size="sm" />
          {t('crm.merge.button')}
        </Button>
      ) : null}
      <MergeDialog
        kind={kind}
        subAccountId={subAccountId}
        ids={merging}
        onClose={(merged) => {
          setMerging(null);
          if (merged) bulk.clear();
        }}
      />
    </>
  );
}
