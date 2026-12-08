// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { transformSync } from 'rolldown/utils';
import type { Pool } from 'pg';
import type { Deps } from './deps.ts';
import { STYLE_FILE, StylesFile, TOKEN_NAME, tokenValueProblem } from './format.ts';
import type { FormField } from '@mados/shared/form-fields';
import type { Definition, FormDesign } from './forms/definition.ts';

const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const jsonAttr = (value: unknown) => esc(JSON.stringify(value));

const PERSON_FIELDS: Readonly<Record<string, string>> = { 'contact.firstName': 'firstName', 'contact.lastName': 'lastName', 'contact.email': 'email', 'contact.phone': 'phone' };

const MOST_TILES = 12;
const LETTERS = 'ABCDEFGHIJKL';

const ADDRESS_PARTS: readonly { part: string; label: string; autocomplete: string }[] = [
  { part: 'lines', label: 'Street', autocomplete: 'street-address' },
  { part: 'city', label: 'City', autocomplete: 'address-level2' },
  { part: 'postalCode', label: 'Postcode', autocomplete: 'postal-code' },
  { part: 'country', label: 'Country', autocomplete: 'country-name' },
];

type BlockSrc = (key: string) => string;

function fieldHtml(field: FormField, prefill: URLSearchParams, blockSrc: BlockSrc, labelsHidden = false): string {
  const id = `f-${esc(field.key)}`;
  const hint = labelsHidden ? ` placeholder="${esc(field.label)}"` : '';
  const key = esc(field.key);
  const star = field.required ? '<span class="ps-req" aria-hidden="true"> *</span>' : '';
  const label = `<label class="ps-label" for="${id}">${esc(field.label)}${star}</label>`;
  const required = field.required ? ' required' : '';
  const box = (inner: string, extra = '', tag = 'div') =>
    `<${tag} class="ps-field${extra}" data-key="${key}"${field.required && field.type !== 'consent' ? ' data-required="1"' : ''}${field.showWhen ? ` data-show-when="${jsonAttr(field.showWhen)}"` : ''}>${inner}</${tag}>`;
  switch (field.type) {
    case 'content':
      if ((field.html ?? '').trim() !== '')
        return box(`<iframe class="ps-block-frame" src="${esc(blockSrc(field.key))}" title="${esc(field.label)}" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" loading="lazy" referrerpolicy="no-referrer"></iframe>`, ' ps-content');
      return box(`<p class="ps-text">${esc(field.text ?? '').replace(/\n/g, '<br>')}</p>`, ' ps-content');
    case 'choice': {
      const options = field.options ?? [];
      if (options.length > MOST_TILES)
        return box(`${label}<select class="ps-input" id="${id}" name="${key}"${required}><option value=""></option>${options.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('')}</select>`);
      return box(
        `<legend class="ps-label">${esc(field.label)}${star}</legend><div class="ps-options">${options
          .map((o, i) => `<label class="ps-option" data-letter="${LETTERS[i] ?? ''}"><input type="radio" name="${key}" value="${esc(o)}"><span class="ps-letter" aria-hidden="true">${LETTERS[i] ?? ''}</span><span class="ps-option-text">${esc(o)}</span></label>`)
          .join('')}</div>`,
        ' ps-choice',
        'fieldset',
      );
    }
    case 'checkbox':
    case 'consent': {
      if (field.type === 'checkbox' && field.options !== undefined)
        return box(
          `<legend class="ps-label">${esc(field.label)}${star}</legend><div class="ps-options">${field.options
            .map((o, i) => `<label class="ps-option ps-multi" data-letter="${LETTERS[i] ?? ''}"><input type="checkbox" name="${key}" value="${esc(o)}" data-multi="1"><span class="ps-letter" aria-hidden="true">${LETTERS[i] ?? ''}</span><span class="ps-option-text">${esc(o)}</span></label>`)
            .join('')}</div>`,
          ' ps-choice',
          'fieldset',
        );
      return box(`<div class="ps-check"><input type="checkbox" id="${id}" name="${key}"><label for="${id}">${esc(field.label)}${star}</label></div>${field.consent ? `<p class="ps-help">${esc(field.consent.wording)}</p>` : ''}`, ' ps-tick');
    }
    case 'hidden':
      return `<input type="hidden" name="${key}" value="${esc(prefill.get(field.prefillFrom ?? field.key) ?? '')}">`;
    case 'payment': {
      const donation = field.payment?.donation;
      if (donation) return box(`${label}<input class="ps-input" type="number" id="${id}" name="${key}" min="${donation.minimum.amountMicros / 1e6}" step="0.01" inputmode="decimal" data-currency="${esc(donation.minimum.currency)}"${required}>`);
      return box(`<div class="ps-check"><input type="checkbox" id="${id}" name="${key}"${required}><label for="${id}">${esc(field.label)}${star}</label></div>`, ' ps-tick');
    }
    case 'address':
      return box(
        `<legend class="ps-label">${esc(field.label)}${star}</legend><div class="ps-address" id="${id}" data-address="${key}">${ADDRESS_PARTS.map((p) => `<input class="ps-input" name="address.${p.part}" aria-label="${p.label}" placeholder="${p.label}" autocomplete="${p.autocomplete}">`).join('')}</div>`,
        '',
        'fieldset',
      );
    case 'calculated':
      return box(`${label}<output class="ps-output" id="${id}" name="${key}"></output>`);
    default: {
      const type = field.type === 'email' ? 'email' : field.type === 'phone' ? 'tel' : field.type === 'date' ? 'date' : field.type === 'number' ? 'number' : 'text';
      const auto = field.type === 'email' ? ' autocomplete="email"' : field.type === 'phone' ? ' autocomplete="tel"' : field.mapTo === 'contact.name' ? ' autocomplete="name"' : field.mapTo === 'contact.firstName' ? ' autocomplete="given-name"' : field.mapTo === 'contact.lastName' ? ' autocomplete="family-name"' : '';
      const person = PERSON_FIELDS[field.mapTo ?? ''];
      if (field.type === 'text' && field.multiline === true) return box(`${label}<textarea class="ps-input" id="${id}" name="${key}" rows="4"${hint}${required}></textarea>`, ' ps-wide');
      return box(`${label}<input class="ps-input" type="${type}" id="${id}" name="${key}"${hint}${auto}${type === 'number' ? ' inputmode="decimal"' : ''}${person ? ` data-person="${person}"` : ''}${required}>`);
    }
  }
}

