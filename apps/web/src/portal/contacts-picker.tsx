// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon } from '@mados/ui';
import { X } from 'lucide-react';
import { useState } from 'react';
import { useApp } from '../app-context.tsx';
import { ContactName } from '../money/common.tsx';
import { contactKind } from '../records/kinds.ts';
import { RecordPicker } from '../shared/record-picker.tsx';

export function ContactsPicker({ value, onChange, label, id }: { value: string[]; onChange: (ids: string[]) => void; label: string; id: string }) {
  const { t } = useApp();
  const [picking, setPicking] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2" data-testid={id}>
      {value.length ? (
        <ul className="flex flex-wrap gap-1">
          {value.map((contactId) => (
            <li key={contactId} className="inline-flex items-center gap-1 rounded-full bg-chip ps-2 text-body text-text">
              <ContactName id={contactId} />
              <Button size="icon-sm" variant="ghost" aria-label={t('portal.contacts.remove')} onClick={() => onChange(value.filter((x) => x !== contactId))}>
                <Icon icon={X} size="sm" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <RecordPicker
        kind={contactKind}
        value={picking}
        id={`${id}-search`}
        label={label}
        onChange={(contactId) => {
          setPicking(null);
          if (contactId && !value.includes(contactId)) onChange([...value, contactId]);
        }}
      />
    </div>
  );
}
