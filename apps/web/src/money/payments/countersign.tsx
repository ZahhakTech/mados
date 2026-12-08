// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Dialog, DialogContent, FieldRow, Icon, Input, Notice, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mados/ui';
import { PenLine } from 'lucide-react';
import { useState } from 'react';
import type { ToolInput, ToolOutput } from '../../api/tools.generated.ts';
import type { ToolCallError } from '../../api/tools.ts';
import { useApi } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import { usePeople } from '../../shared/people.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { useAct } from '../common.tsx';
import { AdoptDialog, initialsOf } from './document-signing.tsx';
import { DOCUMENT_READS } from './documents.tsx';

type Doc = ToolOutput<'payments.documents.get'>;
type Mark = ToolInput<'payments.documents.countersign'>['signature'];

export function CountersignDialog({ doc, open, onClose }: { doc: Doc; open: boolean; onClose: () => void }) {
  const { t, format } = useApp();
  const act = useAct();
  const { session } = useApi();
  const me = usePeople().byId(session.userId)?.name ?? '';
  const business = doc.business;
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [signature, setSignature] = useState<Mark | null>(null);
  const [initials, setInitials] = useState<Mark | null>(null);
  const [adopting, setAdopting] = useState<'signature' | 'initials' | null>(null);
  const [error, setError] = useState<ToolCallError | null>(null);
  const [busy, setBusy] = useState(false);
  if (!business) return null;
  const mark = (m: Mark | null) => (m === null ? null : m.kind === 'drawn' ? <img src={m.value} alt="" className="h-10 w-auto" /> : <span className="font-signature font-regular text-title-lg">{m.value}</span>);
  const shownInitials = initials ?? (signature?.kind === 'typed' ? { kind: 'typed' as const, value: initialsOf(signature.value) } : null);
  const sign = async () => {
    if (!signature) return;
    setBusy(true);
    setError(null);
    const out = await act({
      tool: 'payments.documents.countersign',
      input: { id: doc.id, signature, ...(initials ? { initials } : {}), values },
      done: () => t('money.docDetail.countersigned', { role: business.role }),
      refresh: DOCUMENT_READS,
      undoable: false,
      onError: (caught) => {
        setError(caught);
        return true;
      },
    });
    setBusy(false);
    if (out) onClose();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent title={t('money.docDetail.countersignTitle', { role: business.role })} closeLabel={t('shell.close')} className="sm:max-w-lg" data-testid="countersign-dialog">
        <div className="flex flex-col gap-3">
          {business.fields.map((f) => {
            const label = f.label.trim() || t(`money.docEditor.kind.${f.kind}` as MessageKey);
            switch (f.kind) {
              case 'signature':
              case 'initials': {
                const m = f.kind === 'signature' ? signature : shownInitials;
                return (
                  <FieldRow key={f.id} label={label} htmlFor={`cs-${f.id}`}>
                    <Button id={`cs-${f.id}`} className="h-14 justify-start" onClick={() => setAdopting(f.kind === 'signature' || signature === null ? 'signature' : 'initials')} data-testid={`countersign-${f.kind}`}>
                      {mark(m) ?? (
                        <>
                          <Icon icon={PenLine} size="sm" />
                          {t(f.kind === 'signature' ? 'money.signing.signHere' : 'money.signing.initialHere')}
                        </>
                      )}
                    </Button>
                  </FieldRow>
                );
              }
              case 'date':
                return (
                  <FieldRow key={f.id} label={label} htmlFor={`cs-${f.id}`}>
                    <Input id={`cs-${f.id}`} value={format.date(new Date())} readOnly />
                  </FieldRow>
                );
              case 'checkbox':
                return (
                  <label key={f.id} className="flex items-center gap-2 text-body pointer-coarse:min-h-control">
                    <input type="checkbox" className="size-5 accent-accent" checked={values[f.id] === true} onChange={(e) => setValues({ ...values, [f.id]: e.target.checked })} />
                    {label}
                  </label>
                );
              case 'dropdown':
                return (
                  <FieldRow key={f.id} label={label} htmlFor={`cs-${f.id}`}>
                    <Select value={typeof values[f.id] === 'string' ? String(values[f.id]) : ''} onValueChange={(v) => setValues({ ...values, [f.id]: v })}>
                      <SelectTrigger id={`cs-${f.id}`}>
                        <SelectValue placeholder={label} />
                      </SelectTrigger>
                      <SelectContent>
                        {f.options.map((o) => (
                          <SelectItem key={o} value={o}>
                            {o}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </FieldRow>
                );
              default:
                return (
                  <FieldRow key={f.id} label={label} htmlFor={`cs-${f.id}`}>
                    <Input id={`cs-${f.id}`} value={String(values[f.id] ?? '')} maxLength={2000} onChange={(e) => setValues({ ...values, [f.id]: e.target.value })} />
                  </FieldRow>
                );
            }
          })}
          <p className="text-small text-text-secondary">{t('money.signing.consent')}</p>
          {error ? <Notice tone="danger" title={t('money.documentSign.refused')} description={error.message} /> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('records.cancel')}
            </Button>
            <Button variant="primary" disabled={busy || signature === null} onClick={() => void sign()} data-testid="countersign-submit">
              {t('money.signing.agreeSign')}
            </Button>
          </div>
        </div>
        <AdoptDialog
          key={adopting ?? 'closed'}
          open={adopting !== null}
          what={adopting ?? 'signature'}
          suggested={adopting === 'initials' ? (signature?.kind === 'typed' ? initialsOf(signature.value) : initialsOf(me)) : me}
          onClose={() => setAdopting(null)}
          onAdopt={(m) => {
            if (adopting === 'initials') setInitials(m);
            else setSignature(m);
            setAdopting(null);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
