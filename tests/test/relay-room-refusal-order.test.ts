// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ACME_MAIN, OWNER, callAgent, ok, rest, said, script, voiceAgent } from './attack-ai.ts';
import { readyToText } from './attack-bulk-send.ts';
import { person } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template:await acceptanceTemplate(), engine:true, relay:{rooms:true, settings:true} });
  await readyToText(h);
  ok(await rest(h,OWNER,null).call('relay-connection.get',{}),'load the connected development relay');
  await voiceAgent(h,'Appointment desk',{greeting:'Welcome to the appointment desk.'});
},600_000);
afterAll(async () => { await h?.close(); });

it('finishes an earlier room while the next room creation is set to refuse, then bridges only the following caller', async () => {
  const first = await person(h,'Ada');
  const second = await person(h,'Bea');
  const third = await person(h,'Cy');
  script(h,[]);
  const active = await callAgent(h,first);
  await said(h,active.room,words=>words.length>0,'hear the initial caller’s greeting');
  const start = h.fakes.relay.calls.length;
  const rooms = () => h.fakes.relay.calls.slice(start).filter(c=>c.seam==='ai.rooms');
  h.fakes.relay.refuseNext(403,'One room opening will be refused.',1,'limit',{seam:'ai.rooms',method:'createRoom'});
  await h.fakes.rooms.leave(active.room,'phone:'+first.phone);
  await expect.poll(()=>rooms().filter(c=>c.method==='close').length,{timeout:10_000}).toBeGreaterThan(0);
  const refused = await h.fakes.voice.ring({from:second.phone,to:ACME_MAIN});
  await expect.poll(()=>rooms().filter(c=>c.method==='createRoom').length,{timeout:10_000}).toBe(1);
  const recovered = await callAgent(h,third);
  await said(h,recovered.room,words=>words.length>0,'hear the subsequent caller’s greeting');
  const opening = rooms().filter(c=>c.method==='createRoom').map(c=>({status:c.status,ran:c.ran}));
  const close = rooms().find(c=>c.method==='close');
  const destinations = (id:string|undefined) => h.fakes.voice.calls.find(c=>c.id===id)?.legs.map(l=>l.to).filter(to=>to.startsWith('sip:'));
  expect({closed:{status:close?.status,ran:close?.ran},opening,refusedSip:destinations(refused.externalId),laterSip:destinations(recovered.carrierId)}).toEqual({
    closed:{status:200,ran:true},
    opening:[{status:403,ran:false},{status:200,ran:true}],
    refusedSip:[],
    laterSip:[`sip:${recovered.room}@sip.relay.test`],
  });
},150_000);
