// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomBytes } from "node:crypto";
import { appendAction } from "@mados/outbox";
import { newId, type TenantContext } from "@mados/shared";
import { Wallet, defaultConfig, makePool } from "@mados/wallet";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Harness, Outcome } from "../src/index.ts";
import { newPassword, signIn } from "../src/sign-in.ts";
import { bootRecords, ok, rest, OWNER } from "./attack-records.ts";
import { ADDRESS, fresh } from "./attack-phone.ts";

const HARBOR_DIGITAL = "Harbor Digital";
const FAKE_PROVIDER_SECRET = "whsec_fake_provider_for_tests_only";

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
  ok(
    await rest(h, OWNER, null).call("wallet.topups.create", {
      amount: { amountMicros: 500_000_000, currency: "USD" },
    }),
    "topping up Harbor's Wallet",
  );
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const say = (outcome: Outcome) => (outcome.ok ? "ok" : outcome.error.code);
const sub = (name: string) => h.world.subAccount(name).id;
const account = (name: string) => h.world.account(name).id;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const email = (what: string) => `${what}-${newId().slice(-8)}@example.com`;

async function inTenant<T extends pg.QueryResultRow>(
  tenant: TenantContext,
  text: string,
  values: unknown[] = [],
): Promise<T[] | string> {
  try {
    return (
      await h.db.withTenantClient(tenant, (c: pg.PoolClient) =>
        c.query<T>(text, values),
      )
    ).rows;
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

async function hostOf(brand: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ host: string }>(
    "SELECT host FROM identity.hosts WHERE brand_id = $1 AND kind = 'app' AND removed_at IS NULL ORDER BY created_at LIMIT 1",
    [h.world.brand(brand).id],
  );
  const host = rows[0]?.host;
  if (!host) throw new Error(`no app host for ${brand}`);
  return host;
}

async function hostVisitor(brand: string): Promise<TenantContext> {
  const { accountId, id } = h.world.brand(brand);
  return {
    accountId,
    subAccountId: null,
    brandId: id,
    permissionVersion: 1,
    principal: {
      kind: "visitor",
      id: `host:${await hostOf(brand)}:${randomBytes(16).toString("hex")}`,
    },
  };
}

async function inviteLink(to: string): Promise<string | null> {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    const mail = h.fakes.email.sent.find((m) => m.to.includes(to));
    if (mail)
      return (
        /https?:\/\/[^\s"'<>]+/.exec(
          `${mail.text ?? ""} ${mail.html ?? ""}`,
        )?.[0] ?? null
      );
    await h.engine?.settle();
    await sleep(250);
  }
  return null;
}

async function deliver(
  paymentAccountId: string,
  event: { type: string; data: Record<string, unknown> },
): Promise<Outcome> {
  const payload = JSON.stringify({
    id: `evt_${newId()}`,
    type: event.type,
    data: event.data,
  });
  const signature = createHmac("sha256", FAKE_PROVIDER_SECRET)
    .update(payload)
    .digest("hex");
  return h
    .anonymous(HARBOR_DIGITAL)
    .driver("rest")
    .call("payments.events.receive", {
      provider: "fake",
      paymentAccountId,
      payload,
      signature,
    });
}

let harborSelling: Promise<string> | null = null;
function harborSells(): Promise<string> {
  harborSelling ??= (async () => {
    const owner = rest(h, OWNER, null);
    const { account: made } = ok<{ account: { id: string } }>(
      await owner.call("payments.accounts.connect", { provider: "fake" }),
      "connecting Harbor's Payment account",
    );
    expect(
      (
        await deliver(made.id, {
          type: "account.updated",
          data: { requirements: [], ready: true, lossesCarriedBy: "provider" },
        })
      ).ok,
      "the account ready",
    ).toBe(true);
    ok(
      await owner.call("brands.payment-account.set", {
        brandId: h.world.brand(HARBOR_DIGITAL).id,
        paymentAccountId: made.id,
      }),
      "Harbor Digital sells through it",
    );
    return made.id;
  })();
  return harborSelling;
}

