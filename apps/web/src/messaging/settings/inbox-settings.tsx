// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Dialog, DialogContent, EmptyState, FieldRow, Icon, Input, Mono, Notice, Skeleton, Switch, Textarea } from '@mados/ui';
import { BookOpen, Copy, MessageCircle, Pencil, Plus, Trash2, Unplug, MailCheck } from 'lucide-react';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import { fieldById } from '../../money/email/write-adapters.ts';
import { MergeFieldPicker, UnknownMergeFields, useMergeCheck, withMergeField } from '../../shared/merge-fields.tsx';
import { textareaAdapter, WriteWithAi } from '../../shared/write-with-ai.tsx';
import { ReadError, ReadOnlyNotice, SectionHeader, useSettingsAccess, useSettingsChange } from '../../settings/access.tsx';
import { SettingsCard, SettingsCardBody, SettingsField, SettingsList, SettingsSection, SettingsToggle } from '../../settings/section.tsx';
import { useToast } from '../../shell/toasts.tsx';
import type { Snippet } from '../../conversations/types.ts';
import { CreateFooter } from '../../shared/create-dialog.tsx';

const CHAT_READS = ['channel-accounts.list', 'channels.list'] as const;

export function LiveChatSection() {
  const { t } = useApp();
  const toast = useToast();
  const { refused } = useSettingsAccess();
  const { change } = useSettingsChange();
  const list = useToolQuery('channel-accounts.list', { channel: 'live-chat' });
  const { subAccountId } = useParams({ strict: false });
  const readOnly = refused !== null;
  const widgets = list.data?.channelAccounts ?? [];
  const copy = (key: string) =>
    void navigator.clipboard.writeText(key).then(
      () => toast({ message: t('messaging.chat.copied') }),
      () => toast({ message: t('messaging.chat.copyFailed'), tone: 'danger' }),
    );
  return (
    <SettingsSection width="form" data-testid="settings-live-chat">
      <SectionHeader title={t('settings.section.live-chat')} description={t('settings.section.live-chat.description')} />
      <ReadOnlyNotice />
      {list.error ? <ReadError error={list.error} onRetry={() => void list.refresh()} /> : null}
      <SettingsList
        toolbar={
          <>
            <p className="min-w-0 flex-1 text-small text-text-muted">{t('messaging.chat.builderHint')}</p>
            {subAccountId ? (
              <Button asChild variant="primary">
                <Link to="/s/$subAccountId/sites/chat-widgets" params={{ subAccountId }} search={{ new: true }} data-testid="widget-add">
                  <Icon icon={Plus} size="sm" />
                  {t('messaging.chat.add')}
                </Link>
              </Button>
            ) : null}
          </>
        }
        footer={widgets.length ? <p className="text-small text-text-muted">{t('messaging.chat.keyHint')}</p> : null}
      >
        {list.loading ? (
          <Skeleton className="m-4 h-16" />
        ) : widgets.length === 0 ? (
          <EmptyState icon={MessageCircle} title={t('messaging.chat.none')} description={t('messaging.chat.noneDescription')} />
        ) : (
          <ul className="flex flex-col divide-y divide-border" aria-label={t('settings.section.live-chat')}>
            {widgets.map((w) => (
              <li key={w.id} className="flex flex-wrap items-center gap-3 px-4 py-3" data-testid="chat-widget">
                <span className="min-w-0 flex-1 basis-40 truncate text-body-medium text-text">{w.name}</span>
                <span className="flex min-w-0 items-center gap-1">
                  <Mono className="break-all rounded-md bg-surface-subtle px-2 py-1 text-mono-meta">{w.address ?? ''}</Mono>
                  <Button size="icon-sm" variant="ghost" aria-label={t('messaging.chat.copy')} onClick={() => copy(w.address ?? '')}>
                    <Icon icon={Copy} size="sm" />
                  </Button>
                </span>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={readOnly}
                  onClick={() => void change({ tool: 'channel-accounts.disconnect', input: { id: w.id }, done: () => t('messaging.channels.disconnected', { name: w.name }), refresh: CHAT_READS })}
                >
                  <Icon icon={Unplug} size="sm" />
                  {t('messaging.channels.disconnect')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SettingsList>
    </SettingsSection>
  );
}

export function HelpCentreSection() {
  const { t } = useApp();
  const { refused } = useSettingsAccess();
  const { change } = useSettingsChange();
  const read = useToolQuery('help-centre.get', {});
  const [name, setName] = useState('');
  useEffect(() => setName(read.data?.name ?? ''), [read.data?.name]);
  const readOnly = refused !== null;
  const centre = read.data;
  return (
    <SettingsSection width="form" data-testid="settings-help-centre">
      <SectionHeader title={t('settings.section.help-centre')} description={t('settings.section.help-centre.description')} />
      <ReadOnlyNotice />
      {read.error ? <ReadError error={read.error} onRetry={() => void read.refresh()} /> : null}
      {!centre ? (
        read.error ? null : <Skeleton className="h-16 w-full" />
      ) : (
        <SettingsCard
          title={t('messaging.helpCentre.title')}
          aside={
            centre.url ? (
              <span className="flex min-w-0 items-center gap-2 text-small">
                <Icon icon={BookOpen} size="sm" className="text-text-muted" />
                <a href={centre.url} target="_blank" rel="noreferrer" className="truncate text-text-accent hover:underline">
                  {centre.url}
                </a>
                {centre.public ? <Badge tone="success">{t('messaging.helpCentre.live')}</Badge> : null}
              </span>
            ) : null
          }
          footer={
            <Button
              variant="primary"
              disabled={readOnly || !name.trim() || name === centre.name}
              onClick={() => void change({ tool: 'help-centre.update', input: { name: name.trim() }, done: () => t('messaging.helpCentre.saved'), refresh: ['help-centre.get'] })}
            >
              {t('records.save')}
            </Button>
          }
        >
          <SettingsCardBody>
            <SettingsField label={t('messaging.helpCentre.name')} htmlFor="centre-name">
              <Input id="centre-name" value={name} disabled={readOnly} onChange={(e) => setName(e.target.value)} data-testid="centre-name" />
            </SettingsField>
            <SettingsToggle
              htmlFor="centre-public"
              label={t('messaging.helpCentre.public')}
              hint={centre.public ? t('messaging.helpCentre.publicHint') : t('messaging.helpCentre.privateHint')}
              control={
                <Switch
                  id="centre-public"
                  checked={centre.public}
                  disabled={readOnly}
                  onCheckedChange={(on) => void change({ tool: 'help-centre.update', input: { public: on }, done: () => t(on ? 'messaging.helpCentre.madePublic' : 'messaging.helpCentre.madePrivate'), refresh: ['help-centre.get'] })}
                  data-testid="centre-public"
                />
              }
            />
          </SettingsCardBody>
        </SettingsCard>
      )}
    </SettingsSection>
  );
}

const SNIPPET_READS = ['conversations.snippets.list'] as const;

function SnippetDialog({ snippet, onClose }: { snippet: Snippet | 'new' | null; onClose: () => void }) {
  const { t } = useApp();
  const { change } = useSettingsChange();
  const existing = snippet === 'new' ? null : snippet;
  const [name, setName] = useState(existing?.name ?? '');
  const [folder, setFolder] = useState(existing?.folder ?? '');
  const [subject, setSubject] = useState(existing?.subject ?? '');
  const [body, setBody] = useState(existing?.body ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const merge = useMergeCheck();
  const all = useToolQuery('conversations.snippets.list', {});
  const folders = [...new Set((all.data?.snippets ?? []).flatMap((s) => (s.folder ? [s.folder] : [])))].sort();
  if (snippet === null) return null;
  const save = async (anyway = false) => {
    setProblem(null);
    if (!anyway && (await merge.stops({ texts: [body, subject] }))) return;
    merge.clear();
    const input = { name: name.trim(), body };
    const done = await change({
      tool: existing ? 'conversations.snippets.update' : 'conversations.snippets.create',
      input: existing
        ? { id: existing.id, ...input, folder: folder.trim() || null, subject: subject.trim() || null }
        : { ...input, ...(folder.trim() ? { folder: folder.trim() } : {}), ...(subject.trim() ? { subject: subject.trim() } : {}) },
      done: () => t('messaging.snippets.saved'),
      refresh: SNIPPET_READS,
      onError: (error) => {
        setProblem(error.message);
        return true;
      },
    });
    if (done.ok) onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent title={existing ? t('messaging.snippets.edit') : t('messaging.snippets.new')} description={t('messaging.snippets.mergeHint')} closeLabel={t('shell.close')}>
        <div className="flex flex-col gap-3">
          <FieldRow label={t('messaging.snippets.name')} htmlFor="snippet-name">
            <Input id="snippet-name" value={name} onChange={(e) => setName(e.target.value)} data-testid="snippet-name" />
          </FieldRow>
          <FieldRow label={t('messaging.snippets.folder')} htmlFor="snippet-folder">
            <Input id="snippet-folder" list="snippet-folders" value={folder} onChange={(e) => setFolder(e.target.value)} data-testid="snippet-folder" />
            <datalist id="snippet-folders">
              {folders.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </FieldRow>
          <FieldRow label={t('messaging.snippets.subject')} htmlFor="snippet-subject">
            <div className="flex flex-col gap-1">
              <Input id="snippet-subject" value={subject} onChange={(e) => setSubject(e.target.value)} data-testid="snippet-subject" />
              <span className="text-caption text-text-muted">{t('messaging.snippets.subjectHint')}</span>
            </div>
          </FieldRow>
          <FieldRow label={t('messaging.snippets.body')} htmlFor="snippet-body">
            <div className="flex flex-col gap-1">
              <Textarea id="snippet-body" className="min-h-28" value={body} onChange={(e) => setBody(e.target.value)} data-testid="snippet-body" />
              <div className="flex flex-wrap items-center gap-1">
                <MergeFieldPicker onPick={(field) => setBody(withMergeField(body, field))} />
                <WriteWithAi adapter={textareaAdapter(fieldById('snippet-body', HTMLTextAreaElement), () => body, setBody)} place={{ kind: 'snippet' }} testId="snippet-write-ai" />
              </div>
            </div>
          </FieldRow>
          {problem ? <Notice tone="danger" title={t('messaging.snippets.refused')} description={problem} /> : null}
          {merge.unknown ? <UnknownMergeFields fields={merge.unknown} goAhead={t('shared.mergeFields.saveAnyway')} onGoAhead={() => void save(true)} onBack={merge.clear} /> : null}
          <CreateFooter onCancel={onClose} action={t('records.save')} disabled={!name.trim() || !body.trim()} testId="snippet-save" onAction={() => void save()} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function SnippetsSection() {
  const { t } = useApp();
  const { refused } = useSettingsAccess();
  const { change } = useSettingsChange();
  const readOnly = refused !== null;
  const list = useToolQuery('conversations.snippets.list', {});
  const [editing, setEditing] = useState<Snippet | 'new' | null>(null);
  const snippets = list.data?.snippets ?? [];
  return (
    <SettingsSection width="form" data-testid="settings-snippets">
      <SectionHeader
        title={t('settings.section.snippets')}
        description={t('settings.section.snippets.description')}
        actions={
          <Button variant="primary" disabled={readOnly} onClick={() => setEditing('new')} data-testid="snippet-new">
            <Icon icon={Plus} size="sm" />
            {t('messaging.snippets.new')}
          </Button>
        }
      />
      <ReadOnlyNotice />
      {list.error ? <ReadError error={list.error} onRetry={() => void list.refresh()} /> : null}
      <SettingsList>
      {list.loading ? (
        <Skeleton className="m-4 h-16" />
      ) : snippets.length === 0 ? (
        <EmptyState icon={MessageCircle} title={t('messaging.snippets.none')} description={t('messaging.snippets.noneDescription')} />
      ) : (
        <ul className="flex flex-col divide-y divide-border" aria-label={t('settings.section.snippets')}>
          {snippets.map((s) => (
            <li key={s.id} className="flex items-start gap-3 px-4 py-3" data-testid="snippet">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-2">
                  <span className="text-body-medium text-text">{s.name}</span>
                  {s.folder ? <Badge>{s.folder}</Badge> : null}
                  {s.subject ? <Badge tone="accent">{t('messaging.snippets.email')}</Badge> : null}
                </span>
                {s.subject ? <span className="text-small-medium text-text">{s.subject}</span> : null}
                <p className="line-clamp-2 whitespace-pre-wrap text-small text-text-secondary">{s.body}</p>
              </div>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('messaging.snippets.test')}
                title={t('messaging.snippets.test')}
                onClick={() => void change({ tool: 'conversations.snippets.test', input: { id: s.id }, done: (sent) => t('messaging.snippets.tested', { to: sent.to }), refresh: [], manage: false })}
                data-testid="snippet-test"
              >
                <Icon icon={MailCheck} size="sm" />
              </Button>
              <Button size="icon-sm" variant="ghost" aria-label={t('messaging.snippets.edit')} disabled={readOnly} onClick={() => setEditing(s)}>
                <Icon icon={Pencil} size="sm" />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('messaging.snippets.delete')}
                disabled={readOnly}
                onClick={() => void change({ tool: 'conversations.snippets.delete', input: { id: s.id }, done: () => t('messaging.snippets.deleted'), refresh: SNIPPET_READS })}
              >
                <Icon icon={Trash2} size="sm" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      </SettingsList>
      <SnippetDialog key={editing === null ? 'none' : editing === 'new' ? 'new' : editing.id} snippet={editing} onClose={() => setEditing(null)} />
    </SettingsSection>
  );
}
