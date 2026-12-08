// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Card, Dialog, DialogContent, FieldRow, Icon, Input, Menu, MenuContent, MenuItem, MenuTrigger, Notice, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch, Textarea } from '@mados/ui';
import { Hash, MoreHorizontal, Plus } from 'lucide-react';
import { useState } from 'react';
import type { ToolCallError } from '../../api/tools.ts';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { useAct } from '../../money/common.tsx';
import { ContactsPicker } from '../contacts-picker.tsx';
import type { Channel, Community } from '../types.ts';
import { COMMUNITY_READS } from './communities-part.tsx';

const KINDS = ['open', 'private', 'announcement'] as const;

export function ChannelsSection({ community }: { community: Community }) {
  const { t } = useApp();
  const act = useAct();
  const [editing, setEditing] = useState<Channel | 'new' | null>(null);
  return (
    <Card
      title={t('portal.community.section.channels')}
      data-testid="channels-section"
      actions={
        <Button size="sm" onClick={() => setEditing('new')} data-testid="channel-add">
          <Icon icon={Plus} size="sm" />
          {t('portal.channel.add')}
        </Button>
      }
    >
      <ul className="flex flex-col">
        {community.channels.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 last:border-b-0" data-testid="channel-row">
            <Icon icon={Hash} size="sm" className="text-text-muted" />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-body-medium text-text">{c.name}</span>
              {c.description ? <span className="truncate text-small text-text-muted">{c.description}</span> : null}
            </div>
            <Badge tone="neutral">{t(`portal.channel.kind.${c.kind}` as MessageKey)}</Badge>
            {c.premium ? <Badge tone="accent">{t('portal.channel.premium')}</Badge> : null}
            {c.kind === 'private' ? <span className="text-small text-text-muted">{t('portal.channel.memberCount', { count: c.memberIds.length })}</span> : null}
            <Menu>
              <MenuTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label={t('portal.channel.actions', { name: c.name })}>
                  <Icon icon={MoreHorizontal} size="sm" />
                </Button>
              </MenuTrigger>
              <MenuContent>
                <MenuItem onSelect={() => setEditing(c)}>{t('portal.edit')}</MenuItem>
                <MenuItem
                  disabled={community.channels.length === 1}
                  onSelect={() => void act({ tool: 'memberships.channels.delete', input: { id: c.id }, done: () => t('portal.channel.deleted', { name: c.name }), refresh: COMMUNITY_READS })}
                >
                  {t('portal.delete')}
                </MenuItem>
              </MenuContent>
            </Menu>
          </li>
        ))}
      </ul>
      <ChannelDialog community={community} channel={editing} onClose={() => setEditing(null)} />
    </Card>
  );
}

function ChannelDialog({ community, channel, onClose }: { community: Community; channel: Channel | 'new' | null; onClose: () => void }) {
  const { t } = useApp();
  const act = useAct();
  const existing = channel !== null && channel !== 'new' ? channel : null;
  const [seen, setSeen] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [kind, setKind] = useState<Channel['kind']>('open');
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [premium, setPremium] = useState(false);
  const [error, setError] = useState<ToolCallError | null>(null);
  const stamp = channel === null ? null : (existing?.id ?? 'new');
  if (stamp !== seen) {
    setSeen(stamp);
    setName(existing?.name ?? '');
    setDescription(existing?.description ?? '');
    setKind(existing?.kind ?? 'open');
    setMemberIds(existing?.memberIds ?? []);
    setPremium(existing?.premium ?? false);
    setError(null);
  }
  const save = async () => {
    const done = await act({
      tool: existing ? 'memberships.channels.update' : 'memberships.channels.create',
      input: existing
        ? { id: existing.id, name: name.trim(), description: description.trim(), kind, ...(kind === 'private' ? { memberIds } : {}), ...(premium !== existing.premium ? { premium } : {}) }
        : { communityId: community.id, name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}), kind, ...(kind === 'private' ? { memberIds } : {}) },
      done: (c) => t(existing ? 'portal.channel.saved' : 'portal.channel.added', { name: c.name }),
      refresh: COMMUNITY_READS,
      onError: (e) => {
        setError(e);
        return true;
      },
    });
    if (done) onClose();
  };
  return (
    <Dialog open={channel !== null} onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent title={existing ? t('portal.channel.edit', { name: existing.name }) : t('portal.channel.add')} closeLabel={t('shell.close')} data-testid="channel-dialog">
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {error && !error.fieldMessage('name') ? <Notice tone="danger" title={t('portal.refused')} description={error.message} /> : null}
          <FieldRow label={t('portal.channel.name')} htmlFor="channel-name" error={error?.fieldMessage('name') ?? null}>
            <Input id="channel-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} data-testid="channel-name" />
          </FieldRow>
          <FieldRow label={t('portal.course.descriptionLabel')} htmlFor="channel-description">
            <Textarea id="channel-description" value={description} onChange={(e) => setDescription(e.target.value)} />
          </FieldRow>
          <FieldRow label={t('portal.channel.kind')}>
            <Select value={kind} onValueChange={(v) => setKind(v as Channel['kind'])}>
              <SelectTrigger className="w-full" aria-label={t('portal.channel.kind')} data-testid="channel-kind">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {KINDS.map((k) => (
                  <SelectItem key={k} value={k}>
                    {t(`portal.channel.kind.${k}` as MessageKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FieldRow>
          {kind === 'private' ? (
            <FieldRow label={t('portal.channel.members')}>
              <ContactsPicker value={memberIds} onChange={setMemberIds} label={t('portal.contacts.add')} id="channel-members" />
            </FieldRow>
          ) : null}
          {existing ? (
            <label htmlFor="channel-premium" className="flex items-center justify-between gap-3 text-body text-text">
              <span className="flex flex-col">
                {t('portal.channel.premiumSwitch')}
                <span className="text-small text-text-muted">{t('portal.channel.premiumHint')}</span>
              </span>
              <Switch id="channel-premium" checked={premium} onCheckedChange={setPremium} data-testid="channel-premium" />
            </label>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t('records.cancel')}
            </Button>
            <Button variant="primary" type="submit" disabled={!name.trim()} data-testid="channel-save">
              {t('portal.save')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
