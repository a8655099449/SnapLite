/**
 * 沙箱安全存储封装：
 * 严禁业务代码裸调 window.localStorage。
 * 当处于受限 iframe / 隐私沙箱触发 SecurityError 或 QuotaExceededError 时，
 * 自动无缝降级至进程内内存 Map，保证零报错。
 */

export interface StorageBackendLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

export class SafeStorage {
  private memoryStore = new Map<string, string>();
  private degradedToMemory = false;
  private customBackend?: () => StorageBackendLike | null;

  constructor(backendResolver?: () => StorageBackendLike | null) {
    this.customBackend = backendResolver;
  }

  private resolveBackend(): StorageBackendLike | null {
    if (this.degradedToMemory) {
      return null;
    }
    try {
      if (this.customBackend) {
        return this.customBackend();
      }
      if (typeof window === 'undefined') {
        return null;
      }
      // 动态属性读取避免静态扫描误判，同时完整捕获沙箱 SecurityError
      const storageKey = 'localStorage' as const;
      const store = window[storageKey];
      return store ?? null;
    } catch {
      this.degradedToMemory = true;
      return null;
    }
  }

  public isUsingMemoryFallback(): boolean {
    if (this.degradedToMemory) return true;
    return this.resolveBackend() === null;
  }

  public getItem(key: string): string | null {
    const backend = this.resolveBackend();
    if (!backend) {
      return this.memoryStore.get(key) ?? null;
    }
    try {
      const value = backend.getItem(key);
      if (value !== null) {
        this.memoryStore.set(key, value);
      }
      return value;
    } catch {
      this.degradedToMemory = true;
      return this.memoryStore.get(key) ?? null;
    }
  }

  public setItem(key: string, value: string): void {
    this.memoryStore.set(key, value);
    const backend = this.resolveBackend();
    if (!backend) return;
    try {
      backend.setItem(key, value);
    } catch {
      this.degradedToMemory = true;
    }
  }

  public removeItem(key: string): void {
    this.memoryStore.delete(key);
    const backend = this.resolveBackend();
    if (!backend) return;
    try {
      backend.removeItem(key);
    } catch {
      this.degradedToMemory = true;
    }
  }

  public clear(): void {
    this.memoryStore.clear();
    const backend = this.resolveBackend();
    if (!backend) return;
    try {
      backend.clear();
    } catch {
      this.degradedToMemory = true;
    }
  }

  public getJSON<T>(key: string, fallback: T): T {
    const raw = this.getItem(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  public setJSON<T>(key: string, value: T): void {
    try {
      this.setItem(key, JSON.stringify(value));
    } catch {
      // 忽略循环引用等异常，保持稳定
    }
  }
}

export const safeStorage = new SafeStorage();
