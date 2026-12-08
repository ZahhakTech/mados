// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const sha256 = (bytes: Uint8Array | string): Buffer => createHash('sha256').update(bytes).digest();

function u32(n: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n >>> 0);
  return out;
}

export interface PasskeyRegistration {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; attestationObject: string; transports: string[] };
  clientExtensionResults: Record<string, never>;
}

export interface PasskeyAssertion {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; authenticatorData: string; signature: string };
  clientExtensionResults: Record<string, never>;
}

export interface VirtualAuthenticator {
  register(rpId: string, challenge: string, origin?: string): PasskeyRegistration;
  assert(rpId: string, challenge: string, origin?: string): PasskeyAssertion;
}

export function virtualAuthenticator(): VirtualAuthenticator {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credentialId = randomBytes(16);
  let counter = 0;
  const coseKey = new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, Buffer.from(jwk.x ?? '', 'base64url')],
    [-3, Buffer.from(jwk.y ?? '', 'base64url')],
  ]);
  const clientData = (type: string, challenge: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
  const rpHash = (rpId: string) => sha256(rpId.replace(/:\d+$/, ''));
  const id = b64url(credentialId);
  return {
    register(rpId, challenge, origin = rpId) {
      const data = clientData('webauthn.create', challenge, `https://${origin}`);
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([rpHash(rpId), Buffer.from([0x45]), u32(counter), Buffer.alloc(16), idLength, credentialId, Buffer.from(isoCBOR.encode(coseKey))]);
      const attestation = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]) as never);
      return { id, rawId: id, type: 'public-key', response: { clientDataJSON: b64url(data), attestationObject: b64url(attestation), transports: ['internal'] }, clientExtensionResults: {} };
    },
    assert(rpId, challenge, origin = rpId) {
      counter += 1;
      const data = clientData('webauthn.get', challenge, `https://${origin}`);
      const authData = Buffer.concat([rpHash(rpId), Buffer.from([0x05]), u32(counter)]);
      const signature = sign('sha256', Buffer.concat([authData, sha256(data)]), privateKey);
      return { id, rawId: id, type: 'public-key', response: { clientDataJSON: b64url(data), authenticatorData: b64url(authData), signature: b64url(signature) }, clientExtensionResults: {} };
    },
  };
}
