// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon, Input, Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger, Mono } from '@mados/ui';
import { MousePointerClick, TextQuote } from 'lucide-react';
import { useState } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';

export function SnippetPicker({ onPick }: { onPick: (words: string) => void }) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const found = useToolQuery('conversations.snippets.list', open ? (query.trim() ? { query: query.trim() } : {}) : null);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger asChild>
        <Button size="sm" variant="ghost" data-testid="text-snippet">
          <Icon icon={TextQuote} size="sm" />
          <span className="max-xl:sr-only">{t('money.email.canvas.snippet')}</span>
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className="max-h-80 w-80 overflow-y-auto" onCloseAutoFocus={(e) => e.preventDefault()}>
        <div className="p-1">
          <Input aria-label={t('money.email.canvas.snippetSearch')} placeholder={t('money.email.canvas.snippetSearch')} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.stopPropagation()} data-testid="text-snippet-search" />
        </div>
        {found.error ? <p className="p-2 text-small text-danger">{found.error.message}</p> : null}
        {found.data && found.data.snippets.length === 0 ? <MenuLabel>{t('money.email.canvas.noSnippets')}</MenuLabel> : null}
        {(found.data?.snippets ?? []).map((snippet) => (
          <MenuItem key={snippet.id} className="flex flex-col items-start gap-0.5" onSelect={() => onPick(snippet.body)} data-testid="text-snippet-option">
            <span className="text-body-medium">{snippet.name}</span>
            <span className="line-clamp-2 text-caption text-text-muted">{snippet.body}</span>
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

export function TriggerLinkPicker({ onPick }: { onPick: (name: string, url: string) => void }) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  const found = useToolQuery('links.list', open ? { kind: 'trigger', limit: 200 } : null);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger asChild>
        <Button size="sm" variant="ghost" data-testid="text-trigger-link">
          <Icon icon={MousePointerClick} size="sm" />
          <span className="max-xl:sr-only">{t('money.email.canvas.triggerLink')}</span>
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className="max-h-80 w-80 overflow-y-auto" onCloseAutoFocus={(e) => e.preventDefault()}>
        {found.error ? <p className="p-2 text-small text-danger">{found.error.message}</p> : null}
        {found.data && found.data.links.filter((l) => l.status === 'active').length === 0 ? <MenuLabel>{t('money.email.canvas.noTriggerLinks')}</MenuLabel> : null}
        {(found.data?.links ?? [])
          .filter((link) => link.status === 'active')
          .map((link) => (
            <MenuItem key={link.id} className="flex flex-col items-start gap-0.5" onSelect={() => onPick(link.name, link.shortUrl)} data-testid="text-trigger-link-option">
              <span className="text-body-medium">{link.name}</span>
              <Mono className="text-mono-meta text-text-muted">{link.target}</Mono>
            </MenuItem>
          ))}
      </MenuContent>
    </Menu>
  );
}
