// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { slug } from '@mados/record-core';
import { atAccountPrice, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import type { Gateway } from '../gateway.ts';
import { AiUsage, IMAGE_ESTIMATE, Money, aiTool } from './shapes.ts';

export const AI_MEDIA_LIMIT_BYTES = 20 * 1024 * 1024;
const EDITABLE = ['image/png', 'image/jpeg', 'image/webp'];

const MediaFile = z.looseObject({ id: z.uuid(), name: z.string(), kind: z.string() });

async function called(context: ToolContext, tool: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await context.tools.call(tool, input);
  if (!result.ok) throw new ToolError(result.error);
  return (result.data ?? {}) as Record<string, unknown>;
}

const imageOf = (reply: Awaited<ReturnType<Gateway['call']>>['reply']) => {
  if (reply.kind !== 'image') throw new ToolError({ code: 'internal', message: 'AI could not make an image just now. Nothing was saved; please try again in a moment.' });
  return reply.image;
};

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

const extensionOf = (contentType: string) => (contentType === 'image/jpeg' ? 'jpg' : contentType === 'image/webp' ? 'webp' : 'png');

export function mediaTools(gateway: Gateway): AnyTool[] {
  const generate = aiTool({
    name: 'ai.media.generate',
    title: 'Make an image with AI',
    description:
      "Makes an image from a prompt and saves it in the media library (in a folder when given), or in a Record's files with recordId. Nothing is published. It shows what it cost, which the Wallet holds before the model runs.",
    input: z.object({ prompt: z.string().trim().min(1).max(4_000), name: z.string().trim().min(1).max(255).optional(), folderId: z.uuid().optional(), recordId: z.uuid().optional() }),
    output: z.object({ file: MediaFile, cost: Money.nullable(), usage: AiUsage }),
    tables: ['ai_calls', 'media_files', 'media_file_versions', 'record_files'],
    actionClass: 'irreversible',
    undo: { none: "The image's cost stays charged; delete the file to remove it." },
    spends: { estimate: atAccountPrice([['ai.image', 1]], IMAGE_ESTIMATE) },
    permission: { module: 'media', action: 'create' },
    examples: [{ prompt: 'A clean, bright kitchen in the morning light' }],
    handler: async (input, context) => {
      await gateway.requireFeature(context, 'media');
      if (input.folderId !== undefined) await called(context, 'media.files.list', { folderId: input.folderId, limit: 1 });
      const answer = await gateway.call(context, { feature: 'media', kind: 'image', messages: [{ role: 'user', content: input.prompt }] });
      const image = imageOf(answer.reply);
      const name = input.name ?? `${slug(input.prompt).slice(0, 60) || 'image'}.${extensionOf(image.contentType)}`;
      const file =
        input.recordId === undefined
          ? await called(context, 'media.files.upload', { name, contentType: image.contentType, contentBase64: image.contentBase64, ...(input.folderId === undefined ? {} : { folderId: input.folderId }) })
          : await called(context, 'records.files.upload', { recordId: input.recordId, name, contentType: image.contentType, contentBase64: image.contentBase64 });
      return { file: { kind: 'image', ...file } as z.input<typeof MediaFile>, cost: answer.usage.cost, usage: answer.usage };
    },
  });

  const edit = aiTool({
    name: 'ai.media.edit',
    title: 'Edit an image with AI',
    description: `Edits an image of the media library from a prompt and saves the result as a new file beside it; the image itself stays as it was. Images up to ${AI_MEDIA_LIMIT_BYTES / 1024 / 1024} MB in PNG, JPEG or WebP; anything else is refused before anything is charged.`,
    input: z.object({ fileId: z.uuid(), prompt: z.string().trim().min(1).max(4_000) }),
    output: z.object({ file: MediaFile, sourceFileId: z.uuid(), cost: Money.nullable(), usage: AiUsage }),
    tables: ['ai_calls', 'media_files', 'media_file_versions'],
    actionClass: 'irreversible',
    undo: { none: "The edit's cost stays charged; delete the new file to remove it." },
    spends: { estimate: atAccountPrice([['ai.image', 1]], IMAGE_ESTIMATE) },
    permission: { module: 'media', action: 'create' },
    examples: [{ fileId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', prompt: 'Put it on a white background' }],
    handler: async (input, context) => {
      await gateway.requireFeature(context, 'media');
      const source = await called(context, 'media.files.get', { id: input.fileId });
      const size = typeof source['size'] === 'number' ? source['size'] : 0;
      if (size > AI_MEDIA_LIMIT_BYTES) {
        throw new ToolError({
          code: 'invalid_input',
          message: `The file is too big for the image model: at most ${AI_MEDIA_LIMIT_BYTES / 1024 / 1024} MB. Nothing was charged.`,
          fields: [{ path: 'fileId', message: `Above ${AI_MEDIA_LIMIT_BYTES / 1024 / 1024} MB.` }],
        });
      }
      const contentType = textOf(source['contentType']);
      if (!EDITABLE.includes(contentType)) {
        throw new ToolError({ code: 'invalid_input', message: 'The image model edits only PNG, JPEG and WebP images. Nothing was charged.', fields: [{ path: 'fileId', message: 'Not a PNG, JPEG or WebP image.' }] });
      }
      const bytes = await called(context, 'media.files.content', { id: input.fileId });
      const name = textOf(bytes['name']) || 'image';
      const answer = await gateway.call(context, {
        feature: 'media',
        kind: 'image',
        messages: [{ role: 'user', content: input.prompt }],
        files: [{ name, contentType, contentBase64: textOf(bytes['contentBase64']) }],
      });
      const image = imageOf(answer.reply);
      const base = name.replace(/\.[^.]+$/, '');
      const folderId = typeof source['folderId'] === 'string' ? source['folderId'] : undefined;
      const file = await called(context, 'media.files.upload', {
        name: `${base} (edited).${extensionOf(image.contentType)}`,
        contentType: image.contentType,
        contentBase64: image.contentBase64,
        ...(folderId === undefined ? {} : { folderId }),
      });
      return { file: file as z.input<typeof MediaFile>, sourceFileId: input.fileId, cost: answer.usage.cost, usage: answer.usage };
    },
  });

  return [generate, edit];
}
