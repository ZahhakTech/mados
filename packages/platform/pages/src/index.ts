// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export {
  COMPONENT_SETS,
  Component,
  Document,
  FORMAT_VERSION,
  KINDS,
  Kind,
  MAX_COMPONENTS,
  MAX_DEPTH,
  SET_NAMES,
  SUPPORTED_VERSIONS,
  TOKENS,
  checkDocument,
  checkStyles,
  componentSpec,
  propProblem,
  styleSafe,
  tokenRef,
  type ComponentSpec,
  type PropRules,
  type Problem,
  type PropSpec,
  type ListField,
  type PropType,
  type TokenName,
} from './format.ts';
export { DEFAULT_TOKENS, NO_FILL, fillBody, resolveTokens, type BrandTheme, type Fill, type Filled, type Tokens, type Warning } from './tokens.ts';
export { cleanHtml, htmlText, renderEmail, type EmailOptions, type RenderedEmail } from './email.ts';
export { Line, Money, PDF_MAX_PAGES, PrintData, Signed, Totals } from './print.ts';
export { buildPage, renderPdf, renderTranscript, type FieldValue, type PrintOptions } from './render.ts';
export { SandboxRefusal, createSandbox, sharedSandbox, type RenderSandbox, type SandboxLimits } from './sandbox.ts';
export { TRANSCRIPT_TEXT_LIMIT, printable, type TranscriptEntry, type TranscriptJob, type TranscriptSection } from './transcript.ts';
export { STARTERS, starter, type Starter } from './starters.ts';
export { FILL_KINDS, FilledIn, PROSE_LIMITS, fillablesIn, mapProseText, proseProblem, type FillKind, type Fillable, type ProseNode } from './prose.ts';
