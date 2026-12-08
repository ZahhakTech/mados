// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { own } from '@mados/shared';
import type { Context } from 'hono';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { CallResult, Runtime } from '../../runtime/index.ts';
import { originHost, refusedForOrigin } from '../origins.ts';
import type { AnyTool, ClientPlace, PublicToken, Surface } from '../define-tool.ts';
import { changes } from '../define-tool.ts';
import type { KeyEnded, ToolErrorBody } from '../errors.ts';
import { UNAUTHENTICATED, httpStatus, keyEnded } from '../errors.ts';
import { answersAsMissing, isUnknownTool } from '../hidden.ts';
import { PART_OF_REFUSED, namesPartOf } from '../input-rules.ts';
import { inputJsonSchema, type JsonSchema } from './json-schema.ts';
import { TOOL_LINK_PATH, readToolLink, toolLinkExpired } from '../links.ts';
import type { PrincipalKind, TenantContext } from '../shared-shapes.ts';

export interface RestRoute {
  method: 'GET' | 'POST';
  path: string;
}

export function restRoute(tool: AnyTool): RestRoute {
  return { method: changes(tool) ? 'POST' : 'GET', path: `/${tool.name.split('.').join('/')}` };
}

export const OPERATION_ID_HEADER = 'Operation-Id';
export const APPROVAL_ID_HEADER = 'Approval-Id';
export const SUB_ACCOUNT_HEADER = 'Sub-Account-Id';
export const VISITOR_SESSION_HEADER = 'Visitor-Session';

export interface Authenticated {
  tenant: TenantContext;
  surface?: Surface;
  visitorSession?: string;
  clientAddress?: string | null;
  clientPlace?: ClientPlace | null;
  clientAgent?: string | null;
}

export interface TokenRefused {
  keyEnded: KeyEnded;
}

export type Authenticate = ((request: Request) => Promise<Authenticated | TokenRefused | null>) & {
  visitor?: (request: Request, token: PublicToken) => Promise<Authenticated | null>;
  hostVisitor?: (request: Request, options?: { portal?: boolean }) => Promise<Authenticated | null>;
  subAccount?: (tenant: TenantContext, subAccountId: string) => Promise<boolean>;
};

export interface RestOptions {
  runtime: Runtime;
  authenticate: Authenticate;
  linkKey?: string | Buffer;
  keyQuota?: { calls: number; seconds: number };
  hostOf?: (request: Request) => string;
}

export const KEY_QUOTA = { calls: 100, seconds: 10 } as const;

function keyQuota(runtime: Runtime, limit: { calls: number; seconds: number }): (tenant: TenantContext) => Promise<ToolErrorBody | null> {
  return async (tenant) => {
    if (tenant.principal.kind !== 'app' || !runtime.takeKeyQuota) return null;
    const retryAfterSeconds = await runtime.takeKeyQuota(tenant, limit);
    if (retryAfterSeconds === null) return null;
    return {
      code: 'quota_exceeded',
      message: `This key used its quota of ${limit.calls} calls every ${limit.seconds} seconds in this Sub-account. Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`,
      retryAfterSeconds,
    };
  };
}

export const VISITOR_QUOTA = { address: { calls: 600, seconds: 60 }, host: { calls: 20_000, seconds: 60 } } as const;
export const VISITOR_QUOTA_MESSAGE = 'Too many requests, try again shortly.';

function visitorQuota(runtime: Runtime, limits: typeof VISITOR_QUOTA): (tenant: TenantContext, host: string, address: string | null | undefined) => Promise<ToolErrorBody | null> {
  return async (tenant, host, address) => {
    if (tenant.principal.kind !== 'visitor' || !runtime.takeVisitorQuota) return null;
    const waits = [
      ...(address ? [await runtime.takeVisitorQuota(tenant, `a:${host}:${address}`, limits.address)] : []),
      await runtime.takeVisitorQuota(tenant, `h:${host}`, limits.host),
    ].filter((w): w is number => w !== null);
    if (waits.length === 0) return null;
    return { code: 'quota_exceeded', message: VISITOR_QUOTA_MESSAGE, retryAfterSeconds: waits.reduce((a, b) => Math.max(a, b), 1) };
  };
}

