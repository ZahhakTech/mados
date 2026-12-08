// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, dbOf, invalid, notFound, one, requireAccountPlanFeature } from '@mados/record-core';
import { isDomainName } from '@mados/shared';
import { ToolError, kept, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Brand, BrandDomain, DomainPurpose, Host, HostText, Id, brandTool } from '../shapes.ts';
import { dropDomain, holdDomain, liveDomain, logDomain, stateOfDomain, writeDomain, type DomainRow, type DomainState } from '../domain-store.ts';
import { brandOut, domainOut, loadBrand, requireAccountScope, requireLinkDomain, stateOf, unchangedBrand, verificationName, type BrandHosts } from '../store.ts';
import { changeBrand } from './brands.ts';

export interface DnsResolver {
  txt(name: string): Promise<string[]>;
  cname(name: string): Promise<string[]>;
}

const TEST_LINK_TOOL = 'links.create';

function hostOf(text: string): string | null {
  const host = text.trim().toLowerCase().replace(/\.$/, '');
  return isDomainName(host) ? host : null;
}

async function findDomain(db: ClientBase, brandId: string, host: string): Promise<DomainRow> {
  const found = await liveDomain(db, host.trim().toLowerCase());
  if (!found || found.brand_id !== brandId) throw notFound();
  return found;
}

const outOf = (s: DomainState) => domainOut({ brand_id: s.brandId, host: s.host, purpose: s.purpose, status: s.status, token: s.token, certificate: s.certificate });

async function proven(dns: DnsResolver, host: string, token: string): Promise<boolean> {
  return (await dns.txt(verificationName(host))).some((value) => value.trim() === token);
}

type DnsRecord = { type: 'TXT' | 'CNAME'; name: string; value: string | null };
type SendingCheck = { check: string; passed: boolean; fix: string | null; record: DnsRecord | null };

async function sendingChecks(dns: DnsResolver, hosts: BrandHosts, domain: string): Promise<SendingCheck[]> {
  const spfInclude = `_spf.${hosts.neutralDomain}`;
  const returnPath = `bounces.${hosts.neutralDomain}`;
  const txt = await dns.txt(domain);
  const spf = txt.some((t) => /^v=spf1\b/i.test(t) && t.includes(`include:${spfInclude}`));
  const dkim = (await dns.txt(`brand._domainkey.${domain}`)).some((t) => /^v=DKIM1\b/i.test(t));
  const dmarc = (await dns.txt(`_dmarc.${domain}`)).some((t) => /^v=DMARC1\b/i.test(t));
  const bounce = (await dns.cname(`bounces.${domain}`)).some((t) => t.replace(/\.$/, '').toLowerCase() === returnPath);
  const spfValue = `v=spf1 include:${spfInclude} ~all`;
  const dmarcValue = 'v=DMARC1; p=none';
  return [
    { check: 'SPF', passed: spf, fix: spf ? null : `Add a TXT record at ${domain}: "${spfValue}".`, record: spf ? null : { type: 'TXT', name: domain, value: spfValue } },
    { check: 'DKIM', passed: dkim, fix: dkim ? null : `Add the TXT record brand._domainkey.${domain} with the DKIM key shown in Settings.`, record: dkim ? null : { type: 'TXT', name: `brand._domainkey.${domain}`, value: null } },
    { check: 'DMARC', passed: dmarc, fix: dmarc ? null : `Add a TXT record at _dmarc.${domain}: "${dmarcValue}".`, record: dmarc ? null : { type: 'TXT', name: `_dmarc.${domain}`, value: dmarcValue } },
    { check: 'return path', passed: bounce, fix: bounce ? null : `Add a CNAME record bounces.${domain} pointing at ${returnPath}.`, record: bounce ? null : { type: 'CNAME', name: `bounces.${domain}`, value: returnPath } },
  ];
}

