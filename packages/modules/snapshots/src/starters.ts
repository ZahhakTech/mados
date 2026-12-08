// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { stableId, type Exported } from '@mados/copying';

export interface StarterDef {
  id: string;
  name: string;
  businessType: string;
  healthcare: boolean;
  content: Exported[];
}

const sid = (starter: string, item: string) => stableId('starter', starter, item);

function starter(id: string, name: string, businessType: string, healthcare: boolean, parts: { pipeline: [string, string[]]; calendar: [string, number]; form: [string, string[]]; workflows: [string, string][] }): StarterDef {
  const pipelineId = sid(id, 'pipeline');
  const [pipelineName, stages] = parts.pipeline;
  const content: Exported[] = [
    {
      kind: 'pipeline',
      sourceId: pipelineId,
      name: pipelineName,
      definition: { stages: stages.map((s, i) => ({ key: sid(id, `stage-${i}`), name: s })) },
      refs: [],
      bindings: [],
    },
    {
      kind: 'calendar',
      sourceId: sid(id, 'calendar'),
      name: parts.calendar[0],
      definition: { durationMinutes: parts.calendar[1], hostUserBinding: true },
      refs: [],
      bindings: [{ kind: 'user', name: 'user-to-book' }],
    },
    {
      kind: 'form',
      sourceId: sid(id, 'form'),
      name: parts.form[0],
      definition: { fields: parts.form[1].map((label) => ({ label, type: 'text' })) },
      refs: [],
      bindings: [],
    },
    ...parts.workflows.map(([name, text], i): Exported => ({
      kind: 'workflow',
      sourceId: sid(id, `workflow-${i}`),
      name,
      definition: {
        type: 'marketing',
        draft: {
          triggers: [],
          steps: [
            { id: `opp${i}`, kind: 'opportunity', pipelineId, stageId: sid(id, 'stage-0'), next: `sms${i}` },
            { id: `sms${i}`, kind: 'send', channel: 'sms', body: text, next: null },
          ],
        },
      },
      refs: [{ kind: 'pipeline', id: pipelineId }],
      bindings: [{ kind: 'phone-number', name: 'sending-number' }],
    })),
  ];
  return { id, name, businessType, healthcare, content };
}

export const STARTERS: readonly StarterDef[] = [
  starter('plumbing', 'Plumbing starter', 'Plumbing', false, {
    pipeline: ['Plumbing jobs', ['New request', 'Quoted', 'Booked', 'Done']],
    calendar: ['Service call', 60],
    form: ['Request a quote', ['Name', 'Phone', 'What needs fixing']],
    workflows: [
      ['New request follow-up', 'Thanks for your request. We will call you shortly to book a visit.'],
      ['Visit reminder', 'A reminder: your plumber visits tomorrow.'],
    ],
  }),
  starter('dentist', 'Dentist starter', 'Dentist', false, {
    pipeline: ['New patients', ['Enquiry', 'Booked', 'Seen']],
    calendar: ['Check-up', 30],
    form: ['New patient enquiry', ['Name', 'Phone', 'Preferred day']],
    workflows: [['Appointment reminder', 'A reminder of your dental appointment tomorrow.']],
  }),
  starter('salon', 'Salon starter', 'Hair and beauty salon', false, {
    pipeline: ['Bookings', ['Enquiry', 'Booked', 'Regular']],
    calendar: ['Appointment', 45],
    form: ['Book an appointment', ['Name', 'Phone', 'Service']],
    workflows: [['Rebook nudge', 'It has been a while: book your next visit with us.']],
  }),
  starter('medical-clinic', 'Medical clinic starter', 'Medical clinic', true, {
    pipeline: ['Patients', ['Referral', 'Booked', 'Seen']],
    calendar: ['Consultation', 20],
    form: ['Patient referral', ['Name', 'Phone']],
    workflows: [['Consultation reminder', 'A reminder of your consultation tomorrow.']],
  }),
];

export const offered = (): StarterDef[] => STARTERS.filter((s) => !s.healthcare);

export function starterById(id: string): StarterDef | undefined {
  return offered().find((s) => s.id === id);
}
