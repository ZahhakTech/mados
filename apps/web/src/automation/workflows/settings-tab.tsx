// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Card, Combobox, FieldRow, Icon, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch, Tag } from '@mados/ui';
import { Link, useParams } from '@tanstack/react-router';
import { Clock, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { timeZoneNames } from '@mados/shared/local-time';
import { useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { useAct } from '../../shared/act.tsx';
import { SenderSelect } from '../../shared/sender-select.tsx';
import { PURPOSE_CATEGORIES } from './list-dialogs.tsx';
import type { NotesChange } from './notes.tsx';
import { purposeName } from './send-windows.tsx';
import { NoteField } from './step-panel.tsx';
import type { Draft } from './use-draft.ts';
import type { WorkflowNotes } from './types.ts';

const CONTACT_ZONE = 'contact';
const SUB_ACCOUNT_ZONE = 'sub-account';
const NONE = 'none';

interface Senders {
  channelAccountIds: Record<string, string>;
  email: string | null;
  fromName: string | null;
}

function sendersOf(value: unknown): Senders {
  const raw = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const ids = typeof raw['channelAccountIds'] === 'object' && raw['channelAccountIds'] !== null ? (raw['channelAccountIds'] as Record<string, unknown>) : {};
  return {
    channelAccountIds: Object.fromEntries(Object.entries(ids).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    email: typeof raw['email'] === 'string' ? raw['email'] : null,
    fromName: typeof raw['fromName'] === 'string' ? raw['fromName'] : null,
  };
}

function datesOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((d): d is string => typeof d === 'string') : [];
}

export function SettingsTab({ draft, notes, onSaveNotes, readOnly }: { draft: Draft; notes: WorkflowNotes; onSaveNotes: (change: NotesChange) => void; readOnly: boolean }) {
  const { t, format } = useApp();
  const act = useAct();
  const { subAccountId } = useParams({ strict: false });
  const windows = useToolQuery('workflows.send-windows.get', {});
  const placeZone = useToolQuery('settings.get', { key: 'general.time-zone' });
  const accounts = useToolQuery('channel-accounts.list', subAccountId ? {} : null);
  const { workflow, definition } = draft;
  const [name, setName] = useState(workflow.name);
  const [quietDay, setQuietDay] = useState('');
  const settings = definition.settings;
  const set = (change: Record<string, unknown>, soon = false) => draft.edit((def) => ({ ...def, settings: { ...def.settings, ...change } }), soon ? { soon } : {});
  const zone = settings.timeZone ?? CONTACT_ZONE;
  const subAccountZone = typeof placeZone.data?.value === 'string' && placeZone.data.value !== '' ? placeZone.data.value : null;
  const zones = useMemo(() => timeZoneNames(zone === CONTACT_ZONE || zone === SUB_ACCOUNT_ZONE ? null : zone), [zone]);
  const zoneOptions = [
    { id: CONTACT_ZONE, label: t('automation.settings.zoneContact') },
    { id: SUB_ACCOUNT_ZONE, label: subAccountZone ? t('automation.settings.zoneSubAccountNamed', { zone: subAccountZone.replace(/_/g, ' ') }) : t('automation.settings.zoneSubAccountPlain') },
    ...zones.map((z) => ({ id: z, label: z.replace(/_/g, ' ') })),
  ];
  const zoneLabel = zoneOptions.find((o) => o.id === zone)?.label ?? zone;
  const senders = sendersOf(settings['senders']);
  const [fromName, setFromName] = useState(senders.fromName ?? '');
  const [notify, setNotifyShown] = useState(workflow.failureNotify === true);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const setNotify = async (on: boolean) => {
    setNotifyBusy(true);
    const done = await act({
      tool: 'workflows.failure-notifications.set',
      input: { id: workflow.id, notify: on },
      done: () => t(on ? 'automation.settings.failureNotifyOn' : 'automation.settings.failureNotifyOff'),
      refresh: ['workflows.get'],
    });
    if (done) setNotifyShown(done.notify);
    setNotifyBusy(false);
  };
  const setSenders = (change: Partial<Senders>) => set({ senders: { ...senders, ...change } });
  const quietDates = datesOf(settings['quietDates']);
  const addQuietDay = () => {
    if (!quietDay || quietDates.includes(quietDay)) return;
    set({ quietDates: [...quietDates, quietDay].sort() });
    setQuietDay('');
  };
  const byChannel = new Map<string, NonNullable<typeof accounts.data>['channelAccounts']>();
  for (const a of accounts.data?.channelAccounts ?? []) {
    if (a.channel === 'email' || a.status === 'disconnected' || a.status === 'revoked') continue;
    byChannel.set(a.channel, [...(byChannel.get(a.channel) ?? []), a]);
  }
  for (const channel of Object.keys(senders.channelAccountIds)) if (!byChannel.has(channel) && channel !== 'email') byChannel.set(channel, []);
  const types = [
    'marketing',
    ...new Set([...PURPOSE_CATEGORIES.map((c) => `informational:${c}`), ...(windows.data?.windows.map((w) => w.purpose) ?? []), workflow.type].filter((p) => p !== 'marketing')),
  ];
  const toggle = (key: 'reentry' | 'endOnReply' | 'continueOnCancel' | 'allowMultipleOpportunities' | 'markAsRead') => (
    <div className="flex items-start justify-between gap-4 py-3">
      <div className="flex flex-col">
        <Label htmlFor={`setting-${key}`}>{t(`automation.settings.${key}` as MessageKey)}</Label>
        <span className="text-caption text-text-muted">{t(`automation.settings.${key}.description` as MessageKey)}</span>
      </div>
      <Switch id={`setting-${key}`} checked={settings[key] === true} disabled={readOnly} onCheckedChange={(on) => set({ [key]: on })} />
    </div>
  );
  return (
    <div data-flat className="flex max-w-3xl flex-col py-2 md:px-1" data-testid="workflow-settings">
      <Card title={t('automation.settings.general')} data-testid="workflow-settings-general">
        <div className="flex flex-col gap-4 px-4 pb-4">
          <FieldRow label={t('automation.settings.name')} htmlFor="workflow-name-input" error={draft.error?.fieldMessage('name') ?? null}>
            <Input id="workflow-name-input" value={name} disabled={readOnly} onChange={(e) => setName(e.target.value)} onBlur={() => (name.trim() && name.trim() !== workflow.name ? void draft.rename({ name: name.trim() }) : undefined)} />
          </FieldRow>
          <FieldRow label={t('automation.settings.type')} htmlFor="workflow-type">
            <div className="flex flex-col gap-1">
              <Select value={workflow.type} disabled={readOnly} onValueChange={(type) => void draft.rename({ type })}>
                <SelectTrigger id="workflow-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {types.map((type) => (
                    <SelectItem key={type} value={type}>
                      {type === 'marketing' ? t('automation.type.marketing') : purposeName(type, t)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="text-caption text-text-muted">{t('automation.settings.typeDescription')}</span>
            </div>
          </FieldRow>
        </div>
      </Card>

      <Card title={t('automation.settings.contact')} data-testid="workflow-settings-contact">
        <div className="flex flex-col divide-y divide-border px-4 pb-1">
          {toggle('reentry')}
          {toggle('endOnReply')}
          {toggle('continueOnCancel')}
          {toggle('allowMultipleOpportunities')}
        </div>
      </Card>

      <Card title={t('automation.settings.communication')} data-testid="workflow-settings-communication">
        <div className="flex flex-col gap-4 px-4 pb-4">
          <FieldRow label={t('automation.settings.timeZone')} htmlFor="workflow-zone">
            <div className="flex flex-col gap-1">
              <Combobox
                id="workflow-zone"
                options={zoneOptions}
                value={zone}
                valueLabel={zoneLabel}
                disabled={readOnly}
                text={{ label: t('automation.settings.timeZone'), placeholder: t('automation.settings.zonePick'), search: t('automation.settings.zoneSearch'), empty: t('automation.settings.zoneNone') }}
                onValueChange={(next) => set({ timeZone: next ?? CONTACT_ZONE })}
              />
              <span className="text-caption text-text-muted">{t('automation.settings.zoneDescription')}</span>
            </div>
          </FieldRow>

          <section className="flex flex-col gap-2 border-t border-border pt-4" aria-labelledby="quiet-dates-title" data-testid="workflow-quiet-dates">
            <h3 id="quiet-dates-title" className="text-body-medium text-text">
              {t('automation.settings.quietDates')}
            </h3>
            <p className="text-small text-text-muted">{t('automation.settings.quietDatesDescription')}</p>
            {quietDates.length ? (
              <div className="flex flex-wrap gap-1">
                {quietDates.map((day) => (
                  <Tag key={day} {...(readOnly ? {} : { removeLabel: t('automation.settings.quietDateRemove', { date: format.date(new Date(`${day}T12:00:00`)) }), onRemove: () => set({ quietDates: quietDates.filter((d) => d !== day) }) })}>
                    {format.date(new Date(`${day}T12:00:00`))}
                  </Tag>
                ))}
              </div>
            ) : null}
            {readOnly ? null : (
              <div className="flex items-center gap-2">
                <Input className="w-44" type="date" aria-label={t('automation.settings.quietDateAdd')} value={quietDay} onChange={(e) => setQuietDay(e.target.value)} data-testid="quiet-date-input" />
                <Button size="sm" variant="secondary" disabled={!quietDay} onClick={addQuietDay} data-testid="quiet-date-add">
                  <Icon icon={Plus} size="sm" />
                  {t('automation.settings.quietDateAdd')}
                </Button>
              </div>
            )}
          </section>

          <section className="flex flex-col gap-2 border-t border-border pt-4" aria-labelledby="send-windows-title" data-testid="workflow-send-windows">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id="send-windows-title" className="flex items-center gap-2 text-body-medium text-text">
                <Icon icon={Clock} size="sm" className="text-text-muted" />
                {t('settings.section.send-windows')}
              </h3>
              <Button asChild size="sm" variant="ghost">
                <Link {...(subAccountId
                  ? { to: '/s/$subAccountId/settings/$section' as const, params: { subAccountId, section: 'send-windows' } }
                  : { to: '/agency/settings/$section' as const, params: { section: 'send-windows' } })} data-testid="workflow-send-windows-change">
                  {t('automation.sendWindows.change')}
                </Link>
              </Button>
            </div>
            <p className="text-small text-text-muted">{t('automation.sendWindows.inWorkflow')}</p>
            {windows.data ? (
              <ul className="flex flex-col gap-1">
                {windows.data.windows.map((w) => (
                  <li key={w.purpose} className="flex flex-wrap items-baseline justify-between gap-x-3 text-body text-text" data-testid="workflow-send-window" data-purpose={w.purpose}>
                    <span>{purposeName(w.purpose, t)}</span>
                    <span className="font-mono text-mono-small text-text-secondary">
                      {w.window ? t('automation.sendWindows.between', { opens: w.window.opens, closes: w.window.closes }) : t('automation.sendWindows.anyHour')}
                      {w.capPerDay !== null ? ` · ${t('automation.sendWindows.perDay', { count: w.capPerDay })}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>

          <section className="flex flex-col gap-3 border-t border-border pt-4" aria-labelledby="senders-title" data-testid="workflow-senders">
            <div className="flex flex-col gap-1">
              <h3 id="senders-title" className="text-body-medium text-text">
                {t('automation.settings.senders')}
              </h3>
              <p className="text-small text-text-muted">{t('automation.settings.sendersDescription')}</p>
            </div>
            <FieldRow label={t('automation.settings.fromName')} htmlFor="workflow-from-name">
              <Input
                id="workflow-from-name"
                value={fromName}
                disabled={readOnly}
                placeholder={t('automation.settings.senderDefault')}
                onChange={(e) => setFromName(e.target.value)}
                onBlur={() => (fromName.trim() !== (senders.fromName ?? '') ? setSenders({ fromName: fromName.trim() || null }) : undefined)}
                data-testid="workflow-from-name"
              />
            </FieldRow>
            <FieldRow label={t('automation.settings.fromEmail')} htmlFor="workflow-from-email">
              <SenderSelect id="workflow-from-email" value={senders.email ?? ''} disabled={readOnly} defaultLabel={t('automation.settings.senderDefault')} onChange={(address) => setSenders({ email: address || null })} />
            </FieldRow>
            {[...byChannel.entries()].map(([channel, list]) => {
              const chosen = senders.channelAccountIds[channel];
              return (
                <FieldRow key={channel} label={t('automation.settings.fromChannel', { channel: t(`conversations.channel.${channel}` as MessageKey) })} htmlFor={`workflow-from-${channel}`}>
                  <Select
                    value={chosen ?? NONE}
                    disabled={readOnly}
                    onValueChange={(v) => {
                      const rest = Object.fromEntries(Object.entries(senders.channelAccountIds).filter(([c]) => c !== channel));
                      setSenders({ channelAccountIds: v === NONE ? rest : { ...rest, [channel]: v } });
                    }}
                  >
                    <SelectTrigger id={`workflow-from-${channel}`} data-testid="workflow-from-channel" data-channel={channel}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>{t('automation.settings.senderDefault')}</SelectItem>
                      {list.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.displayName ?? a.name}
                          {a.address ? ` · ${a.address}` : ''}
                        </SelectItem>
                      ))}
                      {chosen && !list.some((a) => a.id === chosen) ? <SelectItem value={chosen}>{t('automation.settings.senderGone')}</SelectItem> : null}
                    </SelectContent>
                  </Select>
                </FieldRow>
              );
            })}
          </section>
        </div>
      </Card>

      <Card title={t('automation.settings.conversations')} data-testid="workflow-settings-conversations">
        <div className="flex flex-col divide-y divide-border px-4 pb-1">{toggle('markAsRead')}</div>
      </Card>

      <Card title={t('automation.settings.notifications')} data-testid="workflow-settings-notifications">
        <div className="flex items-start justify-between gap-4 px-4 py-3">
          <div className="flex flex-col">
            <Label htmlFor="setting-failure-notify">{t('automation.settings.failureNotify')}</Label>
            <span className="text-caption text-text-muted">{t('automation.settings.failureNotify.description')}</span>
          </div>
          <Switch id="setting-failure-notify" checked={notify} disabled={notifyBusy} onCheckedChange={(on) => void setNotify(on)} data-testid="workflow-failure-notify" />
        </div>
      </Card>

      <Card data-testid="workflow-settings-note">
        <div className="p-4">
          <NoteField key={notes.workflow ?? ''} id="workflow-settings-note-text" label={t('automation.notes.workflowNote')} text={notes.workflow} readOnly={readOnly} onSave={(text) => onSaveNotes({ workflow: text })} testId="workflow-note-settings" divided={false} />
        </div>
      </Card>
    </div>
  );
}
