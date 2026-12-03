import { AsyncLocalStorage } from "async_hooks";

export interface TenantStore {
  tenantId: string | null;
  userId?: string;
  role?: string;
  bypassTenantFilter?: boolean;
}

const storage = new AsyncLocalStorage<TenantStore>();

export class TenantContext {
  static run<T>(store: TenantStore, callback: () => T): T {
    return storage.run(store, callback);
  }

  static runUnscoped<T>(callback: () => T): T {
    const current = storage.getStore();
    return storage.run(
      { ...(current || { tenantId: null }), bypassTenantFilter: true },
      callback
    );
  }

  static getStore(): TenantStore | undefined {
    return storage.getStore();
  }

  static getTenantId(): string | null {
    const store = storage.getStore();
    if (!store || store.bypassTenantFilter) return null;
    return store.tenantId || null;
  }

  static getUserId(): string | undefined {
    return storage.getStore()?.userId;
  }

  static getRole(): string | undefined {
    return storage.getStore()?.role;
  }
}