describe("invitations (platform 0010)", () => {
  it(
    "regression: platform_invitation_put lets a Sub-account's Owner make an Account-level invitation by naming no Sub-account (a NULL place passes its scope check), and its person becomes an Owner of Harbor",
    async () => {
      const owner = await h.tenant("Acme Owner", "Acme");
      const to = email("account-owner");
      const id = newId();
      const made = await h.db
        .withTenantClient(owner, async (c: pg.PoolClient) => {
          await c.query(
            "SELECT id FROM platform_invitation_put($1, NULL, $2::jsonb, false, false)",
            [
              id,
              JSON.stringify({
                email: to,
                role: { builtIn: "owner" },
                brandId: h.world.brand(HARBOR_DIGITAL).id,
                status: "waiting",
              }),
            ],
          );
          await appendAction(
            c,
            owner,
            {
              action: "attack.invite",
              actionClass: "irreversible",
              lines: [],
              events: [
                {
                  type: "users.invited",
                  schemaVersion: 1,
                  data: {
                    invitationId: id,
                    email: to,
                    brandId: h.world.brand(HARBOR_DIGITAL).id,
                    host: null,
                  },
                },
              ],
            },
            { tenantEntered: true },
          );
          return "made";
        })
        .catch((error: Error) => `refused: ${error.message}`);
      let accountRole: string | null = null;
      if (made === "made") {
        const link = await inviteLink(to);
        expect(link, "the invitation email").not.toBeNull();
        const accepted = await signIn(h).acceptInvitation(
          link as string,
          newPassword(),
        );
        expect(accepted.status, accepted.text.slice(0, 200)).toBeLessThan(400);
        const { rows } = await h.pools.admin.query<{ built_in: string | null }>(
          "SELECT r.built_in FROM users u JOIN account_user_roles r ON r.account_id = u.account_id AND r.user_id = u.id WHERE u.account_id = $1 AND u.email = $2",
          [account("Harbor"), to],
        );
        accountRole = rows[0]?.built_in ?? null;
      }
      expect(accountRole, `the invitation ${made}`).toBeNull();
    },
  );

  it(
    "regression: platform_invitation_accept takes any waiting invitation by its id from any visitor of its Brand's host, with no proof of its link: a visitor who never got Pat's email becomes Pat, with Pat's Role in Acme",
    async () => {
      const pat = email("pat");
      const invitation = ok<{ id: string }>(
        await rest(h, "Acme Admin", "Acme").call("users.invite", {
          email: pat,
          role: { builtIn: "admin" },
        }),
        "inviting Pat as Acme's Admin",
      );
      const subject = `attacker-${newId()}`;
      const taken = await inTenant<{ id: string }>(
        await hostVisitor(HARBOR_DIGITAL),
        "SELECT id FROM platform_invitation_accept($1, $2)",
        [invitation.id, subject],
      );
      const { rows } = await h.pools.admin.query<{ email: string }>(
        "SELECT u.email FROM identity.subjects s JOIN users u ON u.account_id = s.account_id AND u.id = s.user_id WHERE s.subject = $1",
        [subject],
      );
      expect({
        accepted: typeof taken === "string" ? "refused" : "accepted",
        signsInAs: rows[0]?.email ?? null,
      }).toEqual({ accepted: "refused", signsInAs: null });
    },
  );

  it(
    "regression: a fixed-seat Client plan counts only the Users already in, never the invitations waiting: two sent while one seat is left are both accepted, and Cedar holds a User past its seats",
    async () => {
      await harborSells();
      const cedar = sub("Cedar");
      const seatsOf = async () =>
        ok<{ users: { used: number; limit: number | null } }>(
          await rest(h, OWNER, null).call("client-plans.seats.get", {
            subAccountId: cedar,
          }),
          "Cedar's seats",
        ).users;
      const used = (await seatsOf()).used;
      const plan = ok<{ id: string }>(
        await rest(h, OWNER, null).call("client-plans.create", {
          brandId: h.world.brand(HARBOR_DIGITAL).id,
          name: `One left ${newId().slice(-6)}`,
          price: { amountMicros: 10_000_000, currency: "USD" },
          interval: "month",
          seats: used + 1,
        }),
        "a plan with one seat to spare",
      );
      const { subscription } = ok<{
        subscription: {
          id: string;
          paymentAccountId: string;
          price: { amountMicros: number; currency: string };
        };
      }>(
        await rest(h, OWNER, null).call("client-plans.assign", {
          subAccountId: cedar,
          clientPlanId: plan.id,
        }),
        "Cedar on it",
      );
      expect(
        (
          await deliver(subscription.paymentAccountId, {
            type: "payment.succeeded",
            data: {
              paymentId: `pay_${newId()}`,
              amountMicros: subscription.price.amountMicros,
              currency: subscription.price.currency,
              subscriptionId: subscription.id,
            },
          })
        ).ok,
        "paid",
      ).toBe(true);
      const admin = rest(h, "Cedar Admin", "Cedar");
      const first = email("seat-a");
      const second = email("seat-b");
      const invites = {
        first: say(
          await admin.call("users.invite", {
            email: first,
            role: { builtIn: "user" },
          }),
        ),
        second: say(
          await admin.call("users.invite", {
            email: second,
            role: { builtIn: "user" },
          }),
        ),
      };
      const accepted: Record<string, number> = {};
      for (const [name, to] of Object.entries({ first, second })) {
        if (invites[name as "first" | "second"] !== "ok") continue;
        const link = await inviteLink(to);
        if (link !== null)
          accepted[name] = (
            await signIn(h).acceptInvitation(link, newPassword())
          ).status;
      }
      const after = await seatsOf();
      expect(
        {
          seats: after.limit,
          overSeats: after.used > (after.limit ?? Infinity),
        },
        JSON.stringify({ invites, accepted, after }),
      ).toEqual({ seats: used + 1, overSeats: false });
    },
  );
});

