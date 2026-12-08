// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

function fromBase64url(text: string): ArrayBuffer {
  const padded = text.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function toBase64url(buffer: ArrayBuffer | null): string | null {
  if (buffer === null) return null;
  let text = '';
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

interface RequestOptionsJson {
  challenge: string;
  rpId?: string;
  timeout?: number;
  userVerification?: UserVerificationRequirement;
  allowCredentials?: { id: string; type?: string; transports?: AuthenticatorTransport[] }[];
}

export const passkeysAvailable = typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function' && typeof navigator.credentials?.get === 'function';

export async function signWithPasskey(options: unknown): Promise<Record<string, unknown> | null> {
  const wrapped = options as { publicKey?: RequestOptionsJson } & RequestOptionsJson;
  const json = wrapped.publicKey ?? wrapped;
  if (typeof json.challenge !== 'string') return null;
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: fromBase64url(json.challenge),
    ...(json.rpId === undefined ? {} : { rpId: json.rpId }),
    ...(json.timeout === undefined ? {} : { timeout: json.timeout }),
    ...(json.userVerification === undefined ? {} : { userVerification: json.userVerification }),
    allowCredentials: (json.allowCredentials ?? []).map((c) => ({ type: 'public-key' as const, id: fromBase64url(c.id), ...(c.transports === undefined ? {} : { transports: c.transports }) })),
  };
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey });
  } catch {
    return null;
  }
  if (!(credential instanceof PublicKeyCredential)) return null;
  const response = credential.response as AuthenticatorAssertionResponse;
  const userHandle = toBase64url(response.userHandle);
  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: credential.type,
    response: {
      authenticatorData: toBase64url(response.authenticatorData),
      clientDataJSON: toBase64url(response.clientDataJSON),
      signature: toBase64url(response.signature),
      ...(userHandle === null ? {} : { userHandle }),
    },
    clientExtensionResults: credential.getClientExtensionResults(),
    ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
  };
}

interface CreationOptionsJson {
  challenge: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: string; alg: number }[];
  timeout?: number;
  attestation?: AttestationConveyancePreference;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  excludeCredentials?: { id: string; type?: string; transports?: AuthenticatorTransport[] }[];
}

export async function registerPasskey(options: unknown): Promise<Record<string, unknown> | null> {
  const wrapped = options as { publicKey?: CreationOptionsJson } & CreationOptionsJson;
  const json = wrapped.publicKey ?? wrapped;
  if (typeof json.challenge !== 'string' || typeof json.user?.id !== 'string' || typeof navigator.credentials?.create !== 'function') return null;
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: fromBase64url(json.challenge),
    rp: json.rp,
    user: { id: fromBase64url(json.user.id), name: json.user.name, displayName: json.user.displayName },
    pubKeyCredParams: json.pubKeyCredParams.map((p) => ({ type: 'public-key' as const, alg: p.alg })),
    ...(json.timeout === undefined ? {} : { timeout: json.timeout }),
    ...(json.attestation === undefined ? {} : { attestation: json.attestation }),
    ...(json.authenticatorSelection === undefined ? {} : { authenticatorSelection: json.authenticatorSelection }),
    excludeCredentials: (json.excludeCredentials ?? []).map((c) => ({ type: 'public-key' as const, id: fromBase64url(c.id), ...(c.transports === undefined ? {} : { transports: c.transports }) })),
  };
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({ publicKey });
  } catch {
    return null;
  }
  if (!(credential instanceof PublicKeyCredential)) return null;
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: credential.type,
    response: {
      attestationObject: toBase64url(response.attestationObject),
      clientDataJSON: toBase64url(response.clientDataJSON),
      transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
    },
    clientExtensionResults: credential.getClientExtensionResults(),
    ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
  };
}
