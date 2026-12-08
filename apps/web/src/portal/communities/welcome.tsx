// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Card, FieldRow, Icon, Input, Notice, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch, Textarea } from '@mados/ui';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import type { ToolCallError } from '../../api/tools.ts';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { useAct } from '../../money/common.tsx';
import { PersonPicker } from '../../shared/people.tsx';
import type { Community, WelcomeStep } from '../types.ts';
import { COMMUNITY_READS } from './communities-part.tsx';

const STEP_KINDS = ['introduce', 'post', 'event', 'custom'] as const;

export function WelcomeSection({ community }: { community: Community }) {
  const { t } = useApp();
  const act = useAct();
  const onboarding = useToolQuery('memberships.onboarding.get', { communityId: community.id });
  const [seen, setSeen] = useState<number | null>(null);
  const [on, setOn] = useState(community.welcome.on);
  const [message, setMessage] = useState(community.welcome.message);
  const [hostId, setHostId] = useState<string | null>(community.welcome.hostId);
  const [steps, setSteps] = useState<WelcomeStep[]>(community.welcome.steps);
  const [error, setError] = useState<ToolCallError | null>(null);
  if (community.version !== seen) {
    setSeen(community.version);
    setOn(community.welcome.on);
    setMessage(community.welcome.message);
    setHostId(community.welcome.hostId);
    setSteps(community.welcome.steps);
  }
  const dirty = JSON.stringify({ on, message, hostId, steps }) !== JSON.stringify(community.welcome);
  const freshId = () => {
    let n = steps.length + 1;
    while (steps.some((s) => s.id === `step-${n}`)) n += 1;
    return `step-${n}`;
  };
  return (
    <div className="flex flex-col gap-4" data-testid="welcome-section">
      <Card title={t('portal.welcome.title')}>
        <form
          className="flex flex-col gap-3 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void act({
              tool: 'memberships.welcome.update',
              input: { communityId: community.id, on, message: message.trim(), hostId, steps },
              done: () => t('portal.welcome.saved'),
              refresh: [...COMMUNITY_READS, 'memberships.onboarding.get'],
              onError: (err) => {
                setError(err);
                return true;
              },
            });
          }}
        >
          {error?.beyond('message') ? <Notice tone="danger" title={t('portal.refused')} description={error.beyond('message')} /> : null}
          <label htmlFor="welcome-on" className="flex items-center justify-between gap-3 text-body text-text">
            {t('portal.welcome.on')}
            <Switch id="welcome-on" checked={on} onCheckedChange={setOn} data-testid="welcome-on" />
          </label>
          <FieldRow label={t('portal.welcome.message')} htmlFor="welcome-message" error={error?.fieldMessage('message') ?? null}>
            <Textarea id="welcome-message" value={message} onChange={(e) => setMessage(e.target.value)} data-testid="welcome-message" />
          </FieldRow>
          <FieldRow label={t('portal.welcome.host')}>
            <PersonPicker value={hostId} onChange={setHostId} label={t('portal.welcome.host')} clearable />
          </FieldRow>
          <fieldset className="flex flex-col gap-2">
            <legend className="pb-1 text-small text-text-muted">{t('portal.welcome.steps')}</legend>
            {steps.map((s, i) => (
              <div key={s.id} className="flex flex-wrap items-center gap-2" data-testid="welcome-step">
                <Input className="min-w-0 flex-1" aria-label={t('portal.welcome.stepLabel', { n: i + 1 })} value={s.label} onChange={(e) => setSteps(steps.map((x) => (x.id === s.id ? { ...x, label: e.target.value } : x)))} />
                <Select value={s.kind} onValueChange={(kind) => setSteps(steps.map((x) => (x.id === s.id ? { ...x, kind: kind as WelcomeStep['kind'] } : x)))}>
                  <SelectTrigger className="w-40" aria-label={t('portal.welcome.stepKind', { n: i + 1 })}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {STEP_KINDS.map((k) => (
                      <SelectItem key={k} value={k}>
                        {t(`portal.welcome.kind.${k}` as MessageKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button size="icon-sm" variant="ghost" aria-label={t('portal.welcome.removeStep', { n: i + 1 })} onClick={() => setSteps(steps.filter((x) => x.id !== s.id))}>
                  <Icon icon={Trash2} size="sm" />
                </Button>
              </div>
            ))}
            <Button size="sm" variant="ghost" className="self-start" disabled={steps.length >= 20} onClick={() => setSteps([...steps, { id: freshId(), label: '', kind: 'custom', lessonId: null }])} data-testid="welcome-add-step">
              <Icon icon={Plus} size="sm" />
              {t('portal.welcome.addStep')}
            </Button>
          </fieldset>
          <Button type="submit" variant="primary" className="self-end" disabled={!dirty || steps.some((s) => !s.label.trim())} data-testid="welcome-save">
            {t('portal.save')}
          </Button>
        </form>
      </Card>
      <Card title={t('portal.welcome.progress')} data-testid="onboarding-progress">
        {onboarding.data && onboarding.data.members.length === 0 ? <p className="p-3 text-body text-text-muted">{t('portal.welcome.noProgress')}</p> : null}
        <ul className="flex flex-col">
          {(onboarding.data?.members ?? []).map((m) => (
            <li key={m.contactId} className="flex items-center gap-2 border-b border-border px-3 py-2 last:border-b-0">
              <span className="min-w-0 flex-1 truncate text-body text-text">{m.name ?? t('shared.record.unnamed')}</span>
              <span className="font-mono text-mono-small text-text-muted">{t('portal.member.lessonsDone', { done: m.done, of: onboarding.data?.steps.length ?? 0 })}</span>
              {m.finished ? <Badge tone="success">{t('portal.welcome.finished')}</Badge> : null}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