export { UNAUTHENTICATED };

function preflightHeaders(origin: string, scoped: boolean, turnstile: boolean): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST',
    'Access-Control-Allow-Headers': scoped ? `content-type, ${VISITOR_SESSION_HEADER}, authorization, ${SUB_ACCOUNT_HEADER}, ${OPERATION_ID_HEADER}` : `content-type, ${VISITOR_SESSION_HEADER}${turnstile ? ', Turnstile-Response' : ''}`,
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function scopedOrigin(tool: AnyTool, tenant: TenantContext, origin: string | null): string | null {
  const limited = tenant.limitedTo;
  if (origin === null || limited?.origin === undefined || !limited.tools.includes(tool.name)) return null;
  return origin.toLowerCase() === limited.origin.toLowerCase() ? origin : null;
}

function crossOrigin(request: Request, hostOf: (request: Request) => string): string | null {
  const origin = request.headers.get('origin');
  if (origin === null || origin === '') return null;
  const host = originHost(origin);
  return host !== null && host === hostOf(request).toLowerCase() ? null : origin;
}

export function createRestRoutes(options: RestOptions): Hono {
  const { runtime, authenticate } = options;
  const hostOf = options.hostOf ?? ((request: Request) => new URL(request.url).host);
  const app = new Hono();
  const overQuota = keyQuota(runtime, options.keyQuota ?? KEY_QUOTA);
  const overVisitorQuota = visitorQuota(runtime, VISITOR_QUOTA);
  const turnstilePaths = new Set<string>();
  const preflighted = new Map<string, boolean>();
  const preflight = (path: string, scoped = false) => {
    const known = preflighted.get(path);
    preflighted.set(path, scoped || known === true);
    if (known !== undefined) return;
    app.options(path, (c) => {
      const origin = crossOrigin(c.req.raw, hostOf);
      return origin === null ? c.body(null, 204) : c.body(null, 204, preflightHeaders(origin, preflighted.get(path) === true, turnstilePaths.has(path)));
    });
  };
  for (const tool of runtime.registry.tools) {
    const route = restRoute(tool);
    if (tool.ingress) {
      app.post(route.path, async (c) => {
        const body = await c.req.text();
        let input: unknown;
        try {
          input = body.trim() === '' ? {} : (JSON.parse(body) as unknown);
        } catch {
          return sendError(c, UNAUTHENTICATED);
        }
        const headers: Record<string, string> = {};
        c.req.raw.headers.forEach((value, name) => {
          headers[name.toLowerCase()] = value;
        });
        return sendResult(c, await runtime.receive(tool.name, input, { surface: 'rest', request: { body, headers } }));
      });
      const address = tool.ingress.address;
      if (address) {
        app.post(address.path, async (c) => {
          const params = c.req.param() as Record<string, string>;
          const body = await c.req.text();
          let parsed: unknown;
          try {
            parsed = JSON.parse(body) as unknown;
          } catch {
            return sendError(c, { code: 'invalid_input', message: 'The body is not JSON.' });
          }
          if (address.exists && !(await address.exists(params))) return sendError(c, { code: 'not_found', message: 'Not found.' });
          const headers: Record<string, string> = {};
          c.req.raw.headers.forEach((value, name) => {
            headers[name.toLowerCase()] = value;
          });
          return sendResult(c, await runtime.receive(tool.name, address.input(params, parsed), { surface: 'rest', request: { body, headers } }));
        });
      }
      continue;
    }
    const lists = listFields(tool);
    const schema = inputJsonSchema(tool);
    const fields = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
    const required = new Set(Array.isArray(schema['required']) ? (schema['required'] as string[]) : []);
    const fromQuery = (c: Context): Record<string, unknown> => queryInput(c, lists, fields, required);
    app.on(route.method, route.path, (c) => serve(tool, c, () => (route.method === 'GET' ? fromQuery(c) : bodyInput(c))));
    if (tool.visitor?.turnstile) turnstilePaths.add(route.path);
    if (tool.visitor !== undefined) preflight(route.path);
    if (tool.limitedObject !== undefined) preflight(route.path, true);
    const page = tool.visitor?.host === true && tool.visitor.formOn !== undefined ? runtime.registry.get(tool.visitor.formOn) : undefined;
    if (page && !changes(page) && changes(tool)) {
      preflight(restRoute(page).path);
      app.post(restRoute(page).path, (c) =>
        serve(tool, c, async () => {
          const body = await bodyInput(c);
          const posted = body !== null && typeof body === 'object' && !Array.isArray(body);
          return posted ? { ...fromQuery(c), ...(body as Record<string, unknown>) } : body;
        }),
      );
    }
  }
  async function serve(tool: AnyTool, c: Context, inputOf: () => unknown): Promise<Response> {
    const anonymous = tool.visitor !== undefined && !c.req.raw.headers.has('authorization');
    const signedIn = anonymous ? null : await authenticate(c.req.raw);
    const auth = signedIn !== null && 'tenant' in signedIn ? signedIn : null;
    const embed = tool.limitedObject === undefined || anonymous ? null : auth ? scopedOrigin(tool, auth.tenant, crossOrigin(c.req.raw, hostOf)) : crossOrigin(c.req.raw, hostOf);
    if (embed !== null) {
      c.header('Access-Control-Allow-Origin', embed);
      c.header('Vary', 'Origin');
    }
    if (answersAsMissing(tool, auth?.tenant.principal.kind ?? null)) return noRoute(c, auth?.tenant.principal.kind ?? null);
    if (!anonymous && !auth) return refusedToken(c, signedIn !== null && 'keyEnded' in signedIn ? signedIn : null);
    if ([...c.req.raw.headers.keys()].some(namesPartOf) || [...new URL(c.req.url).searchParams.keys()].some(namesPartOf)) {
      return sendError(c, { code: 'invalid_input', message: PART_OF_REFUSED });
    }
    const input = await inputOf();
    if (input === INVALID_JSON) {
      return sendError(c, anonymous ? UNAUTHENTICATED : { code: 'invalid_input', message: 'The request body is not valid JSON.' });
    }
    const visitor = anonymous ? await visitorOf(tool, c.req.raw, input) : null;
    const caller = auth ?? visitor;
    if (!caller) return sendError(c, UNAUTHENTICATED);
    if (caller.visitorSession !== undefined) c.header(VISITOR_SESSION_HEADER, caller.visitorSession);
    const refused = visitor !== null ? await overVisitorQuota(visitor.tenant, hostOf(c.req.raw), visitor.clientAddress) : await overQuota(caller.tenant);
    if (refused !== null) return sendError(c, refused);
    const origin = visitor !== null ? crossOrigin(c.req.raw, hostOf) : null;
    const pageHost = visitor !== null && tool.visitor?.turnstile ? (origin === null ? hostOf(c.req.raw) : originHost(origin)) : null;
    const result = await runtime.run(tool.name, input, {
      ...(pageHost ? { visitorPage: { hostname: new URL(`https://${pageHost}`).hostname, response: c.req.header('Turnstile-Response') ?? null } } : {}),
      tenant: caller.tenant,
      surface: caller.surface ?? 'rest',
      ...(origin === null ? {} : { origin }),
      operationId: c.req.header(OPERATION_ID_HEADER),
      approvalId: c.req.header(APPROVAL_ID_HEADER),
      ...(caller.clientAddress === undefined ? {} : { clientAddress: caller.clientAddress }),
      ...(caller.clientPlace === undefined ? {} : { clientPlace: caller.clientPlace }),
      ...(caller.clientAgent === undefined ? {} : { clientAgent: caller.clientAgent }),
    });
    if (!result.ok && isUnknownTool(result.error, tool.name)) return noRoute(c, caller.tenant.principal.kind);
    if (origin !== null && (result.ok || !refusedForOrigin(result.error))) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Access-Control-Expose-Headers', VISITOR_SESSION_HEADER);
      c.header('Vary', 'Origin');
    }
    return sendResult(c, result, visitor !== null);
  }
  function noRoute(c: Context, kind: PrincipalKind | null): Response {
    const name = c.req.path.split('/').filter(Boolean).join('.');
    const suggestions = runtime.registry.closest(name, 4, kind).filter((candidate) => candidate !== name).slice(0, 3);
    return sendError(c, {
      code: 'unknown_tool',
      message: `There is no route ${c.req.method} ${c.req.path}.`,
      suggestions: suggestions.map((candidate) => {
        const tool = runtime.registry.get(candidate);
        return tool ? `${restRoute(tool).method} ${restRoute(tool).path}` : candidate;
      }),
    });
  }
  const linkKey = options.linkKey;
  if (linkKey !== undefined) {
    app.get(`${TOOL_LINK_PATH}:token`, async (c) => {
      const now = runtime.now();
      const token = c.req.param('token');
      const link = readToolLink(linkKey, token, now);
      const tool = link ? runtime.registry.get(link.tool) : undefined;
      if (!link && toolLinkExpired(linkKey, token, now)) return sendError(c, { code: 'not_found', message: 'This link expired. Ask for a new one where you got it.' });
      if (!link || !tool || changes(tool)) return sendError(c, { code: 'not_found', message: 'This link does not open anything, or it expired.' });
      const request = new Request(c.req.raw.url, { method: 'GET', headers: new Headers(c.req.raw.headers) });
      request.headers.delete(SUB_ACCOUNT_HEADER);
      if (link.subAccountId !== null) request.headers.set(SUB_ACCOUNT_HEADER, link.subAccountId);
      const auth = await authenticate(request);
      if (auth === null || !('tenant' in auth)) return refusedToken(c, auth);
      return sendResult(c, await runtime.run(tool.name, link.input, { tenant: auth.tenant, surface: auth.surface ?? 'rest' }));
    });
  }
  async function visitorOf(tool: AnyTool, request: Request, input: unknown): Promise<Authenticated | null> {
    if (!tool.visitor || !tool.principals.includes('visitor')) return null;
    const parsed = tool.input.safeParse(input ?? {});
    const data: unknown = parsed.success ? parsed.data : (input ?? {});
    if (tool.visitor.host === true) {
      if (!authenticate.hostVisitor || tool.scope === 'sub-account') return null;
      const visitor = await authenticate.hostVisitor(request, { portal: tool.visitor.portalHost === true });
      if (visitor === null || visitor.tenant.principal.kind !== 'visitor' || visitor.tenant.subAccountId !== null || !visitor.tenant.principal.id.startsWith('host:')) return null;
      return {
        tenant: visitor.tenant,
        surface: 'rest',
        ...(visitor.visitorSession === undefined ? {} : { visitorSession: visitor.visitorSession }),
        ...(visitor.clientAddress === undefined ? {} : { clientAddress: visitor.clientAddress }),
      ...(visitor.clientPlace === undefined ? {} : { clientPlace: visitor.clientPlace }),
      ...(visitor.clientAgent === undefined ? {} : { clientAgent: visitor.clientAgent }),
      };
    }
    if (!authenticate.visitor) return null;
    let token: PublicToken | null;
    try {
      token = tool.visitor.token(data as never);
    } catch {
      return null;
    }
    if (token === null || typeof token.kind !== 'string' || typeof token.value !== 'string' || token.value === '') return null;
    const visitor = await authenticate.visitor(request, { kind: token.kind, value: token.value });
    if (visitor === null || visitor.tenant.principal.kind !== 'visitor' || visitor.tenant.subAccountId === null) return null;
    return {
      tenant: visitor.tenant,
      surface: 'rest',
      ...(visitor.visitorSession === undefined ? {} : { visitorSession: visitor.visitorSession }),
      ...(visitor.clientAddress === undefined ? {} : { clientAddress: visitor.clientAddress }),
      ...(visitor.clientPlace === undefined ? {} : { clientPlace: visitor.clientPlace }),
      ...(visitor.clientAgent === undefined ? {} : { clientAgent: visitor.clientAgent }),
    };
  }

  app.notFound((c) => noRoute(c, null));
  return app;
}