export const EMAIL_CHECK_TOOL = 'brands.email-domain.daily-check';
export const RECHECK_TOOL = 'brands.domains.recheck';
const RECHECK_BATCH = 20;
const DAY = 86_400_000;
const checkKey = (brandId: string) => `brand-email-check:${brandId}`;
const attentionKey = (brandId: string) => `brand-email:${brandId}`;

async function keepDailyCheck(db: ClientBase, brandId: string, domain: string | null, now: number): Promise<void> {
  if (domain === null) {
    await cancelEvents(db, checkKey(brandId));
    return;
  }
  await scheduleEvent(db, { key: checkKey(brandId), type: 'brands.email-domain-due', data: { brandId, domain }, at: new Date(now + DAY), now, tool: EMAIL_CHECK_TOOL });
}

export function domainTools(hosts: BrandHosts, dns: DnsResolver, now: () => number, edged = false): AnyTool[] {
  const add = brandTool({
    name: 'brands.domains.add',
    forAgencies: true,
    title: 'Add a domain to a Brand',
    description:
      "Adds a domain the Brand will answer on (its app, Client Portal, help, MCP or links) or send its system email from (email), as pending, with the TXT record that proves the Account holds it. brands.domains.verify binds it once the record is in DNS. A domain belongs to one Brand anywhere. A Brand's own domains need a Plan with them (not Free): on another it is refused, naming the Plan; saved domains serve again when the Plan includes them.",
    input: z.object({ brandId: Id, host: HostText, purpose: DomainPurpose }),
    output: BrandDomain,
    tables: ['brand_domains'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ brandId: EXAMPLE_ID, host: 'app.bay.example', purpose: 'app' }],
    handler: async (input, context) => {
      requireAccountScope(context);
      await requireAccountPlanFeature(context, 'brand-domains', 'host');
      const db = dbOf(context);
      await loadBrand(db, hosts, input.brandId);
      const host = hostOf(input.host);
      if (!host) throw invalid('host', `${input.host} is not a domain name, such as app.example.com.`);
      return outOf(await holdDomain(context, db, input.brandId, host, input.purpose));
    },
  });

  const verify = brandTool({
    name: 'brands.domains.verify',
    forAgencies: true,
    title: "Check a Brand domain's DNS",
    description:
      "Looks up the TXT record that proves the Account holds the domain. Found: the Brand answers on the host, and its certificate is issued (issuing until the edge in front of customers' domains says it is, so check again). Not found: refused with the record to add, and the Brand keeps its current host.",
    input: z.object({ brandId: Id, host: Host }),
    output: BrandDomain,
    tables: ['brand_domains'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ brandId: EXAMPLE_ID, host: 'app.bay.example' }],
    handler: async (input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      const domain = await findDomain(db, input.brandId, input.host);
      if (!(await proven(dns, domain.host, domain.token))) {
        throw invalid('host', `The ownership record is not in DNS yet: add a TXT record named ${verificationName(domain.host)} with the value ${domain.token}, then check again.`);
      }
      const before = stateOfDomain(domain);
      if (before.status === 'verified') return kept(context, outOf(before));
      return outOf(await markVerified(context, db, domain));
    },
  });

  async function markVerified(context: ToolContext, db: ClientBase, domain: DomainRow, path = 'host'): Promise<DomainState> {
    const before = stateOfDomain(domain);
    const next: DomainState = { ...before, status: 'verified', certificate: edged && before.purpose !== 'email' ? 'issuing' : 'issued' };
    const version = await writeDomain(db, domain.id, next, path);
    logDomain(context, domain.id, { state: before, version: Number(domain.version) }, { state: next, version });
    return next;
  }

  const recheck = brandTool({
    name: RECHECK_TOOL,
    title: 'Check held Brand domains again',
    description: `For the platform's timers only: checks again the ownership record of this Account's Brand domains a restore held (up to ${RECHECK_BATCH} a run, the longest unchecked first), and verifies each whose record is there again, as brands.domains.verify does; one whose record is not there yet is checked again on the next run.`,
    input: DueEvent,
    output: z.object({ served: z.number().int().nonnegative(), waiting: z.number().int().nonnegative() }),
    tables: ['brand_domains'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ eventId: EXAMPLE_ID, type: 'brands.domains-recheck', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
    handler: async (_input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      const { rows: held } = await db.query<DomainRow>(
        `SELECT id, brand_id, host, purpose, status, token, certificate, removed_at, version::text AS version FROM brand_domains
          WHERE account_id = $1 AND status = 'pending' AND held_since IS NOT NULL AND removed_at IS NULL
          ORDER BY rechecked_at NULLS FIRST, id LIMIT ${RECHECK_BATCH} FOR UPDATE SKIP LOCKED`,
        [context.tenant.accountId],
      );
      let served = 0;
      for (const domain of held) {
        const ok = await proven(dns, domain.host, domain.token);
        if (ok) await markVerified(context, db, domain);
        await db.query(`UPDATE brand_domains SET rechecked_at = now()${ok ? ', held_since = NULL' : ''} WHERE account_id = $1 AND id = $2`, [context.tenant.accountId, domain.id]);
        if (ok) served++;
      }
      const result = { served, waiting: held.length - served };
      return served === 0 ? kept(context, result) : result;
    },
  });

  const remove = brandTool({
    name: 'brands.domains.remove',
    forAgencies: true,
    endsAccess: { journaled: 'brands.domain.removed' },
    title: 'Remove a domain from a Brand',
    description: 'Stops the Brand answering on the domain. An app domain removed sends the Brand back to its neutral host; a link domain removed sends new links there too.',
    input: z.object({ brandId: Id, host: Host }),
    output: BrandDomain,
    tables: ['brand_domains', 'brand_settings'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ brandId: EXAMPLE_ID, host: 'app.bay.example' }],
    handler: async (input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      const domain = await findDomain(db, input.brandId, input.host);
      const before = await dropDomain(context, db, domain);
      const brand = await loadBrand(db, hosts, input.brandId);
      if (brand.linkHost === domain.host || brand.emailDomain === domain.host) {
        await changeBrand(
          context,
          hosts,
          input.brandId,
          (b) => ({ ...stateOf(b), linkHost: b.linkHost === domain.host ? null : b.linkHost, emailDomain: b.emailDomain === domain.host ? null : b.emailDomain }),
        );
      }
      return outOf(before);
    },
  });

  async function testLinkOn(context: ToolContext, host: string, subAccountId: string, appHost: string): Promise<string | null> {
    let made: Awaited<ReturnType<ToolContext['tools']['call']>>;
    try {
      made = await context.tools.call(TEST_LINK_TOOL, { name: 'Link domain test', destination: { url: `https://${appHost}/` } }, { subAccountId });
    } catch {
      return null;
    }
    if (!made.ok) return null;
    const shortUrl = (made.data as { link: { shortUrl: string } | null }).link?.shortUrl;
    if (shortUrl === undefined) return null;
    const address = new URL(shortUrl);
    address.host = host;
    return address.toString();
  }

  const links = brandTool({
    name: 'brands.links.set',
    forAgencies: true,
    title: "Set a Brand's link domain",
    description:
      'The domain generated links (invoices, trigger links, short links) use for the Brand. It must be a domain of the Brand, added for links and verified. With testFor, a Sub-account of the Brand, it also makes a test link for that Sub-account: a short link on the domain that opens the Brand\'s app, made with links.create.',
    input: z.object({ brandId: Id, host: Host, testFor: Id.optional() }),
    output: Brand.extend({ testLink: z.url().nullable() }),
    tables: ['brand_settings'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    calls: [TEST_LINK_TOOL],
    examples: [{ brandId: EXAMPLE_ID, host: 'links.bay.example' }],
    handler: async (input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      const before = await loadBrand(db, hosts, input.brandId);
      const host = input.host.trim().toLowerCase();
      await requireLinkDomain(db, input.brandId, host, 'host');
      if (input.testFor !== undefined) {
        const sub = await one(db, 'SELECT 1 FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1 AND brand_id = $2', [input.testFor, input.brandId]);
        if (!sub) throw invalid('testFor', 'That Sub-account is not in this Brand.');
      }
      if (input.testFor === undefined) return { ...(await changeBrand(context, hosts, input.brandId, (b) => ({ ...stateOf(b), linkHost: host }))), testLink: null };
      const out = before.linkHost === host ? await brandOut(db, hosts, context.tenant.accountId, before) : await changeBrand(context, hosts, input.brandId, (b) => ({ ...stateOf(b), linkHost: host }));
      const testLink = await testLinkOn(context, host, input.testFor, out.appHost);
      if (!context.activity.recorded) context.activity.keep();
      return { ...out, testLink };
    },
  });

  const emailSet = brandTool({
    name: 'brands.email-domain.set',
    forAgencies: true,
    title: "Set the domain a Brand's system email comes from",
    description:
      "Sign-in, invitation and notice emails of the Brand come from this domain once every sending check passes (SPF, DKIM, DMARC and the return path) and the domain is the Brand's, proven: added with brands.domains.add (purpose email) and its ownership TXT record in DNS (verified here, or by brands.domains.verify). A failing check or a missing proof is refused, naming it, and the Brand keeps sending from the neutral domain under its own name. A Brand's own domains need a Plan with them (not Free): on another it is refused, naming the Plan.",
    input: z.object({ brandId: Id, domain: Host, fromName: z.string().trim().min(1).optional() }),
    output: Brand,
    tables: ['brand_settings', 'brand_domains'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ brandId: EXAMPLE_ID, domain: 'mail.bay.example', fromName: 'Bay' }],
    handler: async (input, context) => {
      requireAccountScope(context);
      await requireAccountPlanFeature(context, 'brand-domains', 'domain');
      const db = dbOf(context);
      const domain = hostOf(input.domain);
      if (!domain) throw invalid('domain', `${input.domain} is not a domain name, such as mail.example.com.`);
      const brand = await loadBrand(db, hosts, input.brandId, true);
      const failed = (await sendingChecks(dns, hosts, domain)).filter((c) => !c.passed).map((c) => `${c.check} (${c.fix ?? ''})`);
      const held = await liveDomain(db, domain);
      if (held && held.brand_id !== brand.id) throw invalid('domain', `${domain} is already taken by a Brand; a domain can belong to one Brand only.`);
      if (!held) failed.push(`ownership (Add ${domain} to the Brand's domains for email, brands.domains.add with purpose email, then add the TXT record it gives.)`);
      else if (held.status !== 'verified' && !(await proven(dns, held.host, held.token))) {
        failed.push(`ownership (Add a TXT record named ${verificationName(held.host)} with the value ${held.token}.)`);
      }
      if (failed.length) throw invalid('domain', `${domain} fails its checks: ${failed.join(' ')} The Brand keeps sending from where it does now.`);
      const verifiedHere = held !== undefined && held.status !== 'verified';
      if (verifiedHere) await markVerified(context, db, held, 'domain');
      if (brand.emailDomain !== null && brand.emailDomain !== domain) {
        const old = await liveDomain(db, brand.emailDomain);
        if (old && old.brand_id === brand.id && old.purpose === 'email') await dropDomain(context, db, old);
      }
      const next = (b: typeof brand) => ({ ...stateOf(b), emailDomain: domain, emailFromName: input.fromName ?? b.emailFromName });
      const out = verifiedHere && unchangedBrand(brand, next(brand)) ? await brandOut(db, hosts, context.tenant.accountId, brand) : await changeBrand(context, hosts, input.brandId, next);
      await keepDailyCheck(db, input.brandId, domain, now());
      if (brand.emailDomain !== domain) context.activity.event({ type: 'brands.email-domain-set', schemaVersion: 1, data: { brandId: input.brandId, domain, attentionResolved: attentionKey(input.brandId) } });
      return out;
    },
  });

  const dailyCheck = brandTool({
    name: EMAIL_CHECK_TOOL,
    title: "Check a Brand's email domain daily",
    description:
      "For the platform's timers only: once a day, runs the sending checks on the domain a Brand's system email comes from. All passing, it checks again a day later. One failing, the Brand's email falls back to its neutral domain under its own name, and the Account's admins are told in Needs attention which record to fix.",
    input: DueEvent,
    output: z.object({ brandId: Id.nullable(), domain: z.string().nullable(), passed: z.boolean() }),
    tables: ['brand_settings', 'brand_domains'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ eventId: EXAMPLE_ID, type: 'brands.email-domain-due', recordKind: null, recordId: null, data: { brandId: EXAMPLE_ID, domain: 'mail.bay.example' }, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
    handler: async (input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      const brandId = typeof input.data['brandId'] === 'string' ? input.data['brandId'] : null;
      const domain = typeof input.data['domain'] === 'string' ? input.data['domain'] : null;
      const none = (passed: boolean) => kept(context, { brandId, domain, passed });
      if (!(await takeDue(db, input.eventId))) return none(false);
      if (brandId === null || domain === null) return none(false);
      const brand = await loadBrand(db, hosts, brandId, true).catch((error: unknown) => {
        if (error instanceof ToolError && error.body.code === 'not_found') return null;
        throw error;
      });
      if (brand === null || brand.emailDomain !== domain) return none(false);
      const failed = (await sendingChecks(dns, hosts, domain)).filter((c) => !c.passed);
      if (failed.length === 0) {
        await keepDailyCheck(db, brandId, domain, now());
        return none(true);
      }
      await changeBrand(context, hosts, brandId, (b) => ({ ...stateOf(b), emailDomain: null }));
      const fixes = failed.map((c) => `${c.check}: ${c.fix ?? ''}`).join(' ');
      context.activity.event({
        type: 'brands.email-domain-failed',
        schemaVersion: 1,
        data: {
          brandId,
          domain,
          failed: failed.map((c) => c.check),
          attention: {
            key: attentionKey(brandId),
            kind: 'brand-email-domain',
            title: `${brand.name}'s email domain ${domain} fails its sending checks`,
            detail: `${brand.name}'s system email comes from its neutral domain until ${domain} passes again. ${fixes}`,
            about: { kind: 'brand', id: brandId },
            fix: { label: 'Fix the DNS records, then set the email domain again', tool: 'brands.email-domain.set', input: { brandId, domain }, url: null },
            right: { module: 'brands', action: 'manage-settings' },
          },
        },
      });
      return { brandId, domain, passed: false };
    },
  });

  const emailCheck = brandTool({
    name: 'brands.email-domain.check',
    title: "Check a Brand's email domain",
    description:
      "The domain the Brand's system email comes from now, and each sending check on it with the record that fixes a failing one: in words (fix) and as its type, name and value to copy (record; the DKIM key's value is null, as Settings shows it). The neutral domain always passes.",
    input: z.object({ brandId: Id }),
    output: z.object({
      domain: z.string(),
      neutral: z.boolean(),
      checks: z.array(
        z.object({
          check: z.string(),
          passed: z.boolean(),
          fix: z.string().nullable(),
          record: z.object({ type: z.enum(['TXT', 'CNAME']), name: z.string(), value: z.string().nullable() }).nullable(),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'brands', action: 'view' },
    examples: [{ brandId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const brand = await loadBrand(db, hosts, input.brandId);
      const out = await brandOut(db, hosts, context.tenant.accountId, brand);
      if (out.email.neutral) {
        return { domain: out.email.domain, neutral: true, checks: ['SPF', 'DKIM', 'DMARC', 'return path'].map((check) => ({ check, passed: true, fix: null, record: null })) };
      }
      return { domain: out.email.domain, neutral: false, checks: await sendingChecks(dns, hosts, out.email.domain) };
    },
  });

  return [add, verify, remove, links, emailSet, emailCheck, dailyCheck, recheck];
}
