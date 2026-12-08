// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { siteOf, type Files, type SCRIPT_PURPOSES, type Script } from '../format.ts';

export type Purpose = (typeof SCRIPT_PURPOSES)[number];
export const REGIONS = ['eu', 'uk', 'us', 'other'] as const;
export type Region = (typeof REGIONS)[number];
export const MODES = ['ask', 'notice', 'off'] as const;
export type Mode = (typeof MODES)[number];

export interface Banner {
  wording: string;
  regions: Record<Region, Mode>;
}

export const LEGAL_FLOOR: Readonly<Partial<Record<Region, Mode>>> = { eu: 'ask', uk: 'ask' };

export const DEFAULT_BANNER: Banner = {
  wording: 'We use cookies to run this site. With your consent we also use them to remember your choices, measure visits and show relevant ads.',
  regions: { eu: 'ask', uk: 'ask', us: 'notice', other: 'notice' },
};

const EEA = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO',
]);

export function regionOf(country: string | null): Region {
  if (country === null) return 'other';
  const code = country.toUpperCase();
  if (EEA.has(code)) return 'eu';
  if (code === 'GB' || code === 'UK') return 'uk';
  if (code === 'US') return 'us';
  return 'other';
}

export function bannerOf(settings: Record<string, unknown>): Banner {
  const saved = settings['consentBanner'];
  if (typeof saved !== 'object' || saved === null) return DEFAULT_BANNER;
  const s = saved as { wording?: unknown; regions?: unknown };
  const regions = { ...DEFAULT_BANNER.regions };
  if (typeof s.regions === 'object' && s.regions !== null) {
    for (const region of REGIONS) {
      const mode = (s.regions as Record<string, unknown>)[region];
      if (typeof mode === 'string' && (MODES as readonly string[]).includes(mode)) regions[region] = mode as Mode;
    }
  }
  return { wording: typeof s.wording === 'string' && s.wording.trim() !== '' ? s.wording : DEFAULT_BANNER.wording, regions };
}

export function trackingBannerOf(saved: unknown): Banner {
  const regions = { ...DEFAULT_BANNER.regions };
  if (typeof saved === 'object' && saved !== null) {
    for (const region of REGIONS) {
      const mode = (saved as Record<string, unknown>)[region];
      if (typeof mode === 'string' && (MODES as readonly string[]).includes(mode) && !belowFloor(region, mode as Mode)) regions[region] = mode as Mode;
    }
  }
  return { wording: OUTSIDE_WORDING, regions };
}

export const OUTSIDE_WORDING = "Asked by the website's own consent banner; the tracking script was told the visitor's choice.";

const RANK: Readonly<Record<Mode, number>> = { off: 0, notice: 1, ask: 2 };

export function belowFloor(region: Region, mode: Mode): boolean {
  const floor = LEGAL_FLOOR[region];
  return floor !== undefined && RANK[mode] < RANK[floor];
}

export function purposeOf(script: Pick<Script, 'purpose' | 'tracking'>): Purpose | null {
  if (script.purpose !== null && script.purpose !== undefined) return script.purpose;
  return script.tracking === true ? null : 'necessary';
}

export type Loads = 'now' | 'after-consent' | 'never';

export function loadsFor(script: Pick<Script, 'purpose' | 'tracking'>, mode: Mode, choice: Partial<Record<Purpose, boolean>> | null): Loads {
  const purpose = purposeOf(script);
  if (purpose === 'necessary') return 'now';
  if (choice !== null) return purpose !== null && choice[purpose] === true ? 'now' : 'never';
  return mode === 'ask' || purpose === null ? 'after-consent' : 'now';
}

export function mayTrack(mode: Mode, choice: Partial<Record<Purpose, boolean>> | null): boolean {
  if (choice !== null) return choice.analytics === true;
  return mode !== 'ask';
}