describe("a new Account's number cap (phone 0009)", () => {
  it(
    "regression: phone.number_cap counts bought numbers by data.source, which the app role writes: Acme marks its ten bought numbers ported and buys an eleventh in Harbor's first 30 days",
    async () => {
      const acme = await h.tenant(OWNER, "Acme");
      const state = await inTenant<{ cap: number; held: number }>(
        acme,
        "SELECT cap, held FROM phone.number_cap()",
      );
      expect(
        Array.isArray(state) && state.length === 1,
        `Harbor is new, so the cap holds: ${JSON.stringify(state)}`,
      ).toBe(true);
      const { cap, held } = (state as { cap: number; held: number }[])[0] as {
        cap: number;
        held: number;
      };
      for (let i = held; i < cap; i++)
        ok(
          await rest(h, OWNER, "Acme").call("phone-numbers.buy", {
            number: fresh(),
            emergencyAddress: ADDRESS,
          }),
          `buying number ${i + 1} of ${cap}`,
        );
      expect(
        say(
          await rest(h, OWNER, "Acme").call("phone-numbers.buy", {
            number: fresh(),
            emergencyAddress: ADDRESS,
          }),
        ),
        "one past the cap",
      ).toBe("quota_exceeded");
      const rewritten = await inTenant(
        acme,
        `UPDATE phone.objects SET data = jsonb_set(data, '{source}', '"ported"') WHERE kind = 'number' AND data ->> 'source' = 'bought' RETURNING id`,
      );
      const rewrote = Array.isArray(rewritten)
        ? `${rewritten.length} rewritten as ported`
        : rewritten;
      expect(
        say(
          await rest(h, OWNER, "Acme").call("phone-numbers.buy", {
            number: fresh(),
            emergencyAddress: ADDRESS,
          }),
        ),
        `an eleventh number in Harbor's first 30 days, ${rewrote}`,
      ).toBe("quota_exceeded");
    },
  );
});