function screensOf(definition: Definition, kind: string): { fields: FormField[]; slide: string | null; jumps: Definition['slides'][number]['jumpTo'] }[] {
  const asked = definition.fields.filter((f) => f.type !== 'hidden');
  const layout = definition.design?.layout;
  if (layout === 'one-page' || (layout === undefined && kind === 'form' && definition.slides.length === 0)) return [{ fields: asked, slide: null, jumps: [] }];
  if (definition.slides.length > 0) {
    const last = definition.slides.length - 1;
    return definition.slides.map((slide, i) => ({ fields: asked.filter((f) => Math.min(Math.max(f.slide ?? 0, 0), last) === i), slide: slide.id, jumps: slide.jumpTo }));
  }
  const screens: FormField[][] = [];
  let held: FormField[] = [];
  for (const f of asked) {
    held.push(f);
    if (f.type !== 'content') {
      screens.push(held);
      held = [];
    }
  }
  if (held.length > 0) {
    const last = screens.at(-1);
    if (last) for (const f of held) last.push(f);
    else screens.push(held);
  }
  return screens.map((fields) => ({ fields, slide: null, jumps: [] }));
}

function formBody(definition: Definition, kind: string, prefill: URLSearchParams, scripted: boolean, blockSrc: BlockSrc): string {
  const screens = screensOf(definition, kind).filter((s) => s.fields.length > 0);
  const paged = scripted && screens.length > 1;
  const hidden = definition.fields.filter((f) => f.type === 'hidden').map((f) => fieldHtml(f, prefill, blockSrc)).join('');
  const shown = screens
    .map((s, i) => `<div class="ps-screen"${s.slide !== null ? ` data-slide="${esc(s.slide)}"` : ''}${s.jumps.length > 0 ? ` data-jumps="${jsonAttr(s.jumps)}"` : ''}${paged && i > 0 ? ' hidden' : ''}>${s.fields.map((f) => fieldHtml(f, prefill, blockSrc, definition.design?.labels === 'hidden')).join('')}</div>`)
    .join('');
  return `${hidden}${shown}<div class="ps-actions"><button type="button" class="ps-back" hidden>Back</button><button type="submit">${esc(definition.submitText ?? 'Send')}</button></div>`;
}

const FORM_TYPES = ['form', 'survey', 'quiz'];

type Tokens = Readonly<Record<string, string>>;

function tokensOf(text: string | null): Tokens {
  if (text === null) return {};
  try {
    const parsed = StylesFile.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.tokens : {};
  } catch {
    return {};
  }
}

function tokenVars(tokens: Tokens): string {
  const vars = Object.entries(tokens)
    .filter(([name, value]) => TOKEN_NAME.test(name) && tokenValueProblem(name, value) === null)
    .map(([name, value]) => `--${name.replace(/\./g, '-')}:${value.replace(/[<>{};\\]/g, '')}`);
  return `:root{${vars.join(';')}}`;
}

