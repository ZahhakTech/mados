// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export { KIND, OUTCOME, STATE, type Outcome } from './codes.ts';
export {
  cancelEvents,
  endEnrollments,
  moveEnrollmentRecords,
  enrolEvent,
  enrolByHand,
  enrolRecord,
  scheduleEvent,
  stillDue,
  dueEvents,
  takeDue,
  setTriggerEvents,
  setTriggerListener,
  dropTriggerListeners,
  triggerListeners,
  LISTENER_EVENT,
  type TriggerListener,
  type EnrolEventInput,
  type ScheduledEventInput,
  holdEnrollments,
  readEnrollments,
  markGrantRevoked,
  moveEnrollments,
  moveEnrollmentsByHand,
  resumeEnrollments,
  retryEnrollments,
  type EnrolRecordInput,
  type EnrollmentFilter,
  type EnrollmentState,
  type EnrollmentStatus,
  type EnrollmentStep,
} from './control.ts';
export { RELAY_RELEASE_DUE, RELAY_RELEASE_TOOL, relayReleaseKey, releaseLater } from './relay-release.ts';
export {
  PURPOSES,
  PreparedMessage,
  STEP_CONTROL,
  WORKFLOW_CONTACT_COPY,
  Step,
  StepControl,
  StepId,
  WorkflowDefinition,
  compile,
  mergeFieldNames,
  renderInput,
  stepControl,
  type Program,
  type ProgramStep,
  type Purpose,
  type TemplateValues,
  type WorkflowDefinitionInput,
} from './definition.ts';
export { createEngine, moveTimers, type Engine, type EngineOptions, type EngineStats } from './engine.ts';
export {
  controlJob,
  createJobRunner,
  finishJobItem,
  jobStep,
  readJob,
  readJobs,
  startJob,
  type Job,
  type JobItem,
  type JobItemStatus,
  type JobRunner,
  type JobRunnerOptions,
  type JobStatus,
  type JobStepInput,
  type StartJob,
} from './jobs.ts';
export type { ScopedBatchJob, ScopedBatchSource } from './scoped-batches.ts';
export { closeDuty, noteSendStep, openDuty, operationsQueue, recordSendIssue, reportSenderPaused, reportSenderResumed, type OperationsItem, type OperationsKind, type SettledSend } from './operations.ts';
export { enrolEvents, eventDay } from './enrol.ts';
export { DUE_EVENTS, DueEvent, HOOK_EVENT, HOOK_TOOL, IMPORT_EVENTS, IMPORT_TOOL, RECORDS_CHANGED, TRIGGERS, TRIGGER_TOOL, type TriggerEvent } from './triggers.ts';
export { addDemand, takeTags, type TagDemand, type Tags } from './fairness.ts';
export { DAYS_AHEAD, ENROLLMENT_KEY_DAYS, HISTORY_DAYS, maintain, type MaintenanceResult } from './maintenance.ts';
export { WEBHOOK_CHANNEL, failedAfterWrite, foundProviderId, relaySendProvider, sendHandles, sendRef, sendSeam, sendThrough, servedSendProvider, signDelivery, type LookupOptions, type LookupResult, type RelaySendOptions, type SendOptions, type SendProvider, type SendRequest, type SendResult, type ThroughOptions } from './send.ts';
export { DEFAULT_SEND_TIMEOUT_MS, createSendBound, type BoundOutcome, type SendBound, type SendBoundOptions, type SendWindow } from './bound.ts';
export {
  DEFAULT_RATES,
  DISPATCHER,
  DISPATCH_OUTCOMES,
  DispatchCharge,
  DispatchConsent,
  DispatchDestination,
  DispatchMessage,
  DispatchPrepared,
  DispatchRef,
  DispatchSender,
  DispatchSettlement,
  DispatchWait,
  createDispatcher,
  dispatchState,
  awaitingProvider,
  notYetSent,
  withdrawSends,
  unsettledSends,
  dispatchTools,
  enqueueSend,
  moveSendContacts,
  holdOutsideSendLimit,
  SEND_LIMIT_CHECK,
  mayResend,
  moveDispatchTimers,
  scheduledBy,
  type Dispatcher,
  type DispatcherOptions,
  type DispatcherStats,
} from './dispatch.ts';
export { WATCHDOG_TICK_MS } from './watchdog.ts';
export { CHARGING_HELD_RETRY_SECONDS, chargeHoldGate } from './charge-hold.ts';
export { WRITE_HOLDS_READ_MS, writeHoldsSource } from './write-hold.ts';
export {
  WorkflowVersions,
  keptPublisher,
  publishWorkflowVersion,
  stepPrincipal,
  unpublishWorkflow,
  workflowAiStepSource,
  workflowSource,
  type PublishInput,
  type PublisherGrant,
  type SystemPublishInput,
  type WorkflowVersion,
} from './workflows.ts';
export {
  SAMPLE_TRIGGER,
  createMemoryProvider,
  createSampleMessageTool,
  sampleDefinition,
  type MemoryProvider,
} from './sample/sample.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
