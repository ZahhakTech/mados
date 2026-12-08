// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface Snapshot {
  xmin: bigint;
  xmax: bigint;
  xip: bigint[];
}

export function parseSnapshot(text: string): Snapshot {
  const match = /^(\d+):(\d+):((?:\d+(?:,\d+)*)?)$/.exec(text);
  if (!match) throw new Error(`not a pg_snapshot: ${JSON.stringify(text)}`);
  const xmin = BigInt(match[1] ?? '');
  const xmax = BigInt(match[2] ?? '');
  const xip = match[3] ? match[3].split(',').map((x) => BigInt(x)) : [];
  if (xmin > xmax || xip.some((x) => x < xmin || x >= xmax)) throw new Error(`not a pg_snapshot: ${JSON.stringify(text)}`);
  return { xmin, xmax, xip };
}

export function xipLiteral(snapshot: Snapshot): string {
  return `{${snapshot.xip.join(',')}}`;
}

export const MAX_SEQ = 9223372036854775807n;

export interface RowPosition {
  txid: bigint;
  seq: bigint;
}

export function rangeStart(base: Snapshot, after: RowPosition): RowPosition {
  return after.txid >= base.xmax ? after : { txid: base.xmax - 1n, seq: MAX_SEQ };
}
