import { createHash, randomBytes } from 'node:crypto';

export interface KeyRecord {
  id: number;
  team: string;
  keyHash: string;
  keyHint: string;
  monthlyBudgetNano: number;
  requestsPerMinute: number;
  tokensPerMinute: number | null;
  allowlist: string[];
  cacheEnabled: boolean;
  cacheThreshold: number | null;
  status: 'active' | 'disabled';
}

export const hashKey = (rawKey: string): string => createHash('sha256').update(rawKey).digest('hex');

/** `prism-sk-search-1a2b3c` -> `prism-sk-…2b3c`: enough to recognise a key without exposing it. */
export const keyHint = (rawKey: string): string =>
  rawKey.length <= 12 ? '…' + rawKey.slice(-4) : `${rawKey.slice(0, 8)}…${rawKey.slice(-4)}`;

export const generateKey = (team: string): string =>
  `prism-sk-${team.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${randomBytes(6).toString('hex')}`;

export type AuthResult =
  | { ok: true; key: KeyRecord }
  | { ok: false; reason: 'missing' | 'unknown' | 'disabled' };

/** In-memory index of virtual keys (hydrated from the database; refreshed by key-management calls). */
export class KeyRegistry {
  private byHash = new Map<string, KeyRecord>();
  private byId = new Map<number, KeyRecord>();

  load(records: KeyRecord[]): void {
    this.byHash = new Map(records.map((r) => [r.keyHash, r]));
    this.byId = new Map(records.map((r) => [r.id, r]));
  }

  all(): KeyRecord[] {
    return [...this.byId.values()];
  }

  getById(id: number): KeyRecord | undefined {
    return this.byId.get(id);
  }

  findByRawKey(rawKey: string): KeyRecord | undefined {
    return this.byHash.get(hashKey(rawKey));
  }

  authenticate(authorizationHeader: string | undefined): AuthResult {
    const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader?.trim() ?? '');
    if (!match) return { ok: false, reason: 'missing' };
    const key = this.findByRawKey(match[1].trim());
    if (!key) return { ok: false, reason: 'unknown' };
    if (key.status !== 'active') return { ok: false, reason: 'disabled' };
    return { ok: true, key };
  }
}
