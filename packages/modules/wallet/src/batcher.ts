// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

type Pending<Op, Res> = { op: Op; resolve: (r: Res) => void; reject: (e: unknown) => void };
type Lane<Op, Res> = { items: Pending<Op, Res>[]; running: boolean };

export class SliceBatcher<Op, Res> {
  private readonly lanes = new Map<string, Lane<Op, Res>>();
  readonly stats = { batches: 0, items: 0, largest: 0 };
  private readonly max: number;
  private readonly apply: (subAccountId: string, ops: Op[]) => Promise<Res[]>;

  constructor(max: number, apply: (subAccountId: string, ops: Op[]) => Promise<Res[]>) {
    this.max = max;
    this.apply = apply;
  }

  run(subAccountId: string, op: Op): Promise<Res> {
    let lane = this.lanes.get(subAccountId);
    if (!lane) {
      lane = { items: [], running: false };
      this.lanes.set(subAccountId, lane);
    }
    const l = lane;
    const p = new Promise<Res>((resolve, reject) => l.items.push({ op, resolve, reject }));
    this.pump(subAccountId, l);
    return p;
  }

  private pump(subAccountId: string, lane: Lane<Op, Res>): void {
    if (lane.running || lane.items.length === 0) return;
    lane.running = true;
    const take = lane.items.splice(0, this.max);
    this.stats.batches++;
    this.stats.items += take.length;
    this.stats.largest = Math.max(this.stats.largest, take.length);
    this.apply(
      subAccountId,
      take.map((x) => x.op),
    )
      .then((res) => {
        take.forEach((x, i) => {
          const r = res[i];
          if (r === undefined) x.reject(new Error('the batch returned no result for an operation'));
          else x.resolve(r);
        });
      })
      .catch((e: unknown) => {
        for (const x of take) x.reject(e);
      })
      .finally(() => {
        lane.running = false;
        if (lane.items.length === 0) this.lanes.delete(subAccountId);
        else this.pump(subAccountId, lane);
      });
  }
}
