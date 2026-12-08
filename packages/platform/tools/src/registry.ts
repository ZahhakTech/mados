// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { sameAttemptLimit, type AttemptLimit } from './attempts.ts';
import type { AnyTool } from './define-tool.ts';
import { ROLE_ACTIONS } from './define-tool.ts';
import { internalFieldsOf } from './input-rules.ts';
import { takesEventIds } from './event-jobs.ts';
import { MCP_META_NAMES, MCP_NAME_MAX, mcpName, rememberToolNames } from './generators/mcp-shape.ts';
import { hiddenFrom } from './hidden.ts';
import { LINKED_COPY_CHECK, guardLinkedCopies } from './linked-copies.ts';
import { PORTAL_PARTS_READ, guardPortalPart } from './portal-parts.ts';
import { PRINCIPAL_KINDS, type PrincipalKind } from './shared-shapes.ts';
import { searchTools } from './search.ts';
import { coveredBy, credentialOf, hasPath, textLeaves } from './bearer.ts';
import { typedSecretProblems } from './typed-secrets.ts';

const ENDS_ACCESS =
  /^(keys|grants|apps|developer-apps|operator-access|users|brands\.domains|sites\.domains|sites\.backend\.users|memberships\.members|routines\.webhook|workflows\.inbound-webhooks|snapshots\.share-links|social-accounts\.invites)(\.[a-z-]+)*\.(revoke|rotate|uninstall|remove|suspend|sign-out|delete-self)$/;
const NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export interface Registry {
  readonly tools: readonly AnyTool[];
  get(name: string): AnyTool | undefined;
  closest(name: string, limit?: number, kind?: PrincipalKind | null): string[];
  search(query: string, limit?: number, kind?: PrincipalKind | null): AnyTool[];
}

export function createRegistry(tools: readonly AnyTool[]): Registry {
  rememberToolNames(tools.map((tool) => tool.name));
  const byName = new Map<string, AnyTool>();
  const problems: string[] = [];
  for (const tool of tools) {
    if (byName.has(tool.name)) problems.push(`${tool.name}: registered twice`);
    byName.set(tool.name, tool);
  }
  for (const tool of tools) for (const item of checkTool(tool, byName)) problems.push(item);
  for (const item of mcpNameProblems(tools)) problems.push(item);
  for (const item of attemptLimitProblems(tools)) problems.push(item);
  if (problems.length) throw new Error(`Invalid tool definitions:\n- ${problems.join('\n- ')}`);
  if (byName.has(LINKED_COPY_CHECK)) for (const [name, tool] of byName) byName.set(name, guardLinkedCopies(tool));
  if (byName.has(PORTAL_PARTS_READ)) for (const [name, tool] of byName) byName.set(name, guardPortalPart(tool));

  const names = [...byName.keys()].sort();
  const findable = (kind: PrincipalKind | null | undefined) => (kind === undefined ? names : names.filter((name) => !hiddenFrom(byName.get(name) ?? { principals: [] }, kind)));
  return {
    tools: names.map((name) => byName.get(name)).filter((tool) => tool !== undefined),
    get: (name) => byName.get(name),
    closest: (name, limit = 3, kind) =>
      findable(kind)
        .map((candidate) => ({ candidate, distance: editDistance(name, candidate) }))
        .sort((a, b) => a.distance - b.distance || a.candidate.localeCompare(b.candidate))
        .slice(0, limit)
        .map((entry) => entry.candidate),
    search: (query, limit = 10, kind) => searchTools(findable(kind).map((name) => byName.get(name)).filter((tool) => tool !== undefined), query, limit),
  };
}

function mcpNameProblems(tools: readonly AnyTool[]): string[] {
  const problems: string[] = [];
  const taken = new Map<string, string>();
  for (const tool of tools) {
    const name = mcpName(tool.name);
    if (name.length > MCP_NAME_MAX) problems.push(`${tool.name}: its MCP name ${name} is longer than ${MCP_NAME_MAX} characters`);
    if (MCP_META_NAMES.has(name)) problems.push(`${tool.name}: its MCP name ${name} is a meta tool's`);
    const other = taken.get(name);
    if (other !== undefined && other !== tool.name) problems.push(`${tool.name}: its MCP name ${name} is ${other}'s too`);
    taken.set(name, tool.name);
  }
  return problems;
}

