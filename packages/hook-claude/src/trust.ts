import fs from 'node:fs';
import { TrustStore, type TrustedKey } from '@remand/motor/policy-engine';
import type { HookEnvironment } from './env.js';

/** Public trust roots pinned in the package. Private keys are never shipped. */
export const PINNED_POLICY_TRUST = {
  schema: 'remand.trust.v1',
  keys: [
    {
      keyId: 'remand-policy-root-2026-12',
      algorithm: 'Ed25519',
      publicKey: 'MCowBQYDK2VwAyEAaI8+SPcXcQVEWyIVr8GXdqPQdxtXrt9yFrn3ZHVYpUM=',
    },
  ],
} as const;

export const PINNED_AUDIT_TRUST = {
  schema: 'remand.trust.v1',
  keys: [
    {
      keyId: 'remand-audit-root-2026-12',
      algorithm: 'Ed25519',
      publicKey: 'MCowBQYDK2VwAyEA6sHIwC0ApvHmxe8cUz49sU1Kxngp/K82De0upCB6OVM=',
    },
  ],
} as const;

export function loadTrustStore(kind: 'policy' | 'audit', environment: HookEnvironment): TrustStore {
  // Seam en proceso: sólo código que ya corre dentro del hook puede fijarlo.
  const injected = environment.trustStores?.[kind];
  if (injected) return injected;
  const override = kind === 'policy' ? process.env.REMAND_POLICY_TRUST_PATH : process.env.REMAND_AUDIT_TRUST_PATH;
  // Trust injection exists for local tests of the non-strict path only. In
  // strict mode (production/sensitive/REMAND_REQUIRE_POLICY) only the pinned
  // roots count; there is no environment switch that re-enables injection.
  if (override && !environment.strict) {
    return parseTrustStore(fs.readFileSync(override, 'utf8'));
  }
  const pinned = kind === 'policy' ? PINNED_POLICY_TRUST : PINNED_AUDIT_TRUST;
  return new TrustStore(pinned.keys.map((key) => ({ keyId: key.keyId, publicKey: key.publicKey })));
}

export function parseTrustStore(raw: string): TrustStore {
  const parsed = JSON.parse(raw) as { keys?: TrustedKey[] };
  if (!parsed || !Array.isArray(parsed.keys) || parsed.keys.length === 0) {
    throw new Error('trust store must contain at least one key');
  }
  return new TrustStore(parsed.keys);
}

export function verifySignedDocument(document: Record<string, unknown>, trust: TrustStore): boolean {
  const { signature, ...body } = document;
  const keyId = document.keyId;
  return typeof signature === 'string' && typeof keyId === 'string'
    ? trust.verify(body, keyId, signature)
    : false;
}