export function scriptsIn(files: Files): Script[] {
  const out: Script[] = [...(siteOf(files).code.scripts ?? [])];
  for (const path of Object.keys(files)) {
    if (!path.startsWith('pages/')) continue;
    try {
      const page = JSON.parse(files[path] ?? '') as { code?: { scripts?: Script[] } };
      for (const script of page.code?.scripts ?? []) out.push(script);
    } catch {
    }
  }
  return out;
}

export function trackingPurposeProblems(scripts: readonly Script[]): string[] {
  return [...new Set(scripts.filter((s) => s.tracking === true && (s.purpose === null || s.purpose === undefined)).map((s) => s.name))];
}

const attr = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export function gatedScriptsHtml(scripts: readonly Script[] | undefined, placement: 'head' | 'body'): string {
  return (scripts ?? [])
    .filter((s) => s.placement === placement)
    .map((s) => {
      const html = s.code.trimStart().startsWith('<') ? s.code : `<script>${s.code.replace(/<\/script/gi, '<\\/script')}</script>`;
      const purpose = purposeOf(s);
      if (purpose === 'necessary') return html;
      return `<template data-ps-purpose="${purpose ?? 'unset'}" data-ps-name="${attr(s.name)}">${html.replace(/<\/template/gi, '<\\/template')}</template>`;
    })
    .join('');
}

export const CONSENT_LOADER =
  "(function(){var d=document,m=d.querySelector('meta[name=\"ps-site\"]'),k=m?m.getAttribute('content'):'',S='ps-consent:'+k;function t(){try{return localStorage.getItem(S)}catch(e){return null}}function run(p){d.querySelectorAll('template[data-ps-purpose]').forEach(function(x){if(p.indexOf(x.getAttribute('data-ps-purpose'))<0)return;var f=x.content;f.querySelectorAll('script').forEach(function(o){var n=d.createElement('script');for(var i=0;i<o.attributes.length;i++)n.setAttribute(o.attributes[i].name,o.attributes[i].value);n.text=o.text;o.replaceWith(n)});x.replaceWith(f)})}window.psConsent={siteKey:k,token:t,apply:run,open:function(){var p=window.psConsent;if(p.show)p.show();else p.wanted=true}};var u=m&&m.getAttribute('data-src');if(u){var s=d.createElement('script');s.async=true;s.src=u;s.setAttribute('data-site-key',k);d.head.appendChild(s)}d.addEventListener('DOMContentLoaded',function(){var a=d.createElement('a');a.href='#';a.className='ps-consent-link';a.style.cssText='display:block;width:max-content;margin:12px auto;padding:6px 10px;font:13px/1.4 system-ui,-apple-system,sans-serif;color:inherit;opacity:.65;text-decoration:none;background:none';a.textContent='Cookie settings';a.onclick=function(e){e.preventDefault();window.psConsent.open()};(d.querySelector('footer')||d.body).appendChild(a)})})();";

export const PERSON_LOADER =
  "(function(){var K='ps-person';function get(){try{return JSON.parse(sessionStorage.getItem(K)||'null')}catch(e){return null}}window.addEventListener('message',function(e){var d=e.data;if(!d||typeof d!=='object')return;var from=null;document.querySelectorAll('iframe.ps-form,iframe.ps-calendar').forEach(function(f){if(f.contentWindow===e.source)from=f});if(!from)return;if(d.type==='ps-person'&&from.classList.contains('ps-form')&&d.person&&typeof d.person==='object'){try{sessionStorage.setItem(K,JSON.stringify(d.person))}catch(x){}}if(d.type==='ps-height'&&typeof d.height==='number'&&d.height>0){from.style.minHeight='0';from.style.height=Math.min(4000,Math.ceil(d.height))+'px'}if(d.type==='ps-ready'&&from.classList.contains('ps-calendar')){var p=get();if(p)try{e.source.postMessage({type:'ps-prefill',person:p},new URL(from.src).origin)}catch(x){}}})})();";

export function consentHead(siteKey: string, bannerSrc: string): string {
  return `<meta name="ps-site" content="${attr(siteKey)}" data-src="${attr(bannerSrc)}"><script>${CONSENT_LOADER}</script><script>${PERSON_LOADER}</script>`;
}