function attemptLimitProblems(tools: readonly AnyTool[]): string[] {
  const problems: string[] = [];
  const first = new Map<string, { limit: AttemptLimit; tool: string }>();
  for (const tool of tools) {
    const own = new Set<string>();
    for (const limit of tool.attemptLimits ?? []) {
      if (own.has(limit.name)) problems.push(`${tool.name}: lists the attempt limit ${limit.name} twice`);
      own.add(limit.name);
      const seen = first.get(limit.name);
      if (seen === undefined) first.set(limit.name, { limit, tool: tool.name });
      else if (!sameAttemptLimit(seen.limit, limit)) problems.push(`${tool.name}: its attempt limit ${limit.name} differs from ${seen.tool}'s; share one defineAttemptLimit constant`);
    }
  }
  return problems;
}

const SECRET_LIKE = /(^|[a-z_])(secret|token|password|passcode|pin|apikey|privatekey|recoverycodes)$/i;

function checkTool(tool: AnyTool, byName: ReadonlyMap<string, AnyTool>): string[] {
  const problems: string[] = [];
  const say = (problem: string) => problems.push(`${tool.name}: ${problem}`);
  if (!NAME.test(tool.name)) say('name must be "<module>.<action>" in lower case, without underscores');
  if (!ROLE_ACTIONS.includes(tool.permission.action)) say(`unknown Role action "${tool.permission.action}"`);
  if (tool.principals.length === 0) say('lists no principals');
  if (tool.portalPart !== undefined && !tool.principals.includes('member')) say('portalPart is the part of the Client portal a Member reaches it through, so it lists member');
  for (const path of tool.shownOnce ?? []) {
    if (!((path.split('.')[0] ?? '') in tool.output.shape)) say(`shownOnce names "${path}", which its output does not have`);
  }
  if (tool.shownOnce?.length && tool.actionClass === 'read') say('a read keeps no replayable answer, so it shows nothing once');
  const bearerPaths = tool.bearer?.paths ?? [];
  for (const path of bearerPaths) if (!hasPath(tool.output, path)) say(`bearer names "${path}", which its output does not have`);
  if (tool.bearer !== undefined && (!ROLE_ACTIONS.includes(tool.bearer.right) || (tool.bearer.right as string) === 'view')) say('bearer\'s right must be a Role action other than view: seeing a list is not holding what its items open');
  if (tool.ownCodeCredential !== undefined && (credentialOf(tool) === undefined || tool.forCode !== undefined)) say('ownCodeCredential names the code a credential is about, so it goes only beside answersCredential, on a tool that is not itself code\'s way in (forCode)');
  const leaves = textLeaves(tool.output);
  const marked = leaves.find((leaf) => leaf.credential !== undefined);
  if (marked !== undefined && tool.answersCredential === false) say(`its answer's ${marked.path} is a credential (credentialText), so it cannot declare answersCredential: false`);
  if (tool.changesSignIn !== undefined && (tool.principals.length !== 1 || tool.principals[0] !== 'user')) say('changesSignIn is for a User\'s own sign-in, so its principals are user alone');
  if (tool.actionClass === 'read') {
    const credential = credentialOf(tool) !== undefined;
    for (const leaf of leaves) {
      if (!leaf.bearer || credential || coveredBy(leaf.path, bearerPaths)) continue;
      say(`its answer's ${leaf.path} is a bearer value (bearerText): list it in bearer, with the right that reveals it`);
    }
    const named = leaves.filter((leaf) => !leaf.bearer && SECRET_LIKE.test(leaf.key) && !coveredBy(leaf.path, bearerPaths)).map((leaf) => leaf.path);
    if (named.length && tool.answersCredential === undefined) {
      say(`its answer's ${named.join(', ')} looks like a credential or bearer value: list it in bearer (with the right that reveals it), declare answersCredential (what it lets its holder do as the caller), or answersCredential: false when it is neither`);
    }
  } else {
    const listed = [...(tool.shownOnce ?? []), ...(tool.notShownOnce ?? []), ...bearerPaths];
    for (const leaf of leaves) {
      if (!(leaf.bearer || SECRET_LIKE.test(leaf.key)) || coveredBy(leaf.path, listed)) continue;
      say(`its answer's ${leaf.path} looks like a secret or bearer value: list it in shownOnce (sealed for replays), notShownOnce (readable again, or short-lived) or bearer (answered only with a right)`);
    }
  }
  for (const kind of tool.principals) {
    if (!PRINCIPAL_KINDS.includes(kind)) say(`unknown principal "${kind}"`);
  }
  for (const problem of typedSecretProblems(tool, byName)) say(problem);
  if (tool.principals.includes('system')) {
    if (tool.principals.length !== 1) say("platform jobs (system) never call tools anyone else calls: a tool made for them lists 'system' alone");
    if (tool.sensitive !== false) say('a tool platform jobs (system) call is never sensitive: no person can approve a job');
    if (tool.scope === 'either') say('a tool platform jobs (system) call runs in a Sub-account or at Account level, not either');
  }
  if (tool.platformCalls !== undefined || tool.onEvents !== undefined) {
    if (tool.principals.length !== 1 || tool.principals[0] !== 'system') say("a tool that acts as its Sub-account (platformCalls) or on business events (onEvents) is a platform job's: it lists 'system' alone");
    if (tool.onEvents !== undefined && (tool.onEvents.length === 0 || tool.scope !== 'sub-account')) say('a tool on business events names at least one type and runs in a Sub-account');
    if (tool.onEvents !== undefined && !takesEventIds(tool.input)) say("a tool on business events takes the event's ids alone (EventJobInput) and reads what they name from the database, never the event's data");
  }
  for (const name of tool.platformCalls ?? []) {
    const target = byName.get(name);
    if (!target) say(`platformCalls names "${name}", which is not registered`);
    else if (!target.principals.includes('user')) say(`platformCalls names "${name}", which no User may call: a platform job acts as its Sub-account only through what its staff could do`);
  }
  if (tool.actionClass === 'read') {
    if (tool.tables.length) say('a read tool writes no tables');
    if (!('none' in tool.undo)) say('a read tool has no undo');
  } else if (tool.tables.length === 0) {
    say('a tool that changes something must declare the tables it writes');
  }
  if (tool.actionClass === 'reversible') {
    if (!('tool' in tool.undo)) say('a reversible tool must name its undo tool');
    else if (!byName.has(tool.undo.tool)) say(`undo tool "${tool.undo.tool}" is not registered`);
  } else if ('tool' in tool.undo) {
    say(`only reversible tools offer undo; this one is ${tool.actionClass}`);
  }
  if ('leaves' in tool.undo && tool.undo.leaves !== undefined) {
    if (tool.actionClass === 'read') say('a read logs no lines for an undo to leave');
    if (tool.undo.leaves.length === 0 || tool.undo.leaves.some((kind) => kind.trim() === '')) say('undo.leaves names the Record kinds an undo leaves, at least one');
  }
  if (tool.ingress) {
    if (tool.principals.length !== 1 || tool.principals[0] !== 'provider') say("a tool that takes signed events lists exactly the principal 'provider'");
    if (tool.actionClass === 'read') say('a tool that takes signed events changes something');
    if (tool.sensitive !== false) say('a tool that takes signed events is never sensitive: no person can approve a provider event');
  }
  if (tool.appOwn && !tool.principals.includes('app')) say("a tool that is an App's own settings lists the principal 'app'");
  if (tool.callerOwn && (tool.sensitive !== false || !tool.principals.includes('user'))) say("a tool of the caller's own (callerOwn) is never sensitive, and a User may call it");
  if (tool.callerOwn && tool.actionClass !== 'read' && (tool.actionClass !== 'reversible' || tool.principals.some((p) => p !== 'user'))) {
    say("a change of the caller's own (callerOwn) is reversible and only a User calls it, for themself");
  }
  if (tool.anyRole && (tool.sensitive !== false || tool.owner === true || (tool.includes?.length ?? 0) > 0)) {
    say("a tool any Role takes (anyRole) is never sensitive or an Owner's alone, and includes no tool: what it reads by reference is its caller's own call");
  }
  if (tool.reportsOnPlaces && (tool.actionClass !== 'read' || tool.scope !== 'either')) say('a report over named Sub-accounts (reportsOnPlaces) reads at either scope');
  if (tool.listsPlaces && (tool.actionClass !== 'read' || tool.scope !== 'account')) say('the read of the places the caller may work in (listsPlaces) is a read at Account scope');
  if (tool.operatorOwn && (!tool.principals.includes('operator') || tool.sensitive !== false)) say("a tool that is an Operator's own work too (operatorOwn) lists the principal 'operator' and is never sensitive: an Operator takes no sensitive action");
  if (tool.endsAccess !== undefined && tool.actionClass === 'read') say('a read ends no access');
  if (tool.snapshot === true && tool.actionClass !== 'read') say('reads one snapshot (snapshot), which only a read takes');
  if (tool.endsAccess === undefined && ENDS_ACCESS.test(tool.name)) {
    say("ends access by its name: it declares endsAccess, the business event the recovery journal keeps for it ({ journaled }) or why a restore cannot bring it back ({ none })");
  }
  for (const name of tool.includes ?? []) {
    if (byName.get(name)?.owner === true && tool.owner !== true) say(`includes "${name}", which only an Owner takes, so it declares owner: true too`);
    if (byName.get(name)?.operatorOwn === true && tool.operatorOwn !== true) say(`includes "${name}", an Operator's own work in the install's own Account alone (operatorOwn): a call made as part of another tool is checked as that tool, so it declares operatorOwn too`);
  }
  if (tool.purges) {
    if (tool.principals.length !== 1 || tool.principals[0] !== 'system') say("a tool that purges lists exactly the principal 'system'");
    if (tool.actionClass !== 'irreversible') say('a tool that purges is irreversible');
  }
  if (tool.settles && (tool.principals.length !== 1 || tool.principals[0] !== 'system')) say("a tool that settles what already happened lists exactly the principal 'system'");
  if (tool.visitor) {
    if (!tool.principals.includes('visitor')) say("a tool hosted pages offer visitors lists the principal 'visitor'");
    if (tool.visitor.host === true) {
      if (tool.scope === 'sub-account') say("a page of the Brand's host itself runs at Account scope, where its visitor is");
    } else if (tool.scope === 'account') {
      say('a tool hosted pages offer visitors runs in a Sub-account');
    }
    if (tool.ingress) say('a tool takes signed events or serves visitors, not both');
    if (tool.visitor.portalHost === true && tool.visitor.host !== true) say("a page of the Client portal's host itself (portalHost) is a page of the Brand's host: it declares host too");
    if (tool.visitor.ownObject === true && tool.visitor.host === true) say("a page of the Brand's host names no object of its own: ownObject needs a token");
    if (tool.visitor.proves !== undefined && tool.sensitive !== false) say('a tool a visitor proves an object theirs for is never sensitive: no visitor takes a sensitive action');
    if (tool.visitor.proves !== undefined && tool.visitor.mayCall !== undefined) say('a tool a visitor proves an object theirs for calls no other tool for them: it acts on that object alone');
    for (const name of tool.visitor.mayCall ?? []) {
      const target = byName.get(name);
      if (!target) say(`visitor.mayCall names "${name}", which is not registered`);
      else if (!target.principals.includes('visitor')) say(`visitor.mayCall names "${name}", which does not list the principal 'visitor'`);
      else if (target.sensitive !== false) say(`visitor.mayCall names "${name}", which is sensitive: no visitor takes a sensitive action`);
    }
  }
  for (const name of tool.nestedIn ?? []) {
    if (!byName.has(name)) say(`nestedIn names "${name}", which is not registered`);
    if (name === tool.name) say('nestedIn names the tool itself');
  }
  if (tool.nestedIn !== undefined && tool.nestedIn.length === 0) say('nestedIn names no tool: leave it out instead');
  for (const need of tool.needs ?? []) if (!ROLE_ACTIONS.includes(need.action)) say(`needs names unknown Role action "${need.action}"`);
  for (const field of internalFieldsOf(tool.input)) {
    for (const name of field.via) if (!byName.has(name)) say(`internalField ${field.path.join('.')} names "${name}", which is not registered`);
  }
  if (tool.stands !== undefined) {
    if (tool.actionClass === 'read') say('a read keeps nothing past its call: stands is for a write');
    if (tool.stands.kind === '') say('stands names the line kind it logs: give its kind');
    for (const table of tool.stands.keeps) if (!tool.tables.includes(table)) say(`stands keeps "${table}", which is not in its tables`);
  }
  if (tool.runsAs !== undefined) {
    const { principal, through, work, names } = tool.runsAs;
    if (tool.actionClass === 'read') say('a read starts no work: runsAs is for a write');
    if (!PRINCIPAL_KINDS.includes(principal)) say(`runsAs names "${principal}", which is no principal kind`);
    if (tool.principals.includes(principal)) say(`runsAs names '${principal}', which the tool lists itself: work that runs as another principal names one it does not list`);
    if (!(work in tool.output.shape)) say(`runsAs names the work's id at "${work}", which its answer does not have`);
    const via = byName.get(through);
    if (!via) say(`runsAs names "${through}", which is not registered`);
    else if (!via.principals.includes(principal)) say(`runsAs names "${through}", which does not list '${principal}', the principal its work runs as`);
    if (names !== undefined) {
      if (names.kind.trim() === '' || !IDENTIFIER.test(names.table) || !IDENTIFIER.test(names.column)) say('runsAs.names gives a line kind, a table and a column by their names');
      else if (via && !via.tables.includes(names.table)) say(`runsAs.names reads "${names.table}", which "${through}" does not write`);
    }
  }
  if ('tool' in tool.undo && tool.undo.restoresPaused !== undefined) {
    const set = Object.entries(tool.undo.restoresPaused);
    if (!set.some(([, value]) => value === 'paused')) say("undo.restoresPaused names what its undo sets as it brings the object back paused: one field 'paused'");
    for (const [field] of set) if (!(field in tool.output.shape)) say(`undo.restoresPaused names "${field}", which its answer does not have`);
  }
  if ('tool' in tool.undo && tool.undo.remadeAs !== undefined) {
    const set = Object.keys(tool.undo.remadeAs);
    if (set.length === 0) say('undo.remadeAs names what undoing its undo sets on the object the call made: at least one field');
    for (const field of set) if (!(field in tool.output.shape)) say(`undo.remadeAs names "${field}", which its answer does not have`);
  }
  if (tool.checkedBy !== undefined) {
    const checker = byName.get(tool.checkedBy);
    if (!checker) say(`checkedBy names "${tool.checkedBy}", which is not registered`);
    else if (checker.actionClass !== 'read') say(`checkedBy names "${tool.checkedBy}", which is not a read`);
  }
  if (tool.sensitive !== false && tool.sensitive.appliesTo === undefined && tool.principals.includes('live-ai-agent')) {
    say('Live AI agents never get sensitive tools');
  }
  for (const field of tool.accountIds ?? []) {
    if (tool.scope !== 'either') say(`accountIds names "${field}", but only a tool that runs at either scope takes Account-level ids from a Sub-account session`);
    if (!(field in tool.input.shape)) say(`accountIds names "${field}", which is not an input field`);
  }
  for (const field of tool.accountShared ?? []) {
    if (tool.scope !== 'either') say(`accountShared names "${field}", but only a tool that runs at either scope uses an Account-level object from a Sub-account session`);
    if (!(field in tool.input.shape)) say(`accountShared names "${field}", which is not an input field`);
    if ((tool.accountIds ?? []).includes(field)) say(`accountShared names "${field}", which accountIds refuses from a Sub-account session`);
  }
  for (const reserved of ['operation_id', 'approval_id']) {
    if (reserved in tool.input.shape) say(`input may not have a "${reserved}" field; the runtime carries it`);
  }
  if (tool.examples.length === 0) say('needs at least one example input');
  tool.examples.forEach((example, index) => {
    const parsed = tool.input.safeParse(example);
    if (!parsed.success) say(`example ${index} does not match the input schema`);
  });
  return problems;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}
