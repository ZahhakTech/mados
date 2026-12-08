// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type * as z from 'zod';
import type { Definition } from './schemas.ts';

export interface Recipe {
  id: string;
  name: string;
  description: string;
  type: string;
  definition: z.input<typeof Definition>;
}

const trigger = (kind: string, options: Record<string, unknown> = {}) => [{ id: 'trigger', kind, options, filter: null, start: 's1' }];

export const RECIPES = [
  {
    id: 'missed-call-text-back',
    name: 'Text back a missed call',
    description: 'When a call to the business goes unanswered, the caller gets a text at once asking how you can help.',
    type: 'informational:missed-calls',
    definition: {
      format: 1,
      triggers: trigger('call.ended', { direction: 'inbound', outcome: 'missed' }),
      steps: [{ id: 's1', kind: 'send', channel: 'sms', body: "Hi {{contact.first_name}}, sorry we missed your call. How can we help? Reply here and we'll get back to you.", next: null }],
      settings: {},
    },
  },
  {
    id: 'new-lead-follow-up',
    name: 'Follow up a new lead',
    description: 'A new Contact gets a text straight away and an email the next day, and their owner gets a Task to call them.',
    type: 'informational:follow-up',
    definition: {
      format: 1,
      triggers: trigger('contact.created'),
      steps: [
        { id: 's1', kind: 'send', channel: 'sms', body: "Hi {{contact.first_name}}, thanks for getting in touch! We'll be in touch shortly.", next: 's2' },
        { id: 's2', kind: 'task', title: 'Call {{contact.first_name}} {{contact.last_name}}', assignee: 'owner', dueIn: { amount: 1, unit: 'hours' }, next: 's3' },
        { id: 's3', kind: 'wait', for: { amount: 1, unit: 'days' }, next: 's4' },
        { id: 's4', kind: 'send', channel: 'email', subject: 'Following up', body: "Hi {{contact.first_name}},\n\nJust checking in after your enquiry. Is there anything we can help with?\n\nReply to this email and we'll pick it up.", next: null },
      ],
      settings: {},
    },
  },
  {
    id: 'form-follow-up',
    name: 'Answer a form',
    description: 'Someone who fills in a form gets an email saying it arrived, and their owner gets a Task to follow up.',
    type: 'informational:follow-up',
    definition: {
      format: 1,
      triggers: trigger('form.submitted'),
      steps: [
        { id: 's1', kind: 'send', channel: 'email', subject: 'We got your message', body: "Hi {{contact.first_name}},\n\nThanks for reaching out. We've got your details and will be in touch soon.", next: 's2' },
        { id: 's2', kind: 'task', title: 'Follow up the form from {{contact.first_name}}', assignee: 'owner', dueIn: { amount: 1, unit: 'days' }, next: null },
      ],
      settings: {},
    },
  },
  {
    id: 'booking-thank-you',
    name: 'Thank someone for booking',
    description: 'A text as soon as an appointment is booked, so the customer knows it went through.',
    type: 'informational:appointments',
    definition: {
      format: 1,
      triggers: trigger('appointment.booked'),
      steps: [{ id: 's1', kind: 'send', channel: 'sms', body: "Thanks for booking, {{contact.first_name}}! We look forward to seeing you. Reply here if you need to change anything.", next: null }],
      settings: {},
    },
  },
  {
    id: 'review-after-visit',
    name: 'Ask for a review after a visit',
    description: 'Two hours after an appointment is marked as attended, the customer is asked for a review.',
    type: 'informational:reviews',
    definition: {
      format: 1,
      triggers: trigger('appointment.status-changed', { status: 'showed' }),
      steps: [
        { id: 's1', kind: 'wait', for: { amount: 2, unit: 'hours' }, next: 's2' },
        { id: 's2', kind: 'review-request', channel: 'sms', next: null },
      ],
      settings: {},
    },
  },
  {
    id: 'no-show-rebook',
    name: 'Rebook a no-show',
    description: 'When an appointment is marked as a no-show, the customer gets a friendly text offering another time.',
    type: 'informational:appointments',
    definition: {
      format: 1,
      triggers: trigger('appointment.status-changed', { status: 'no-show' }),
      steps: [{ id: 's1', kind: 'send', channel: 'sms', body: "Hi {{contact.first_name}}, we missed you today. Would you like to book another time? Just reply here.", next: null }],
      settings: {},
    },
  },
  {
    id: 'payment-thank-you',
    name: 'Thank a customer for paying',
    description: 'An email thanking the customer as soon as an invoice is paid.',
    type: 'informational:payments',
    definition: {
      format: 1,
      triggers: trigger('invoice.paid'),
      steps: [{ id: 's1', kind: 'send', channel: 'email', subject: 'Thank you for your payment', body: 'Hi {{contact.first_name}},\n\nThanks, your payment came through. We appreciate your business.', next: null }],
      settings: {},
    },
  },
  {
    id: 'hot-lead-alert',
    name: 'Tell the owner about a hot lead',
    description: 'Tagging a Contact "hot-lead" notifies their owner straight away.',
    type: 'informational:alerts',
    definition: {
      format: 1,
      triggers: trigger('tag.added', { tag: 'hot-lead' }),
      steps: [{ id: 's1', kind: 'notify', to: ['owner'], title: 'Hot lead: {{contact.first_name}} {{contact.last_name}}', body: 'Get in touch while they are keen.', next: null }],
      settings: {},
    },
  },
] satisfies Recipe[];