const INVALID_JSON = Symbol('invalid json');

async function bodyInput(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return INVALID_JSON;
  }
}

function queryInput(c: Context, lists: ReadonlySet<string>, fields: Readonly<Record<string, JsonSchema>>, required: ReadonlySet<string>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const [key, values] of Object.entries(c.req.queries())) {
    if (key === '__proto__') continue;
    const schema = own(fields, key);
    if (lists.has(key) && values.length === 1 && values[0] === '') {
      input[key] = [];
      continue;
    }
    const typed = values.map((value) => (schema === undefined ? value : queryValue(lists.has(key) ? itemsOf(schema) : [schema], value)));
    input[key] = typed.length === 1 && !lists.has(key) ? typed[0] : typed;
  }
  for (const key of lists) if (required.has(key) && !(key in input)) input[key] = [];
  return input;
}

function typesOf(schemas: readonly JsonSchema[]): Set<string> {
  const types = new Set<string>();
  for (const schema of schemas) {
    const type = schema['type'];
    for (const one of Array.isArray(type) ? type : [type]) if (typeof one === 'string') types.add(one);
    if (Array.isArray(schema['enum'])) types.add('string');
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      const choices = schema[key];
      if (Array.isArray(choices)) for (const one of typesOf(choices as JsonSchema[])) types.add(one);
    }
  }
  return types;
}