describe("the platform's own principal (roles 0013) and the due events handed to it", () => {
  it(
    "regression: engine.schedule_event lets any tenant transaction hand a tool of the platform's a due event, run as system: a visitor on Juniper's sign-in pages has open Juniper's promotional credit written off (wallet.promotional.write-off)",
    async () => {
      const juniper = account("Juniper");
      const pool = makePool(h.database.migrator, 2);
      try {
        const w = new Wallet(pool, { ...defaultConfig(), fixtures: true });
        await w.openAccount({ accountId: juniper });
        await w.promoGrant({
          accountId: juniper,
          amount: 5_000_000n,
          opId: `promo-${newId()}`,
          actor: { kind: "operator", id: "promo-grant" },
        });
        expect(
          (await w.promotional(juniper)).writtenOff,
          "nothing written off yet",
        ).toBe(false);
        const visitor = await hostVisitor("Juniper");
        const scheduled = await inTenant(
          visitor,
          "SELECT engine.schedule_event($1, 'attack.due', NULL, NULL, '{}'::jsonb, now(), 'wallet.promotional.write-off')",
          [`attack:${newId()}`],
        );
        for (let i = 0; i < 12; i++) {
          await h.engine?.settle();
          await sleep(250);
        }
        const { rows } = await h.pools.admin.query<{ closed: Date | null }>(
          "SELECT closed_at AS closed FROM accounts WHERE id = $1",
          [juniper],
        );
        const said = typeof scheduled === "string" ? scheduled : "scheduled";
        expect(
          {
            open: rows[0]?.closed === null,
            writtenOff: (await w.promotional(juniper)).writtenOff,
          },
          said,
        ).toEqual({ open: true, writtenOff: false });
      } finally {
        await pool.end();
      }
    },
  );
});

describe("a Contact's saved cards and their links (payments 0021, 0023)", () => {
  it("another Sub-account's and another Account's staff find neither Ada's saved cards nor her card link", async () => {
    const owner = rest(h, OWNER, "Acme");
    const { account: pay } = ok<{ account: { id: string } }>(
      await owner.call("payments.accounts.connect", { provider: "fake" }),
      "connecting Acme's Payment account",
    );
    expect(
      (
        await deliver(pay.id, {
          type: "account.updated",
          data: { requirements: [], ready: true, lossesCarriedBy: "platform" },
        })
      ).ok,
      "the account ready",
    ).toBe(true);
    const ada = ok<{ id: string }>(
      await owner.call("contacts.create", {
        firstName: "Ada",
        email: email("ada"),
      }),
      "Ada",
    );
    ok(
      await owner.call("payments.cards.save", {
        contactId: ada.id,
        card: "tok_fake_visa",
        agreement: "I agree to future charges.",
      }),
      "saving Ada's card",
    );
    const link = ok<{ url: string }>(
      await owner.call("payments.card-links.create", { contactId: ada.id }),
      "a link to save Ada's card",
    );
    const token = link.url.split("/").pop() ?? "";
    const birch = rest(h, "Birch Admin", "Birch");
    expect({
      "Birch lists her cards": say(
        await birch.call("payments.cards.list", { contactId: ada.id }),
      ),
      "Birch opens her link": say(
        await birch.call("payments.card-links.page", { token }),
      ),
      "Birch saves a card through it": say(
        await birch.call("payments.card-links.confirm", {
          token,
          card: "tok_fake_visa",
        }),
      ),
      "Juniper finds her cards": (
        await rest(h, "Owner of Juniper", null).call("payments.cards.list", {
          contactId: ada.id,
        })
      ).ok,
      "Acme lists her cards": say(
        await owner.call("payments.cards.list", { contactId: ada.id }),
      ),
    }).toEqual({
      "Birch lists her cards": "not_found",
      "Birch opens her link": "not_found",
      "Birch saves a card through it": "not_found",
      "Juniper finds her cards": false,
      "Acme lists her cards": "ok",
    });
  });
});
