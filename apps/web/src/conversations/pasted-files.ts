// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface PickedFile {
  name: string;
  type: string;
  blob: Blob;
}

type Transfer = Pick<DataTransfer, 'files' | 'items' | 'getData'>;

const MADE_UP = /^image\.[a-z0-9]+$/i;

const EXTENSION: Readonly<Record<string, string>> = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico' };

const extensionOf = (file: File): string => EXTENSION[file.type] ?? /^[a-z]+\/([a-z0-9]+)$/i.exec(file.type)?.[1]?.toLowerCase() ?? /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? 'bin';

function filesOf(data: Transfer): File[] {
  if (data.files.length) return [...data.files];
  return [...data.items].flatMap((item) => (item.kind === 'file' ? [item.getAsFile()].filter((f): f is File => f !== null) : []));
}

const ABSOLUTE = /^(\/|[a-z]:[\\/]|\\\\|file:\/\/)/i;

const pathOf = (line: string): string => {
  try {
    return decodeURIComponent(line.trim());
  } catch {
    return line.trim();
  }
};

const pathsOnly = (text: string, files: readonly File[]): boolean =>
  text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .every((line) => ABSOLUTE.test(line.trim()) && files.some((file) => file.name !== '' && pathOf(line).endsWith(file.name)));

function picturesOnly(html: string): boolean {
  if (!/<img[\s>/]/i.test(html)) return false;
  const page = new DOMParser().parseFromString(html, 'text/html');
  return page.querySelector('img') !== null && (page.body.textContent ?? '').trim() === '';
}

export function fileStamp(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
}

export function pastedFiles(data: Transfer, unnamed: string, taken: ReadonlySet<string> = new Set()): PickedFile[] {
  const files = filesOf(data);
  if (files.length === 0) return [];
  const text = data.getData('text/plain').trim();
  if (text !== '' && !pathsOnly(text, files) && !picturesOnly(data.getData('text/html'))) return [];
  const given = new Set(taken);
  return files.map((file) => {
    if (file.name !== '' && !(MADE_UP.test(file.name) && !text.includes(file.name))) return { name: file.name, type: file.type, blob: file };
    const extension = extensionOf(file);
    let name = `${unnamed}.${extension}`;
    for (let n = 2; given.has(name); n++) name = `${unnamed}-${n}.${extension}`;
    given.add(name);
    return { name, type: file.type, blob: file };
  });
}

export function droppedFiles(data: DataTransfer): PickedFile[] {
  const items = [...data.items].filter((item) => item.kind === 'file');
  const files = items.length ? items.flatMap((item) => (item.webkitGetAsEntry()?.isDirectory ? [] : [item.getAsFile()].filter((f): f is File => f !== null))) : [...data.files];
  return files.map((file) => ({ name: file.name, type: file.type, blob: file }));
}
