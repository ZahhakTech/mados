// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, EmptyState, Icon, Skeleton, Tooltip } from '@mados/ui';
import { Link } from '@tanstack/react-router';
import { ExternalLink, MessagesSquare, Phone, SquarePen } from 'lucide-react';
import { Suspense, lazy, useCallback, useState } from 'react';
import { useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import { useDial } from '../messaging/phone/dial.ts';
import { ContactAvatar, ContactName } from './contact-name.tsx';
import type { Message } from './types.ts';

const Thread = lazy(async () => ({ default: (await import('./thread.tsx')).Thread }));
const Composer = lazy(async () => ({ default: (await import('./composer.tsx')).Composer }));
const NewMessageDialog = lazy(async () => ({ default: (await import('./new-message.tsx')).NewMessageDialog }));

function Open({ id }: { id: string }) {
  const opened = useToolQuery('conversations.get', { id });
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [repliesWanted, setRepliesWanted] = useState(false);
  const done = useCallback(() => setReplyTo(null), []);
  const loading = <Skeleton className="m-3 h-40" />;
  if (!opened.data) return loading;
  return (
    <Suspense fallback={loading}>
      <div className="flex min-h-0 flex-1 flex-col">
        <Thread conversation={opened.data} onReply={setReplyTo} repliesWanted={repliesWanted} />
        <Composer key={opened.data.id} conversation={opened.data} replyTo={replyTo} onReplyDone={done} onRepliesWanted={setRepliesWanted} />
      </div>
    </Suspense>
  );
}

export function ContactConversation({ contactId, subAccountId }: { contactId: string; subAccountId: string }) {
  const { t } = useApp();
  const dial = useDial();
  const [writing, setWriting] = useState(false);
  const latest = useToolQuery('conversations.list', { filter: { contactId }, limit: 1 });
  const id = latest.data?.conversations[0]?.id ?? null;
  return (
    <section aria-label={t('conversations.contact.conversation')} className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="contact-conversation">
      <div className="flex h-11 shrink-0 items-end justify-between gap-2 border-b border-border px-4">
        <span className="-mb-px inline-flex h-full items-center gap-1.5 border-b-2 border-text px-1 text-body-medium text-text">
          <Icon icon={MessagesSquare} size="sm" />
          {t('conversations.contact.tab')}
        </span>
        {id ? (
          <Button asChild variant="ghost" size="sm" className="mb-1.5">
            <Link to="/s/$subAccountId/conversations/$conversationId" params={{ subAccountId, conversationId: id }} data-testid="contact-conversation-open">
              <Icon icon={ExternalLink} size="sm" />
              {t('conversations.contact.openInInbox')}
            </Link>
          </Button>
        ) : null}
      </div>
      <div className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4">
        <ContactAvatar contactId={contactId} size={32} />
        <ContactName contactId={contactId} className="min-w-0 flex-1 truncate text-heading text-text" />
        <Tooltip label={t('conversations.callContact')}>
          <Button size="icon-sm" variant="ghost" className="max-sm:pointer-coarse:size-control" aria-label={t('conversations.callContact')} onClick={() => dial({ contactId })} data-testid="contact-conversation-call">
            <Icon icon={Phone} size="sm" />
          </Button>
        </Tooltip>
      </div>
      {latest.error ? <p className="p-3 text-small text-danger">{latest.error.message}</p> : null}
      {!latest.data ? (
        <Skeleton className="m-3 h-24" />
      ) : id ? (
        <Open id={id} />
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState
            icon={MessagesSquare}
            title={t('conversations.contact.none')}
            description={t('conversations.contact.noneDescription')}
            action={
              <Button variant="primary" onClick={() => setWriting(true)} data-testid="contact-conversation-new">
                <Icon icon={SquarePen} size="sm" />
                {t('conversations.new.title')}
              </Button>
            }
          />
        </div>
      )}
      <Suspense fallback={null}>
        <NewMessageDialog open={writing} contactId={contactId} subAccountId={subAccountId} stay onClose={() => setWriting(false)} />
      </Suspense>
    </section>
  );
}
