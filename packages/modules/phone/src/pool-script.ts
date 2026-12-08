// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { POOL_TOKEN } from './tools/menus.ts';

export const POOL_SCRIPT = {
  path: 'phone/pools',
  tokenKind: POOL_TOKEN,
  source(apiOrigin: string, poolId: string): string {
    return `(function(){var api=${JSON.stringify(apiOrigin)},pool=${JSON.stringify(poolId)},v;
try{v=localStorage.getItem('ps-pool-visitor');if(!v){v=(crypto.randomUUID?crypto.randomUUID():Date.now()+'-'+Math.random().toString(36).slice(2));localStorage.setItem('ps-pool-visitor',v);}}catch(e){}
var q=new URLSearchParams(location.search),src=q.get('utm_source')||q.get('gclid')&&'google-ads'||q.get('fbclid')&&'facebook-ads'||(document.referrer?new URL(document.referrer).hostname:'');
var body={poolId:pool,page:location.href.slice(0,2000)};if(src)body.source=src.slice(0,500);if(v)body.visitor=v;
fetch(api+'/number-pools/show',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.ok?r.json():null;}).then(function(a){
var n=a&&a.data&&a.data.number;if(!n)return;var swap=function(){var marked=document.querySelectorAll('[data-pool-number]');
if(marked.length){marked.forEach(function(e){e.textContent=n;if(e.tagName==='A')e.setAttribute('href','tel:'+n);});return;}
document.querySelectorAll('a[href^="tel:"]').forEach(function(e){if(/\\d/.test(e.textContent||''))e.textContent=n;e.setAttribute('href','tel:'+n);});};
document.readyState==='loading'?document.addEventListener('DOMContentLoaded',swap):swap();}).catch(function(){});})();
`;
  },
} as const;
