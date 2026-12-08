// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SipClient } from 'livekit-server-sdk';

const requireSetting = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`SIP setup requires ${name}`);
  return value;
};
const sip = new SipClient(requireSetting('LIVEKIT_URL'), requireSetting('LIVEKIT_API_KEY'), requireSetting('LIVEKIT_API_SECRET'));
const username = requireSetting('TWILIO_SIP_USERNAME');
const password = requireSetting('TWILIO_SIP_PASSWORD');
const trunkName = 'Self-hosted voice calls';
const ruleName = 'Join the dialled room';
const matchingTrunks = (await sip.listSipInboundTrunk()).filter((trunk) => trunk.name === trunkName);
if (matchingTrunks.length > 1) throw new Error('More than one inbound trunk matches the setup name.');
const existingTrunk = matchingTrunks[0];
if (existingTrunk && existingTrunk.authUsername !== username) throw new Error('The existing inbound trunk has a different SIP username.');
const trunk = existingTrunk ?? await sip.createSipInboundTrunk(trunkName, [], { authUsername: username, authPassword: password });
const matches = (await sip.listSipDispatchRule()).filter((rule) => rule.name === ruleName);
if (matches.length > 1) throw new Error('More than one dispatch rule matches the setup name.');
const existing = matches[0];
if (existing) {
  const rule = existing.rule?.rule;
  if (existing.trunkIds.length !== 1 || existing.trunkIds[0] !== trunk.sipTrunkId || rule?.case !== 'dispatchRuleCallee' || rule.value.roomPrefix || rule.value.randomize) {
    throw new Error('The existing dispatch rule does not send this trunk to the dialled room.');
  }
} else {
  await sip.createSipDispatchRule({ type: 'callee', roomPrefix: '', randomize: false }, { name: ruleName, trunkIds: [trunk.sipTrunkId] });
}
console.log(`Inbound trunk ${trunk.sipTrunkId} routes calls to the dialled room.`);
