// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { SignJWT, exportJWK, type JWK } from 'jose';

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export interface BrandKey {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

export function brandKey(scriptKey: string, brandId: string): BrandKey {
  const seed = createHmac('sha256', scriptKey).update(`script-identity-key:${brandId}`).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  const raw = publicKey.export({ format: 'der', type: 'spki' });
  const kid = createHash('sha256').update(raw).digest('base64url').slice(0, 22);
  return { kid, privateKey, publicKey };
}

export async function brandKeySet(scriptKey: string, brandId: string): Promise<{ keys: JWK[] }> {
  const key = brandKey(scriptKey, brandId);
  const jwk = await exportJWK(key.publicKey);
  return { keys: [{ ...jwk, kid: key.kid, alg: 'EdDSA', use: 'sig' }] };
}

export async function signForBrand(scriptKey: string, brandId: string, claims: Record<string, unknown>, at: { issuedAt: number; expiresAt: number }): Promise<string> {
  const key = brandKey(scriptKey, brandId);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT', kid: key.kid })
    .setIssuer(`brand:${brandId}`)
    .setIssuedAt(Math.floor(at.issuedAt / 1000))
    .setExpirationTime(Math.floor(at.expiresAt / 1000))
    .sign(key.privateKey);
}
