// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@mados/ui';
import { Link } from '@tanstack/react-router';
import { ClipboardCheck } from 'lucide-react';
import { useState } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { MemberNameRows } from '../common.tsx';
import { ReadState } from '../../money/common.tsx';
import type { Attempt } from '../types.ts';
import { ReviewDialog } from './lesson-activity.tsx';
import { lessonsOf } from './release.tsx';

const STATUSES = ['submitted', 'approved', 'rejected'] as const;
const ALL = 'all';

export function ReviewsPart({ subAccountId }: { subAccountId: string }) {
  const { t, format } = useApp();
  const [status, setStatus] = useState<(typeof STATUSES)[number] | typeof ALL>('submitted');
  const [courseId, setCourseId] = useState(ALL);
  const [reviewing, setReviewing] = useState<Attempt | null>(null);
  const courses = useToolQuery('memberships.courses.list', {});
  const list = useToolQuery('memberships.attempts.list', { kind: 'assignment', ...(status === ALL ? {} : { status }), ...(courseId === ALL ? {} : { courseId }) });
  const course = (id: string) => courses.data?.courses.find((c) => c.id === id);
  const lesson = (a: Attempt) => {
    const c = course(a.courseId);
    return c ? lessonsOf(c).find((l) => l.id === a.lessonId) : undefined;
  };
  return (
    <div className="flex flex-col gap-3" data-testid="reviews-part">
      <div className="flex min-w-0 flex-col">
        <h2 className="sr-only">{t('portal.part.reviews')}</h2>
      </div>
      <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label={t('portal.filters')}>
        <Select value={status} onValueChange={(v) => setStatus(STATUSES.find((s) => s === v) ?? ALL)}>
          <SelectTrigger className="w-48" aria-label={t('portal.filter.status')} data-testid="reviews-status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {t(`portal.attempts.status.${s}` as MessageKey)}
              </SelectItem>
            ))}
            <SelectItem value={ALL}>{t('portal.filter.anyStatus')}</SelectItem>
          </SelectContent>
        </Select>
        <Select value={courseId} onValueChange={setCourseId}>
          <SelectTrigger className="w-52" aria-label={t('portal.part.courses')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t('portal.reviews.anyCourse')}</SelectItem>
            {(courses.data?.courses ?? []).map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <ReadState query={list} empty={(d) => d.attempts.length === 0} icon={ClipboardCheck} emptyTitle={t('portal.reviews.empty')} testId="reviews">
        {(d) => (
          <Table data-testid="reviews-table">
            <TableHeader>
              <TableRow>
                <TableHead>{t('portal.member')}</TableHead>
                <TableHead>{t('portal.reviews.lesson')}</TableHead>
                <TableHead>{t('portal.reviews.handedIn')}</TableHead>
                <TableHead>{t('portal.status')}</TableHead>
                <TableHead className="w-24">
                  <span className="sr-only">{t('portal.actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <MemberNameRows rows={d.attempts}>{(a, name) => {
                const l = lesson(a);
                return (
                  <TableRow key={a.id} data-testid="review-row">
                    <TableCell>
                      {name}
                    </TableCell>
                    <TableCell>
                      {l ? (
                        <Link to="/s/$subAccountId/memberships/courses/$courseId/lessons/$lessonId" params={{ subAccountId, courseId: a.courseId, lessonId: a.lessonId }} className="text-body text-text hover:underline">
                          {l.name}
                        </Link>
                      ) : (
                        t('portal.item.gone')
                      )}
                      <p className="text-small text-text-muted">{course(a.courseId)?.name ?? ''}</p>
                    </TableCell>
                    <TableCell className="text-body text-text-secondary">{format.dateTime(new Date(a.createdAt))}</TableCell>
                    <TableCell>
                      <Badge tone={a.status === 'submitted' ? 'warning' : a.status === 'approved' ? 'success' : 'danger'}>{t(`portal.attempts.status.${a.status}` as MessageKey)}</Badge>
                    </TableCell>
                    <TableCell className="text-end">
                      <Button size="sm" variant={a.status === 'submitted' ? 'primary' : 'secondary'} onClick={() => setReviewing(a)} data-testid="reviews-review">
                        {t('portal.attempts.review')}
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              }}</MemberNameRows>
            </TableBody>
          </Table>
        )}
      </ReadState>
      <ReviewDialog attempt={reviewing} onClose={() => setReviewing(null)} />
    </div>
  );
}
