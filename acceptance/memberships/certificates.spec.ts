// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { fieldOn } from '../_support/crm.ts';
import {
  BIRCH_ADMIN, DAY, M, MISSING, USER, approvalOf, approve, asKim, asMissing, assistant, call, course, done, forbidden, lackingIn, lessonsOf, loggedBy, mailsTo, member, mentions, named, offer, openPortal,
  refused, rest, settle, undo, visitor,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.certificates.templates.update', 'memberships.certificates.issue', 'memberships.certificates.list', 'memberships.certificates.verify',
];

export const uses: BindingFile['uses'] = {
  'memberships.certificate.issue.ac1': [...BASE, 'memberships.courses.create', 'memberships.courses.update', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.progress.update', 'memberships.certificates.pdf'],
  'memberships.certificate.issue.ac2': [...BASE],
  'memberships.certificate.issue.ac3': [...BASE],
  'memberships.certificate.issue.ac4': [...BASE, 'custom-fields.create', 'custom-fields.list'],
  'memberships.certificate.issue.ac5': [...BASE],
  'memberships.certificate.issue.ac6': [...BASE, 'grants.create', 'memberships.certificates.export', 'approvals.decide'],
  'memberships.certificate.issue.ac7': [...BASE, 'memberships.certificates.revoke', 'activity-log.undo'],
  'memberships.certificate.issue.ac8': [...BASE, 'memberships.certificates.pdf'],
};

async function graduate(h: Harness, expect: Expect, extra: Partial<{ body: string; fallbacks: Record<string, string>; expiresDays: number; reminderDays: number }> = {}) {
  return done(expect, rest(h, USER), M.CertificateTemplatesUpdate, { name: named('Yoga graduate'), title: 'Yoga graduate', body: 'This certifies that {{ contact.first_name }} completed Yoga basics.', ...extra }, "the 'Yoga graduate' template");
}

const issue = (h: Harness, expect: Expect, templateId: string, contactId: string, what = 'issuing it') => done(expect, rest(h, USER), M.CertificatesIssue, { templateId, contactIds: [contactId] }, what);
const verify = (h: Harness, token: string) => call(visitor(h), M.CertificatesVerify, { token });

export default {
  'memberships.certificate.issue.ac5': async ({ h, expect }) => {
    const template = await graduate(h, expect, { expiresDays: 31, reminderDays: 30 });
    const ada = await member(h, expect, 'Ada Lovelace');
    const mark = h.fakes.email.sent.length;
    const issued = (await issue(h, expect, template.id, ada.contact.id)).certificates[0];
    if (!issued) throw new Error('nothing was issued');
    await h.clock.advance(DAY + 60 * 60_000);
    await settle(h);
    const reminders = () => mailsTo(h, ada.contact.email ?? '', mark).filter((m) => /expir/i.test(`${m.subject ?? ''} ${m.text ?? ''}`));
    expect.equal(reminders().length, 1, 'she gets one reminder email 30 days before it expires');
    await h.clock.advance(31 * DAY);
    await settle(h);
    expect.equal(reminders().length, 1, 'and no second one');
    const checked = await verify(h, issued.verification ?? '');
    expect.equal(checked.ok ? (checked.data as { status?: string }).status : null, 'expired', 'once past its expiry the verification page shows it expired');
  },
  'memberships.certificate.issue.ac1': async ({ h, expect }) => {
    const template = await graduate(h, expect);
    const yoga = await course(h, expect, named('Yoga basics'), ['Welcome', 'Breathing']);
    await done(expect, rest(h, USER), M.CoursesUpdate, { id: yoga.id, certificateTemplateId: template.id }, "'Yoga basics' issuing 'Yoga graduate' on completion");
    await done(expect, rest(h, USER), M.CoursesPublish, { id: yoga.id }, "publishing 'Yoga basics' again");
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [gold.id] });
    for (const lesson of lessonsOf(yoga)) await done(expect, ada.d, M.ProgressUpdate, { lessonId: lesson.id, completed: true }, `Ada completing '${lesson.name}'`);
    await settle(h);
    const mine = (await done(expect, ada.d, M.CertificatesList, {}, 'Ada opening her certificates')).certificates.find((c) => c.templateId === template.id);
    if (!mine) throw new Error("no 'Yoga graduate' certificate appeared in Ada's portal");
    expect.ok(mine.holderName.includes('Ada') && mine.number !== '', `a certificate with her name and a number (${mine.holderName}, ${mine.number})`);
    const pdf = await done(expect, ada.d, M.CertificatesPdf, { id: mine.id }, 'Ada downloading it');
    expect.equal(Buffer.from(pdf.pdfBase64, 'base64').subarray(0, 5).toString('latin1'), '%PDF-', 'as a PDF');
    const checked = await verify(h, mine.verification ?? '');
    expect.ok(checked.ok && (checked.data as { status?: string; number?: string }).status === 'valid' && (checked.data as { number?: string }).number === mine.number, `its verification page confirms it: ${JSON.stringify(checked).slice(0, 200)}`);
  },
  'memberships.certificate.issue.ac2': async ({ h, expect }) => {
    const template = await graduate(h, expect);
    const bob = await member(h, expect, 'Bob');
    const out = await issue(h, expect, template.id, bob.contact.id, "issuing 'Yoga graduate' to Bob by hand");
    const issued = out.certificates[0];
    if (!issued) throw new Error('nothing was issued');
    expect.ok((await done(expect, bob.d, M.CertificatesList, {}, 'Bob opening his certificates')).certificates.some((c) => c.id === issued.id), 'Bob gets the certificate in his portal');
    await loggedBy(h, expect, issued.id, USER, 'the issue');
  },
  'memberships.certificate.issue.ac3': async ({ h, expect }) => {
    const template = await graduate(h, expect);
    const bob = await member(h, expect, 'Bob');
    await asKim(h, lackingIn('memberships', 'create'), async (kim) => forbidden(expect, await call(kim, M.CertificatesIssue, { templateId: template.id, contactIds: [bob.contact.id] }), "Kim issuing 'Yoga graduate' to Bob"));
    expect.equal((await done(expect, rest(h, USER), M.CertificatesList, { contactId: bob.contact.id }, "listing Bob's certificates")).certificates.length, 0, 'nothing is issued');
  },
  'memberships.certificate.issue.ac4': async ({ h, expect }) => {
    const field = await fieldOn(h, expect, 'contact', 'Preferred day', { options: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] });
    const printed = `contact.${field.key}`;
    const template = await graduate(h, expect, { body: `This certifies that {{ contact.first_name }} attends on {{ ${printed} }}.` });
    const bob = await member(h, expect, 'Bob');
    const message = refused(expect, await call(rest(h, USER), M.CertificatesIssue, { templateId: template.id, contactIds: [bob.contact.id] }), 'invalid_input', 'issuing it to Bob, whose Preferred day is empty', 'contactIds');
    mentions(expect, message, [field.key], 'naming the empty field');
    expect.equal((await done(expect, rest(h, USER), M.CertificatesList, { contactId: bob.contact.id }, "listing Bob's certificates")).certificates.length, 0, 'nothing is issued');
    await done(expect, rest(h, USER), M.CertificateTemplatesUpdate, { id: template.id, fallbacks: { [printed]: 'any weekday' } }, 'giving the field a fallback');
    expect.equal((await issue(h, expect, template.id, bob.contact.id, 'issuing it again')).certificates.length, 1, 'with a fallback set, it is issued');
  },
  'memberships.certificate.issue.ac6': async ({ h, expect }) => {
    await openPortal(h, expect);
    const template = await graduate(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const bob = await member(h, expect, 'Bob', { open: false });
    const issued = (await done(expect, rest(h, USER), M.CertificatesIssue, { templateId: template.id, contactIds: [ada.contact.id, bob.contact.id] }, 'issuing it to Ada and Bob')).certificates;
    const { driver } = await assistant(h, expect);
    const approvalId = approvalOf(expect, await call(driver, M.CertificatesExport, { templateId: template.id }), 'the assistant exporting the issued certificates');
    await approve(h, expect, approvalId);
    const out = await call(driver, M.CertificatesExport, { templateId: template.id }, { approvalId });
    const file = expect.done<{ csv: string; count: number }>(out, 'the approved export');
    expect.equal(file.count, issued.length, 'the approved file lists exactly the certificates named');
    for (const c of issued) expect.ok(file.csv.includes(c.number), `with ${c.number}`);
  },
  'memberships.certificate.issue.ac7': async ({ h, expect }) => {
    const template = await graduate(h, expect);
    const bob = await member(h, expect, 'Bob');
    const issued = (await issue(h, expect, template.id, bob.contact.id)).certificates[0];
    if (!issued) throw new Error('nothing was issued');
    await done(expect, rest(h, USER), M.CertificatesRevoke, { id: issued.id }, "revoking Bob's certificate");
    const revoked = await verify(h, issued.verification ?? '');
    expect.equal(revoked.ok ? (revoked.data as { status?: string }).status : null, 'revoked', 'its page says it is revoked');
    await undo(h, expect, issued.id);
    const checked = await verify(h, issued.verification ?? '');
    expect.equal(checked.ok ? (checked.data as { status?: string }).status : null, 'valid', 'the certificate is valid again, and its verification page says so');
  },
  'memberships.certificate.issue.ac8': async ({ h, expect }) => {
    const template = await graduate(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace');
    const issued = (await issue(h, expect, template.id, ada.contact.id)).certificates[0];
    if (!issued) throw new Error('nothing was issued');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    asMissing(expect, await call(birch, M.CertificatesPdf, { id: issued.id }), await call(birch, M.CertificatesPdf, { id: MISSING }), "Birch's Admin fetching Ada's certificate by its id");
    expect.ok(!(await call(birch, M.CertificatesList, {})).ok || !JSON.stringify(await call(birch, M.CertificatesList, {})).includes(issued.id), "nor does Birch's list hold it");
    const shown = await verify(h, issued.verification ?? '');
    const page = expect.done<Record<string, unknown>>(shown, 'opening its public verification page');
    expect.ok(Object.keys(page).every((k) => ['number', 'holderName', 'title', 'issuedAt', 'expiresAt', 'status'].includes(k)), `the page shows only the name, title and dates (${Object.keys(page).join(', ')})`);
    expect.ok(!JSON.stringify(shown).includes(ada.contact.id) && !JSON.stringify(shown).includes(ada.contact.email ?? '@'), 'and nothing else of Ada');
  },
} satisfies Bindings;

