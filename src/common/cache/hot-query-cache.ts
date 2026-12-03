/**
 * Ultra-fast tenant-scoped L1 RAM cache & inflight request deduplicator.
 * Automatically invalidated by PrismaService middleware on any write operation
 * for that tenant, guaranteeing near-0ms warm reads with zero cross-tenant leakage.
 */
interface HotCacheEntry<T = any> {
  data: T;
  expiresAt: number;
}

class HotQueryCacheStore {
  private readonly store = new Map<string, HotCacheEntry>();
  private readonly inflight = new Map<string, Promise<any>>();

  private makeKey(tenantId: string | null | undefined, namespace: string): string {
    return `${tenantId || "global"}::${namespace}`;
  }

  async getOrCompute<T>(
    tenantId: string | null | undefined,
    namespace: string,
    ttlMs: number,
    computeFn: () => Promise<T>
  ): Promise<T> {
    const key = this.makeKey(tenantId, namespace);
    const now = Date.now();

    const cached = this.store.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.data as T;
    }

    const active = this.inflight.get(key);
    if (active) {
      return active as Promise<T>;
    }

    const promise = computeFn()
      .then((result) => {
        this.store.set(key, {
          data: result,
          expiresAt: Date.now() + ttlMs,
        });
        return result;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, promise);
    return promise;
  }

  invalidateTenant(tenantId?: string | null): void {
    if (!tenantId) {
      this.store.clear();
      return;
    }
    const prefix = `${tenantId}::`;
    for (const k of Array.from(this.store.keys())) {
      if (k.startsWith(prefix)) {
        this.store.delete(k);
      }
    }
  }
}

export const HotQueryCache = new HotQueryCacheStore();
