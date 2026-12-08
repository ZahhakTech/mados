// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useEffect, useRef, useState } from 'react';
import { ToolCallError } from '../../api/tools.ts';
import { useApi } from '../../api/api-context.tsx';
import { approvalOf, openSignInWindow, type SignInWindow } from '../../shared/sign-in-window.ts';
import { useApp } from '../../app-context.tsx';
import { useSettingsChange } from '../../settings/access.tsx';
import { googleProblemOf, type GoogleProblem } from './google-sign-in.ts';

export type SignInProvider = 'gmail' | 'outlook';

export const MAILBOX_READS = ['mailboxes.list'] as const;

export interface SignInWait {
  provider: SignInProvider;
  problem: string | null;
  google: GoogleProblem | null;
}

class Unavailable extends Error {}

export interface MailboxSignIn {
  waiting: SignInWait | null;
  start: (provider: SignInProvider, onConnected?: () => void) => void;
  cancel: () => void;
}

export function useMailboxSignIn(): MailboxSignIn {
  const { t } = useApp();
  const api = useApi();
  const { change } = useSettingsChange();
  const [waiting, setWaiting] = useState<SignInWait | null>(null);
  const open = useRef<SignInWindow | null>(null);
  useEffect(() => () => open.current?.cancel(), []);
  const start = (provider: SignInProvider, onConnected?: () => void) => {
    open.current?.cancel();
    const stopped = (problem: string | null, google: GoogleProblem | null = null) => setWaiting({ provider, problem, google });
    stopped(null);
    const signIn = openSignInWindow({
      name: 'mados-mailbox-sign-in',
      type: 'mailbox-sign-in',
      ask: async () => {
        const link = await api.call('mailboxes.sign-in-link', { provider });
        const approval = link.available && link.url !== null ? approvalOf(link.url) : null;
        if (approval === null) throw new Unavailable();
        return approval;
      },
      accept: (data) => data['network'] === provider,
      onBlocked: () => stopped(t('messaging.channels.popupBlocked')),
    });
    open.current = signIn;
    void signIn.result.then(async (outcome) => {
      if (open.current !== signIn) return;
      open.current = null;
      if (outcome.kind === 'closed') {
        if (provider === 'gmail') return setWaiting((now) => (now?.problem ? now : { provider, problem: null, google: googleProblemOf(outcome) }));
        return setWaiting((now) => (now?.problem ? now : null));
      }
      if (outcome.kind === 'failed') {
        const problem = outcome.error instanceof Unavailable ? t('messaging.email.signInUnavailable') : outcome.error instanceof ToolCallError ? outcome.error.message : String(outcome.error);
        return stopped(problem);
      }
      if (outcome.kind === 'refused') return provider === 'gmail' ? stopped(null, googleProblemOf(outcome)) : stopped(t('messaging.channels.signInNotFinished'));
      const done = await change({
        tool: 'mailboxes.connect',
        input: { provider, credentials: { code: outcome.code, state: outcome.state } },
        done: (m) => t('messaging.email.mailboxConnected', { address: m.address }),
        refresh: MAILBOX_READS,
        manage: false,
        onError: (error) => {
          stopped(error.message);
          return true;
        },
      });
      if (done.ok) {
        setWaiting(null);
        onConnected?.();
      }
    });
  };
  const cancel = () => {
    open.current?.cancel();
    open.current = null;
    setWaiting(null);
  };
  return { waiting, start, cancel };
}
