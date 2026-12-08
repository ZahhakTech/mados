// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ComponentType } from 'react';
import { choiceIdOf } from '../steps.ts';
import { AppointmentNoteForm, BookingLinkForm, ConversationForm, DndForm, FindOpportunityForm, LogCallForm, VerifyEmailForm } from './actions.tsx';
import { AiForm } from './ai.tsx';
import { CopyContactForm, AssignForm, DeleteForm, ManualActionForm, NoteForm, NotifyForm, TagsForm, TaskForm, UpdateForm, WorkflowForm } from './contact.tsx';
import { CodeForm, ToolForm, WebhookForm } from './developer.tsx';
import type { FormProps } from './fields.tsx';
import { DripForm } from './drip.tsx';
import { IfElseForm } from './if-else.tsx';
import { FormatterForm, GoalForm, GotoForm, RouterForm } from './logic.tsx';
import { AbTestForm, AffiliateForm, AiCallForm, AppActionForm, ApprovalForm, BadgeForm, CallForm, ChannelAccessForm, ChannelWindowForm, ChargeForm, CommentReplyForm, FindCreateForm, InteractiveForm, InvoiceForm, LoopForm, OfferForm, PhoneMenuForm, ReviewRequestForm, VoicemailDropForm } from './more.tsx';
import { AdConversionForm, AiRepliesForm, CertificateForm, DocumentForm, DocumentSendForm, CommentForm, CustomValueForm, EngagementScoreForm, LinkRecordsForm, MergeContactsForm, OpportunityFollowersForm, OpportunityMoveForm, OpportunityOwnerForm, OpportunityRemoveForm, OpportunityStatusForm, OpportunityUpdateForm, PointsForm, SlackPostForm } from './presets.tsx';
import { AppointmentForm, OpportunityForm } from './sales.tsx';
import { SendForm } from './send.tsx';
import { WaitForm } from './wait.tsx';

const FORMS: Readonly<Record<string, ComponentType<FormProps>>> = {
  send: SendForm,
  wait: WaitForm,
  'if-else': IfElseForm,
  'copy-contact': CopyContactForm,
  tags: TagsForm,
  note: NoteForm,
  task: TaskForm,
  'manual-action': ManualActionForm,
  notify: NotifyForm,
  update: UpdateForm,
  assign: AssignForm,
  workflow: WorkflowForm,
  goal: GoalForm,
  goto: GotoForm,
  router: RouterForm,
  webhook: WebhookForm,
  code: CodeForm,
  ai: AiForm,
  tool: ToolForm,
  delete: DeleteForm,
  opportunity: OpportunityForm,
  'book-appointment': AppointmentForm,
  'appointment-status': AppointmentForm,
  formatter: FormatterForm,
  approval: ApprovalForm,
  'review-request': ReviewRequestForm,
  invoice: InvoiceForm,
  interactive: InteractiveForm,
  call: CallForm,
  'voicemail-drop': VoicemailDropForm,
  'find-create': FindCreateForm,
  'ab-test': AbTestForm,
  loop: LoopForm,
  'channel-window': ChannelWindowForm,
  'comment-reply': CommentReplyForm,
  'ai-call': AiCallForm,
  'phone-menu': PhoneMenuForm,
  charge: ChargeForm,
  'offer-access': OfferForm,
  badge: BadgeForm,
  'channel-access': ChannelAccessForm,
  affiliate: AffiliateForm,
  'app-action': AppActionForm,
  'find-opportunity': FindOpportunityForm,
  conversation: ConversationForm,
  'log-call': LogCallForm,
  drip: DripForm,
};

const PRESET_FORMS: Readonly<Record<string, ComponentType<FormProps>>> = {
  dnd: DndForm,
  'engagement-score': EngagementScoreForm,
  'verify-email': VerifyEmailForm,
  'booking-link': BookingLinkForm,
  'appointment-note': AppointmentNoteForm,
  'opportunity-owner': OpportunityOwnerForm,
  'remove-opportunity-owner': OpportunityOwnerForm,
  'opportunity-add-followers': OpportunityFollowersForm,
  'opportunity-remove-followers': OpportunityFollowersForm,
  'update-opportunity': OpportunityUpdateForm,
  'move-opportunity': OpportunityMoveForm,
  'opportunity-status': OpportunityStatusForm,
  'remove-found-opportunity': OpportunityRemoveForm,
  'issue-certificate': CertificateForm,
  'link-records': LinkRecordsForm,
  'unlink-records': LinkRecordsForm,
  'merge-contacts': MergeContactsForm,
  'ad-conversion': AdConversionForm,
  'custom-value': CustomValueForm,
  'leaderboard-points': PointsForm,
  'ai-replies': AiRepliesForm,
  'internal-comment': CommentForm,
  'slack-post': SlackPostForm,
  'send-document': DocumentForm,
  'send-document-send': DocumentSendForm,
};

export function KindFields(props: FormProps) {
  const preset = props.step.kind === 'tool' ? PRESET_FORMS[choiceIdOf(props.step) ?? ''] : undefined;
  const Form = preset ?? FORMS[props.step.kind];
  return Form ? <Form {...props} /> : null;
}