function itemsOf(schema: JsonSchema): JsonSchema[] {
  const out: JsonSchema[] = [];
  const items = schema['items'];
  if (items && typeof items === 'object' && !Array.isArray(items)) out.push(items as JsonSchema);
  for (const key of ['anyOf', 'oneOf']) {
    const choices = schema[key];
    if (Array.isArray(choices)) for (const choice of choices as JsonSchema[]) for (const entry of itemsOf(choice)) out.push(entry);
  }
  return out.length > 0 ? out : [schema];
}

const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

function queryValue(schemas: readonly JsonSchema[], value: string): unknown {
  const types = typesOf(schemas);
  if (types.has('string')) return value;
  if (types.has('boolean')) {
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
  }
  if ((types.has('number') || types.has('integer')) && NUMBER.test(value)) return Number(value);
  if (types.has('null') && value === 'null') return null;
  return value;
}

function listFields(tool: AnyTool): ReadonlySet<string> {
  const properties = (inputJsonSchema(tool)['properties'] ?? {}) as Record<string, Record<string, unknown>>;
  const isList = (schema: Record<string, unknown>): boolean =>
    schema['type'] === 'array' ||
    (Array.isArray(schema['type']) && schema['type'].includes('array')) ||
    ['anyOf', 'oneOf'].some((key) => Array.isArray(schema[key]) && (schema[key] as Record<string, unknown>[]).some(isList));
  return new Set(Object.entries(properties).filter(([, schema]) => isList(schema)).map(([key]) => key));
}

function sendResult(c: Context, result: CallResult, byVisitor = false): Response {
  if (!result.ok) return sendError(c, result.error);
  if (result.operation) c.header(OPERATION_ID_HEADER, result.operation.id);
  const operation = byVisitor && result.operation !== null ? { id: result.operation.id } : result.operation;
  return c.json({ data: result.data, operation }, 200);
}

function refusedToken(c: Context, refused: TokenRefused | null = null): Response {
  c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
  return sendError(c, refused === null ? UNAUTHENTICATED : keyEnded(refused.keyEnded));
}

function sendError(c: Context, error: ToolErrorBody): Response {
  if (error.retryAfterSeconds !== undefined) c.header('Retry-After', String(error.retryAfterSeconds));
  return c.json({ error }, httpStatus(error.code) as ContentfulStatusCode);
}