export const FORM_CSS = `
:root{--ps-p:var(--button-colour,var(--colour-primary,#2563eb));--ps-on-p:var(--button-text,var(--colour-button-text,#fff));--ps-bg:var(--colour-background,#fff);--ps-tx:var(--colour-text,#1f2937);
--ps-font:var(--font-body,"Inter",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif);--ps-head:var(--font-heading,var(--ps-font));
--ps-line:var(--field-border,color-mix(in srgb,var(--ps-tx) 18%,transparent));--ps-muted:color-mix(in srgb,var(--ps-tx) 66%,var(--ps-bg));
--ps-field:var(--field-background,color-mix(in srgb,var(--ps-tx) 3%,var(--ps-bg)));--ps-r:var(--field-radius,10px);--ps-br:var(--button-radius,var(--radius-button,10px));
--ps-tint:color-mix(in srgb,var(--ps-p) 9%,var(--ps-bg));--ps-ring:color-mix(in srgb,var(--ps-p) 28%,transparent)}
*,*::before,*::after{box-sizing:border-box}
html{background:var(--page-background,color-mix(in srgb,var(--ps-tx) 4%,var(--ps-bg)))}html.ps-framed{background:transparent}
body{margin:0;color:var(--ps-tx);font-family:var(--ps-font);font-size:16px;line-height:1.5;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.ps-page{min-height:100vh;display:flex;align-items:flex-start;justify-content:center;padding:clamp(16px,6vh,72px) 16px}
.ps-framed .ps-page{min-height:0;padding:4px 2px}
.ps-card{width:100%;max-width:640px;background:var(--ps-bg);border:1px solid var(--ps-line);border-radius:16px;padding:clamp(24px,5vw,44px);box-shadow:0 1px 2px rgba(16,24,40,.04),0 12px 32px -12px rgba(16,24,40,.14)}
.ps-framed .ps-card{max-width:none;background:transparent;border:0;border-radius:0;padding:0;box-shadow:none}
.ps-framed.ps-own .ps-card{background:var(--ps-bg);border:1px solid var(--ps-line);border-radius:16px;padding:clamp(20px,4vw,32px)}
.ps-title{font-family:var(--ps-head);font-size:clamp(24px,4vw,30px);line-height:1.2;font-weight:700;letter-spacing:-.01em;margin:0 0 28px}
.ps-framed .ps-title{display:none}
.ps-progress{height:4px;border-radius:4px;background:color-mix(in srgb,var(--ps-tx) 10%,transparent);margin:0 0 28px;overflow:hidden}
.ps-progress>span{display:block;height:100%;width:0;background:var(--ps-p);border-radius:inherit;transition:width .35s cubic-bezier(.2,.7,.2,1)}
form{margin:0}fieldset{border:0;margin:0;padding:0;min-width:0}
.ps-screen{display:flex;flex-direction:column;gap:22px}.ps-screen[hidden],.ps-field[hidden]{display:none}
form[data-paged] .ps-screen{animation:ps-in .32s cubic-bezier(.2,.7,.2,1)}
form[data-paged] .ps-screen .ps-label{font-family:var(--ps-head);font-size:clamp(20px,3.2vw,24px);line-height:1.3;font-weight:600;margin-bottom:16px}
@keyframes ps-in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.ps-label{display:block;font-size:15px;font-weight:600;line-height:1.35;margin:0 0 8px;padding:0}
.ps-req{color:var(--ps-p)}
.ps-input{display:block;width:100%;min-height:48px;padding:12px 14px;font:inherit;font-size:16px;color:inherit;background:var(--ps-field);border:1.5px solid var(--ps-line);border-radius:var(--ps-r);outline:0;transition:border-color .15s,box-shadow .15s,background .15s;-webkit-appearance:none;appearance:none}
textarea.ps-input{min-height:120px;resize:vertical}
select.ps-input{padding-inline-end:40px;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:calc(100% - 20px) 50%,calc(100% - 15px) 50%;background-size:5px 5px;background-repeat:no-repeat}
.ps-input::placeholder{color:var(--ps-muted);opacity:.8}
.ps-input:hover{border-color:color-mix(in srgb,var(--ps-tx) 32%,transparent)}
.ps-input:focus,.ps-input:focus-visible{border-color:var(--ps-p);box-shadow:0 0 0 4px var(--ps-ring);background:var(--ps-bg)}
.ps-address{display:grid;grid-template-columns:1fr 1fr;gap:10px}.ps-address>:first-child{grid-column:1/-1}
.ps-options{display:grid;gap:10px}
.ps-option{position:relative;display:flex;align-items:center;gap:12px;min-height:52px;padding:12px 14px;border:1.5px solid var(--ps-line);border-radius:var(--ps-r);background:var(--ps-field);cursor:pointer;transition:border-color .15s,background .15s,transform .1s}
.ps-option:hover{border-color:color-mix(in srgb,var(--ps-p) 55%,var(--ps-line))}
.ps-option:active{transform:scale(.995)}
.ps-option input{position:absolute;opacity:0;width:1px;height:1px;margin:0}
.ps-letter{flex:none;display:inline-grid;place-items:center;width:26px;height:26px;border-radius:7px;border:1.5px solid var(--ps-line);font-size:12px;font-weight:700;color:var(--ps-muted);background:var(--ps-bg)}
.ps-option-text{flex:1;font-weight:500}
.ps-option:has(input:checked){border-color:var(--ps-p);background:var(--ps-tint)}
.ps-option:has(input:checked) .ps-letter{background:var(--ps-p);border-color:var(--ps-p);color:var(--ps-on-p)}
.ps-option:has(input:focus-visible){box-shadow:0 0 0 4px var(--ps-ring)}
.ps-check{display:flex;align-items:flex-start;gap:12px}
.ps-check label{font-size:15px;line-height:1.45;cursor:pointer}
.ps-check input{flex:none;width:20px;height:20px;margin:1px 0 0;accent-color:var(--ps-p);cursor:pointer}
.ps-help{margin:8px 0 0;font-size:13px;line-height:1.5;color:var(--ps-muted)}.ps-tick .ps-help{padding-inline-start:32px}
.ps-output{display:block;font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
.ps-error{display:block;color:#d92d20;font-size:13px;font-weight:500;margin-top:6px}
.ps-invalid .ps-input,.ps-invalid .ps-option{border-color:#d92d20}
.ps-actions{display:flex;align-items:center;gap:12px;margin-top:30px}
.ps-actions button{font:inherit;font-size:16px;font-weight:600;min-height:48px;border-radius:var(--ps-br);cursor:pointer;transition:filter .15s,transform .1s,box-shadow .15s}
button[type=submit]{flex:1;padding:12px 24px;background:var(--ps-p);color:var(--ps-on-p);border:0;box-shadow:0 1px 2px rgba(16,24,40,.08)}
button[type=submit]:hover{filter:brightness(1.07)}button[type=submit]:active{transform:translateY(1px)}
button[type=submit]:disabled{opacity:.6;cursor:progress}
button:focus-visible{outline:0;box-shadow:0 0 0 4px var(--ps-ring)}
.ps-back{padding:12px 18px;background:transparent;color:inherit;border:1.5px solid var(--ps-line)}.ps-back:hover{background:var(--ps-field)}.ps-back[hidden]{display:none}
#ps-status{margin:14px 0 0;font-size:14px;color:var(--ps-muted);min-height:1em}#ps-status:empty{display:none}#ps-status a{color:var(--ps-p);font-weight:600}
.ps-done,.ps-closed{text-align:center;padding:24px 0 8px}
.ps-done::before{content:"";display:block;width:56px;height:56px;margin:0 auto 18px;border-radius:50%;background:var(--ps-tint) no-repeat center/26px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2316a34a' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E");animation:ps-in .4s cubic-bezier(.2,.7,.2,1)}
.ps-done h2{font-family:var(--ps-head);font-size:24px;line-height:1.25;margin:0 0 8px}
.ps-scored::before{display:none}
.ps-score{position:relative;display:grid;place-content:center;justify-items:center;width:140px;height:140px;margin:0 auto 20px;border-radius:50%;background:conic-gradient(var(--ps-tier,var(--ps-p)) calc(var(--ps-pct,1) * 1turn),color-mix(in srgb,var(--ps-tx) 10%,transparent) 0);animation:ps-in .5s cubic-bezier(.2,.7,.2,1)}
.ps-score::before{content:"";position:absolute;inset:11px;border-radius:50%;background:var(--ps-bg)}
.ps-score strong,.ps-score span{position:relative}.ps-score strong{font-family:var(--ps-head);font-size:42px;line-height:1;font-variant-numeric:tabular-nums}.ps-score span{font-size:13px;color:var(--ps-muted);margin-top:4px}
.ps-done h2.ps-tier{display:inline-block;font-family:var(--ps-font);font-size:15px;font-weight:700;padding:5px 14px;border-radius:999px;color:var(--ps-tier,var(--ps-p));background:color-mix(in srgb,var(--ps-tier,var(--ps-p)) 14%,transparent);margin:0 0 14px}
.ps-result-button{display:inline-block;margin-top:22px;padding:13px 26px;border-radius:var(--ps-br);background:var(--ps-tier,var(--ps-p));color:var(--ps-on-p);font-weight:600;text-decoration:none}.ps-result-button:hover{filter:brightness(1.07)}.ps-done p,.ps-closed p{margin:0;font-size:17px}
.ps-cover{display:block;width:calc(100% + 2*clamp(24px,5vw,44px));max-width:none;height:clamp(140px,26vw,220px);object-fit:cover;margin:calc(-1*clamp(24px,5vw,44px)) calc(-1*clamp(24px,5vw,44px)) 28px;border-radius:15px 15px 0 0}
.ps-logo{display:block;max-height:44px;max-width:180px;width:auto;margin:0 0 20px}
.ps-title+.ps-intro{margin-top:-16px}.ps-framed .ps-title+.ps-intro{margin-top:0}.ps-intro{margin:0 0 28px;font-size:16px;line-height:1.6;color:var(--ps-muted);white-space:pre-line}
.ps-picking .ps-field,.ps-picking .ps-title,.ps-picking .ps-intro{cursor:pointer;outline:2px dashed transparent;outline-offset:6px;border-radius:6px;transition:outline-color .12s}.ps-picking .ps-field:hover,.ps-picking .ps-title:hover,.ps-picking .ps-intro:hover{outline-color:var(--ps-p)}
.ps-text{margin:0;font-size:16px;line-height:1.6}.ps-block-frame{display:block;width:100%;height:120px;border:0;background:transparent;color-scheme:normal}
html.ps-plain .ps-card{background:transparent;border:0;box-shadow:none}
@media (max-width:560px){.ps-cover{width:calc(100% + 32px);margin:-16px -16px 24px;border-radius:15px 15px 0 0}html:not(.ps-framed){background:var(--ps-bg)}.ps-page{padding:12px}.ps-card{border:0;box-shadow:none;padding:16px}.ps-actions{position:sticky;bottom:0;padding:12px 0;margin-bottom:-12px;background:var(--ps-bg)}.ps-framed .ps-actions{position:static;background:transparent}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

let widgetScript: { script: string; hash: string } | undefined;
function formWidget(): { script: string; hash: string } {
  if (!widgetScript) {
    const filename = createRequire(import.meta.url).resolve('@mados/shared/turnstile-widget');
    const transformed = transformSync(filename, readFileSync(filename, 'utf8'));
    const problem = transformed.errors[0];
    if (problem) throw problem;
    const script = `${transformed.code}\nwindow.psFormProof = proveVisitor;`;
    widgetScript = { script, hash: `'sha256-${createHash('sha256').update(script).digest('base64')}'` };
  }
  return widgetScript;
}
export const FORM_SCRIPT = `(function(){var f=document.querySelector('form[data-form]');if(!f)return;
if(window.parent!==window&&document.referrer){try{var to=new URL(document.referrer).origin,tall=0,tell=function(){var n=Math.ceil(document.body.getBoundingClientRect().height)+32;if(n!==tall){tall=n;window.parent.postMessage({type:'ps-height',height:n},to)}};tell();if(window.ResizeObserver)new ResizeObserver(tell).observe(document.body)}catch(e){}}
var queue=Promise.resolve(),api=f.getAttribute('data-api'),id=f.getAttribute('data-form'),kind=f.getAttribute('data-kind'),st=document.getElementById('ps-status'),D='ps-form-device:'+id,sess=null,code=null,rid=null;
var preview=f.hasAttribute('data-preview'),widget=document.getElementById('ps-visitor-check'),prompt=null,attempts={};
async function post(body){
  var h={'content-type':'application/json'};
  if(widget){
    if(!prompt){
      var opened=await fetch(api+'/sites/forms/open?'+new URLSearchParams({id:id}),{headers:sess?{'Visitor-Session':sess}:{},credentials:'omit'});
      sess=opened.headers.get('Visitor-Session')||sess;
      var reply=await opened.json();
      if(!opened.ok||!reply.data||!reply.data.turnstile||!sess)throw new Error('The visitor check could not start.');
      prompt=reply.data.turnstile;
    }
    h['Turnstile-Response']=await window.psFormProof(widget,prompt);
  }
  if(sess)h['Visitor-Session']=sess;
  var slot=body.partial?'partial':'final',snapshot=JSON.stringify(body);
  if(!attempts[slot]||attempts[slot].snapshot!==snapshot)attempts[slot]={snapshot:snapshot,key:uid()};
  body.idempotencyKey=attempts[slot].key;
  var r=await fetch(api+'/sites/forms/submit',{method:'POST',headers:h,body:JSON.stringify(body),credentials:'omit'});
  sess=r.headers.get('Visitor-Session')||sess;
  var j=await r.json();
  if(r.ok&&j.data)delete attempts[slot];
  return {ok:r.ok,j:j};
}
window.addEventListener('message',function(e){var d=e.data;if(!d||d.type!=='ps-height')return;f.querySelectorAll('iframe.ps-block-frame').forEach(function(x){if(x.contentWindow!==e.source)return;var n=Number(d.height);if(isFinite(n))x.style.height=Math.max(0,Math.min(4000,Math.ceil(n)))+'px'})});
if(preview){var picking=false;window.addEventListener('message',function(e){var d=e.data;if(e.source!==window.parent||!d||d.type!=='ps-pick-mode')return;picking=!!d.on;document.documentElement.classList.toggle('ps-picking',picking)});
document.addEventListener('click',function(e){if(!picking)return;var x=e.target&&e.target.closest&&e.target.closest('.ps-field,.ps-title,.ps-intro');if(!x)return;e.preventDefault();e.stopPropagation();var k=x.getAttribute('data-key')||(x.classList.contains('ps-title')?'heading':'intro'),l=x.querySelector('.ps-label,legend,label'),t=(l?l.textContent:x.textContent||'').trim();if(t.slice(-1)==='*')t=t.slice(0,-1).trim();t=t.slice(0,200);window.parent.postMessage({type:'ps-picked',key:k,label:t},'*')},true)}
var screens=[].slice.call(f.querySelectorAll('.ps-screen')),paged=f.hasAttribute('data-paged')&&screens.length>1,at=0,trail=[];
var btn=f.querySelector('button[type=submit]'),back=f.querySelector('.ps-back'),bar=document.querySelector('.ps-progress>span'),sendText=btn.textContent,nextText=btn.getAttribute('data-next')||'Next';
function get(k){try{return localStorage.getItem(k)}catch(e){return null}}
function put(k,v){try{localStorage.setItem(k,v)}catch(e){}}
function say(t){st.textContent=t}
function uid(){return window.crypto&&crypto.randomUUID?crypto.randomUUID():String(Date.now())+String(Math.random()).slice(2)}
function clear(){f.querySelectorAll('.ps-error').forEach(function(e){e.remove()});f.querySelectorAll('.ps-invalid').forEach(function(e){e.classList.remove('ps-invalid')})}
function boxOf(key){var b=null;f.querySelectorAll('.ps-field').forEach(function(x){if(!b&&x.getAttribute('data-key')===key)b=x});return b}
function mark(key,msg){var box=boxOf(key),el=null;if(!box)f.querySelectorAll('[name],[data-address]').forEach(function(x){if(!el&&(x.getAttribute('name')===key||x.getAttribute('data-address')===key))el=x});if(!box&&!el){say(msg);return}
if(box&&paged){var s=box.closest('.ps-screen'),i=screens.indexOf(s);if(i>=0&&i!==at){trail=trail.filter(function(t){return t<i});show(i)}}
var m=document.createElement('small');m.className='ps-error';m.setAttribute('role','alert');m.textContent=msg;if(box){box.classList.add('ps-invalid');box.appendChild(m)}else el.insertAdjacentElement('afterend',m)}
function answers(){var a={};f.querySelectorAll('[data-address]').forEach(function(fs){var o={};fs.querySelectorAll('input').forEach(function(i){var p=i.name.slice(8);if(!i.value)return;if(p==='lines')o.lines=[i.value];else o[p]=i.value});a[fs.getAttribute('data-address')]=o});
Array.prototype.forEach.call(f.elements,function(el){if(!el.name||el.name.indexOf('address.')===0||el.type==='submit'||el.name==='ps-code')return;
if(el.type==='radio'){if(el.checked)a[el.name]=el.value;return}
if(el.type==='checkbox'){if(el.hasAttribute('data-multi')){a[el.name]=a[el.name]||[];if(el.checked)a[el.name].push(el.value)}else a[el.name]=el.checked;return}
if(el.type==='number'){if(el.value==='')return;var cur=el.getAttribute('data-currency');a[el.name]=cur?{amountMicros:Math.round(Number(el.value)*1e6),currency:cur}:Number(el.value)}else if(el.value!=='')a[el.name]=el.value});return a}
function same(v,e){if(v===undefined)v=null;if(typeof v==='string'&&typeof e==='string')return v.trim().toLowerCase()===e.trim().toLowerCase();return JSON.stringify(v)===JSON.stringify(e)}
function rule(x,name){try{return JSON.parse(x.getAttribute(name))}catch(e){return null}}
function relook(){var a=answers();f.querySelectorAll('.ps-field[data-show-when]').forEach(function(x){var c=rule(x,'data-show-when');if(c)x.hidden=!same(a[c.field],c.equals)})}
function asks(s){return [].some.call(s.querySelectorAll('.ps-field'),function(x){return !x.hidden})}
function nextOf(i){var a=answers(),js=rule(screens[i],'data-jumps')||[];for(var k=0;k<js.length;k++){var j=js[k];if(!j.when||same(a[j.when.field],j.when.equals)){for(var t=i+1;t<screens.length;t++)if(screens[t].getAttribute('data-slide')===j.slide)return t}}
for(var n=i+1;n<screens.length;n++)if(asks(screens[n]))return n;return -1}
function show(i){screens.forEach(function(s,j){s.hidden=j!==i});at=i;var last=nextOf(i)===-1;btn.textContent=last?sendText:nextText;back.hidden=trail.length===0;if(bar)bar.style.width=Math.round(100*(i+1)/screens.length)+'%'}
function fine(i){var a=answers(),ok=true;screens[i].querySelectorAll('.ps-field[data-required]').forEach(function(x){if(x.hidden)return;var k=x.getAttribute('data-key'),v=a[k];if(v===undefined||v===''||v===false||(v&&v.length===0)||(typeof v==='object'&&v!==null&&!v.length&&!Object.keys(v).length)){ok=false;mark(k,'This is required.')}});
screens[i].querySelectorAll('input[type=email]').forEach(function(el){if(el.value&&el.validity&&el.validity.typeMismatch){ok=false;mark(el.name,'This must be an email address.')}});return ok}
function savedScreenKey(screen){return screen.getAttribute('data-slide')||screen.querySelector('.ps-field[data-key]')?.getAttribute('data-key')}
function save(){var savedScreen=paged&&kind==='survey'?savedScreenKey(screens[at]):null;if((kind!=='survey'&&kind!=='quiz')||!api||preview||self.origin==='null')return;var body={formId:id,answers:answers(),partial:true,pageUrl:(window.parent!==window&&document.referrer?document.referrer:location.href).slice(0,2000)};if(rid)body.responseId=rid;var dev=get(D);if(dev)body.deviceToken=dev;var saved=queue.then(async function(){if(rid)body.responseId=rid;var dv=get(D);if(dv)body.deviceToken=dv;var x=await post(body),d=x.j&&x.j.data;if(!x.ok||!d)throw new Error('The answers could not be saved.');if(d.responseId)rid=d.responseId;if(d.deviceToken)put(D,d.deviceToken);if(savedScreen&&rid)put(D+':slide',JSON.stringify([rid,savedScreen]))});
queue=saved.catch(function(){});return saved}
function go(){if(btn.disabled)return;clear();if(!fine(at))return;var n=nextOf(at);if(n===-1){send();return}
function advance(){trail.push(at);show(n);var first=screens[n].querySelector('input:not([type=hidden]),select,textarea');if(first&&first.type!=='radio'&&first.type!=='checkbox')try{first.focus({preventScroll:true})}catch(e){}}
var saved=save();if(!widget||!saved){advance();return}
btn.disabled=true;back.disabled=true;say('Saving...');
saved.then(function(){say('');advance()},function(){say('Your answers could not be saved. Check your connection and try again.')}).finally(function(){btn.disabled=false;back.disabled=false})}
var touched=false,sent=false;f.addEventListener('input',function(){touched=true;relook()});
window.addEventListener('beforeunload',function(e){if(paged&&touched&&!sent&&!preview){e.preventDefault();e.returnValue=''}});f.addEventListener('change',function(e){relook();var t=e.target;if(paged&&t.type==='radio'){var s=t.closest('.ps-screen');if(s&&[].filter.call(s.querySelectorAll('.ps-field:not(.ps-content)'),function(x){return !x.hidden}).length===1&&nextOf(at)!==-1)setTimeout(go,280)}if(paged)show(at)});
back.addEventListener('click',function(){clear();if(trail.length)show(trail.pop())});
document.addEventListener('keydown',function(e){if(!paged||e.metaKey||e.ctrlKey||e.altKey||!/^[a-z]$/i.test(e.key))return;var t=e.target;if(t&&(t.tagName==='TEXTAREA'||t.tagName==='SELECT'||(t.tagName==='INPUT'&&t.type!=='radio'&&t.type!=='checkbox')))return;var o=screens[at].querySelector('.ps-option[data-letter="'+e.key.toUpperCase()+'"] input');if(o)o.click()});
function ask(){if(code)return;code=document.createElement('div');code.className='ps-field';var l=document.createElement('label');l.className='ps-label';l.htmlFor='ps-code';l.textContent='The code we texted you';var i=document.createElement('input');i.className='ps-input';i.id='ps-code';i.name='ps-code';i.inputMode='numeric';i.autocomplete='one-time-code';i.required=true;code.appendChild(l);code.appendChild(i);f.insertBefore(code,f.querySelector('.ps-actions'))}
function send(){if(btn.disabled)return;clear();if(preview||self.origin==='null'){say('Sending is off in the preview. It sends from the published page.');return}btn.disabled=true;say('Sending...');queue.then(sendNow)}
function sendNow(){var framed=window.parent!==window,body={formId:id,answers:answers(),pageUrl:(framed&&document.referrer?document.referrer:location.href).slice(0,2000)};if(rid)body.responseId=rid;
if(!framed&&document.referrer)body.referrer=document.referrer.slice(0,2000);var dev=get(D);if(dev)body.deviceToken=dev;var c=f.querySelector('[name=ps-code]');if(c&&c.value)body.phoneCode=c.value.trim();
post(body).then(function(x){btn.disabled=false;var d=x.j&&x.j.data,err=x.j&&x.j.error;
if(!x.ok||!d){if(err&&err.fields&&err.fields.length){say('Please check the form.');err.fields.forEach(function(p){var k=String(p.path);if(k.indexOf('answers.')===0)k=k.slice(8);mark(k.split('.')[0],p.message)})}else say(err&&err.message?err.message:'The form could not be sent. Try again in a moment.');return}
if(d.deviceToken)put(D,d.deviceToken);
if(d.status==='awaiting-code'){ask();say('We texted you a code: type it in, then send the form again.');return}
if(d.status==='awaiting-payment'){sent=true;if(!d.payUrl){say('Your answers are kept until the payment is made.');return}var a=document.createElement('a');a.href=d.payUrl;a.target='_top';a.textContent='Continue to payment';st.textContent='';st.appendChild(a);try{window.top.location.href=d.payUrl}catch(e){location.href=d.payUrl}return}
if(framed&&document.referrer){try{var who={};f.querySelectorAll('[data-person]').forEach(function(x){if(x.value)who[x.getAttribute('data-person')]=x.value});window.parent.postMessage({type:'ps-person',person:who},new URL(document.referrer).origin)}catch(e){}}
sent=true;if(d.result&&d.result.url){try{window.top.location.href=d.result.url}catch(e){location.href=d.result.url}return}
var done=document.createElement('div'),R=d.result;done.className='ps-done';done.setAttribute('role','status');
if(R&&R.colour)done.style.setProperty('--ps-tier',R.colour);
if(R&&kind==='quiz'&&typeof R.score==='number'&&R.max){var sc=document.createElement('div');sc.className='ps-score';sc.style.setProperty('--ps-pct',String(Math.max(0,Math.min(1,R.score/R.max))));var n=document.createElement('strong');n.textContent=String(R.score);var of=document.createElement('span');of.textContent='of '+R.max;sc.appendChild(n);sc.appendChild(of);done.appendChild(sc);done.classList.add('ps-scored')}
if(R&&(R.title||R.category)){var hd=document.createElement('h2');if(R.title){hd.className='ps-tier'}hd.textContent=R.title||R.category;done.appendChild(hd)}
var p=document.createElement('p');p.textContent=R&&R.message?R.message:'Thank you. Your answers were sent.';done.appendChild(p);
if(R&&R.button&&R.button.url){var to=R.button.url;if(to.charAt(0)==='/'){try{to=framed&&document.referrer?new URL(to,document.referrer).href:''}catch(e){to=''}}if(to){var go2=document.createElement('a');go2.className='ps-result-button';go2.href=to;go2.target='_top';go2.textContent=R.button.text;done.appendChild(go2)}}
if(bar)bar.style.width='100%';f.replaceWith(done);say('')})
.catch(function(){btn.disabled=false;say('The form could not be sent. Check your connection and try again.')})}
f.addEventListener('submit',function(e){e.preventDefault();if(paged&&nextOf(at)!==-1){go();return}clear();if(paged&&!fine(at))return;send()});
function restoreSurveyAnswers(saved){
  f.querySelectorAll('.ps-field[data-key]').forEach(function(field){
    var key=field.getAttribute('data-key');
    if(!Object.hasOwn(saved,key))return;
    var value=saved[key],address=field.querySelector('[data-address]');
    if(address&&value&&typeof value==='object'){
      address.querySelectorAll('input').forEach(function(input){
        var part=input.name.slice(8),item=value[part];
        input.value=part==='lines'&&Array.isArray(item)?item[0]||'':typeof item==='string'?item:'';
      });
      return;
    }
    field.querySelectorAll('input,textarea,select').forEach(function(input){
      if(input.type==='radio')input.checked=value===input.value;
      else if(input.type==='checkbox')input.checked=Array.isArray(value)?value.includes(input.value):value===true;
      else if(input.hasAttribute('data-currency')&&value&&typeof value.amountMicros==='number')input.value=String(value.amountMicros/1e6);
      else if(typeof value==='string'||typeof value==='number')input.value=String(value);
    });
  });
}
async function resumeSurvey(){
  var device=get(D);
  if(kind!=='survey'||!device||!api||preview||self.origin==='null')return;
  say('Loading your previous answers…');
  f.inert=true;
  try{
    var opened=await fetch(api+'/sites/forms/open?'+new URLSearchParams({id:id,deviceToken:device}),{credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(8000)});
    if(!opened.ok)throw new Error('Survey could not be opened');
    var data=(await opened.json()).data;
    if(!data)throw new Error('Survey could not be opened');
    if(!data.open){say(data.closedMessage||'This survey is closed.');return}
    f.inert=false;
    say('');
    var resume=data.resume;
    sess=opened.headers.get('Visitor-Session')||sess;
    if(data.turnstile)prompt=data.turnstile;
    if(!resume)return;
    rid=resume.responseId;
    restoreSurveyAnswers(resume.answers);
    relook();
    if(!paged)return;
    var bookmark;
    try{bookmark=JSON.parse(get(D+':slide'))}catch(e){}
    var path=[],target=0;
    for(var index=0;index>=0;index=nextOf(index)){
      if(bookmark&&bookmark[0]===rid&&savedScreenKey(screens[index])===bookmark[1]){
        target=path.length;path.push(index);break;
      }
      if(Array.from(screens[index].querySelectorAll('.ps-field[data-key]')).some(function(field){
        var k=field.getAttribute('data-key');return !field.hidden&&Object.hasOwn(resume.answers,k)&&resume.answers[k]!==false;
      }))target=path.length;
      path.push(index);
    }
    trail=path.slice(0,target);
    show(path[target]);
  }catch(e){
    f.inert=true;
    say('Your previous answers could not be loaded. ');
    var retry=document.createElement('button');
    retry.type='button';retry.textContent='Try again';retry.addEventListener('click',resumeSurvey);
    st.appendChild(retry);
  }
}
relook();if(paged)show(0);resumeSurvey()})();`;

const BLOCK_SCRIPT = `(function(){var last=0;function tell(){var n=Math.ceil(document.documentElement.getBoundingClientRect().height);if(n!==last){last=n;parent.postMessage({type:'ps-height',height:n},'*')}}tell();addEventListener('load',tell);if(window.ResizeObserver)new ResizeObserver(tell).observe(document.documentElement)})();`;

const BLOCK_POLICY =
  "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src https: data: blob:; media-src https: data: blob:; font-src https: data:; connect-src https:; frame-src https:; base-uri 'none'; form-action 'none'";

export function blockHtmlOf(definition: Definition): string {
  return definition.fields
    .filter((f) => f.type === 'content' && (f.html ?? '').trim() !== '')
    .map((f) => f.html ?? '')
    .join('\n');
}

const PREVIEW_WINDOW_S = 600;
const previewMac = (key: Buffer, id: string, until: number) => createHmac('sha256', key).update(`sites.form-preview:${id}:${until}`).digest('base64url').slice(0, 32);

export function formPreviewUrl(deps: Pick<Deps, 'previewKey' | 'now' | 'formBase'>, id: string): string {
  const until = (Math.floor(deps.now() / 1000 / PREVIEW_WINDOW_S) + 3) * PREVIEW_WINDOW_S;
  return `${deps.formBase}${id}?preview=${until}.${previewMac(deps.previewKey, id, until)}`;
}

function previewHolds(key: Buffer | undefined, id: string, token: string | null, now: number): boolean {
  if (key === undefined || token === null) return false;
  const [at, mac = ''] = token.split('.');
  const until = Number(at);
  if (!Number.isSafeInteger(until) || until * 1000 < now) return false;
  const want = Buffer.from(previewMac(key, id, until));
  const given = Buffer.from(mac);
  return want.length === given.length && timingSafeEqual(want, given);
}

function designCss(design: FormDesign | null | undefined, framed: boolean): string {
  if (!design) return '';
  const fonts = (design.fonts ?? []).map((f) => `@font-face{font-family:"${f.family}";src:url("${f.url}");font-weight:${f.weight ?? '400'};font-style:${f.style ?? 'normal'};font-display:swap}`).join('');
  const width = design.width !== undefined ? `.ps-card{max-width:${design.width}px}` : '';
  const background = design.background !== undefined && !framed ? `html{background:var(--page-background,transparent) url("${design.background}") center/cover fixed}` : '';
  const columns = design.columns === 2 ? '@media (min-width:560px){.ps-screen{display:grid;grid-template-columns:1fr 1fr;column-gap:16px}.ps-screen>fieldset,.ps-screen>.ps-content,.ps-screen>.ps-tick,.ps-screen>.ps-wide{grid-column:1/-1}}' : '';
  const line = design.inputStyle === 'line' ? '.ps-input{border-width:0 0 1.5px;border-radius:0;background:transparent;padding-inline:2px}.ps-input:focus,.ps-input:focus-visible{box-shadow:0 1.5px 0 0 var(--ps-p);background:transparent}' : '';
  const labels =
    design.labels === 'hidden'
      ? 'div.ps-field>.ps-label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}'
      : design.labels === 'left'
        ? '@media (min-width:560px){div.ps-field:not(.ps-content):not(.ps-tick){display:grid;grid-template-columns:minmax(110px,32%) 1fr;align-items:center;column-gap:16px}div.ps-field>.ps-label{margin:0}div.ps-field>.ps-error,div.ps-field>.ps-help{grid-column:2}}'
        : '';
  const spacing = design.spacing !== undefined ? `.ps-screen{gap:${design.spacing}px}` : '';
  return `${fonts}${width}${background}${columns}${line}${labels}${spacing}`;
}

const SCRIPT_HASH = `'sha256-${createHash('sha256').update(FORM_SCRIPT).digest('base64')}'`;
const pagePolicy = (api: string | null, self: string, turnstile: boolean) =>
  `default-src 'none'; script-src ${SCRIPT_HASH}${turnstile ? ` ${formWidget().hash} https://challenges.cloudflare.com` : ''}; style-src 'unsafe-inline'; img-src https: data:; font-src https: data:; connect-src ${api ?? "'none'"}; frame-src ${self}${turnstile ? ' https://challenges.cloudflare.com' : ''}; form-action 'none'; base-uri 'none'; object-src 'none'`;

export interface FormHost {
  matches(host: string): boolean;
  fetch(request: Request): Promise<Response>;
}

export function formHost(options: { turnstile?: boolean; reader: Pool; formBase: string; previewKey?: Buffer; now?: () => number }): FormHost {
  const scheme = new URL(options.formBase).protocol === 'http:' ? 'http' : 'https';
  const base = new URL(options.formBase);
  const now = options.now ?? Date.now;
  const headers = { 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'x-robots-tag': 'noindex' };
  const prefix = base.pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pageRe = new RegExp(`^${prefix}([0-9a-f-]{36})$`);
  const blockRe = new RegExp(`^${prefix}([0-9a-f-]{36})/block/([A-Za-z][A-Za-z0-9_-]{0,63})$`);
  return {
    matches: (host) => host.toLowerCase().split(':')[0] === base.hostname,
    async fetch(request) {
      const url = new URL(request.url);
      const block = blockRe.exec(url.pathname);
      const id = block?.[1] ?? pageRe.exec(url.pathname)?.[1];
      const missing = new Response('Not found.', { status: 404, headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' } });
      if (id === undefined || (request.method !== 'GET' && request.method !== 'HEAD')) return missing;
      const preview = previewHolds(options.previewKey, id, url.searchParams.get('preview'), now());
      const { rows } = await options.reader.query<{ name: string; kind: string; live: Definition | null; open: boolean; sub_account_id: string; account_id: string; styles: string | null; theme: Record<string, string> | null }>(
        `SELECT f.name, f.kind, CASE WHEN $2 THEN f.draft ELSE f.live END AS live, f.open OR $2 AS open, f.sub_account_id, f.account_id, v.files->>'${STYLE_FILE}' AS styles, t.tokens AS theme
           FROM sites_forms f
           JOIN sites_projects p ON p.sub_account_id = f.sub_account_id AND p.account_id = f.account_id AND p.id = f.project_id
           LEFT JOIN sites_versions v ON v.sub_account_id = p.sub_account_id AND v.account_id = p.account_id AND v.project_id = p.id AND v.version = p.draft_version
           LEFT JOIN sites_form_themes t ON t.sub_account_id = f.sub_account_id AND t.account_id = f.account_id AND t.id::text = (CASE WHEN $2 THEN f.draft ELSE f.live END)->>'themeId' AND t.deleted_at IS NULL
          WHERE f.id = $1 AND p.deleted_at IS NULL AND p.purged_at IS NULL AND tenancy.sub_account_live(f.account_id, f.sub_account_id)`,
        [id, preview],
      );
      const form = rows[0];
      if (!form) return missing;
      const previewParam = preview ? `?preview=${encodeURIComponent(url.searchParams.get('preview') ?? '')}` : '';
      if (block) {
        const field = form.open ? form.live?.fields.find((f) => f.type === 'content' && f.key === block[2]) : undefined;
        if (!field || (field.html ?? '').trim() === '') return missing;
        const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><base target="_blank"><style>html,body{margin:0;background:transparent}</style></head><body>${field.html ?? ''}<script>${BLOCK_SCRIPT}</script></body></html>`;
        return new Response(request.method === 'HEAD' ? null : page, { status: 200, headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': BLOCK_POLICY } });
      }
      const siteKey = url.searchParams.get('site');
      const site =
        siteKey !== null && /^[a-z0-9]{8,40}$/.test(siteKey)
          ? (
              await options.reader.query<{ styles: string | null }>(
                `SELECT v.files->>'${STYLE_FILE}' AS styles FROM sites_projects p
                   JOIN sites_versions v ON v.sub_account_id = p.sub_account_id AND v.account_id = p.account_id AND v.project_id = p.id AND v.version = (p.live->>'version')::int
                  WHERE p.site_key = $1 AND p.sub_account_id = $2 AND p.account_id = $3 AND p.live IS NOT NULL AND p.deleted_at IS NULL AND p.purged_at IS NULL AND NOT (p.type = ANY ($4::text[]))`,
                [siteKey, form.sub_account_id, form.account_id, FORM_TYPES],
              )
            ).rows[0]
          : undefined;
      const design = form.live?.design ?? null;
      const tokens = { ...(site !== undefined ? tokensOf(site.styles) : { ...tokensOf(form.styles), ...(form.theme ?? {}) }), ...(design?.tokens ?? {}) };
      const api = (
        await options.reader.query<{ host: string }>(
          `SELECT h.host FROM public.sub_accounts s
             JOIN identity.hosts h ON h.account_id = s.account_id AND h.brand_id = s.brand_id AND h.kind = 'app' AND h.removed_at IS NULL
            WHERE s.id = $1 AND s.account_id = $2 AND s.deleted_at IS NULL ORDER BY h.created_at, h.host LIMIT 1`,
          [form.sub_account_id, form.account_id],
        )
      ).rows[0]?.host;
      const apiOrigin = api === undefined ? null : `${scheme}://${api}`;
      const prefill = new URLSearchParams(url.search);
      try {
        const page = request.headers.get('referer');
        if (page) for (const [key, value] of new URL(page).searchParams) prefill.set(key, value);
      } catch {
      }
      const paid = url.searchParams.get('paid') === '1';
      const editing = url.searchParams.get('ps-editing') === '1';
      const framed = !preview && (siteKey !== null || request.headers.get('sec-fetch-dest') === 'iframe');
      const live = form.live;
      const status = (words: string) => `<div class="ps-closed"><p role="status">${words}</p></div>`;
      const scripted = apiOrigin !== null;
      const turnstile = !!options.turnstile && scripted && live !== null && form.open && !preview && !paid;
      const paged = live !== null && scripted && screensOf(live, form.kind).filter((s) => s.fields.length > 0).length > 1;
      const blockSrc: BlockSrc = (key) => `${base.origin}${base.pathname}${id}/block/${key}${previewParam}`;
      const body = paid
        ? '<div class="ps-done"><p role="status">Thank you. Your payment was received and your answers were sent.</p></div>'
        : live === null
          ? status(editing ? 'Publish this form in Forms to take answers here.' : 'This form is closed.')
          : !form.open
            ? status(esc(live.closedMessage ?? 'This form is closed.'))
            :
              `${paged ? '<div class="ps-progress" aria-hidden="true"><span></span></div>' : ''}<form data-form="${id}" data-kind="${esc(form.kind)}"${paged ? ' data-paged' : ''}${preview ? ' data-preview' : ''}${scripted ? ` data-api="${esc(apiOrigin)}"` : ''} novalidate>${formBody(live, form.kind, prefill, scripted, blockSrc)}${turnstile ? '<div id="ps-visitor-check"></div>' : ''}</form><p id="ps-status" role="status" aria-live="polite"></p>${live.css ? `<style>${live.css.replace(/</g, '')}</style>` : ''}${turnstile ? `<script type="module">${formWidget().script}</script>` : ''}${scripted ? `<script>${FORM_SCRIPT}</script>` : ''}`;
      const title = design?.title === null ? '' : `<h1 class="ps-title">${esc(design?.title ?? form.name)}</h1>`;
      const head = `${design?.cover !== undefined && !framed ? `<img class="ps-cover" src="${esc(design.cover)}" alt="">` : ''}${design?.logo !== undefined ? `<img class="ps-logo" src="${esc(design.logo)}" alt="">` : ''}${title}${design?.intro ? `<p class="ps-intro">${esc(design.intro)}</p>` : ''}`;
      const own = design?.tokens?.['colour.background'] !== undefined || design?.tokens?.['colour.text'] !== undefined;
      const classes = [framed ? 'ps-framed' : '', framed && own ? 'ps-own' : '', design?.card === false ? 'ps-plain' : ''].filter(Boolean).join(' ');
      const html = `<!doctype html><html lang="en"${classes ? ` class="${classes}"` : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(form.name)}</title><style>${tokenVars(tokens)}${FORM_CSS}${designCss(design, framed)}</style></head><body><main class="ps-page"><div class="ps-card">${head}${body}</div></main></body></html>`;
      return new Response(request.method === 'HEAD' ? null : html, { status: 200, headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pagePolicy(apiOrigin, base.origin, turnstile) } });
    },
  };
}
