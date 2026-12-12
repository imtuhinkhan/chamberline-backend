import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

/**
 * Small JSON cache for hot public reads (the patient live page). Uses Redis when REDIS_URL is
 * set so every API process shares it; falls back to process memory in development.
 */
@Injectable()
export class CacheService implements OnModuleDestroy {
  private readonly redis: Redis | null;
  private readonly memory = new Map<string, { value: string; expires: number }>();

  constructor(config: ConfigService) {
    const url = config.get<string>('REDIS_URL');
    this.redis = url ? new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 2 }) : null;
  }

  async getOrSet<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
    const hit = await this.get(key);
    if (hit !== null) return JSON.parse(hit) as T;
    const value = await load();
    await this.set(key, JSON.stringify(value), ttlSeconds);
    return value;
  }

  async del(key: string) {
    if (this.redis) await this.redis.del(key).catch(() => undefined);
    this.memory.delete(key);
  }

  private async get(key: string): Promise<string | null> {
    if (this.redis) return this.redis.get(key).catch(() => null);
    const entry = this.memory.get(key);
    if (!entry || entry.expires < Date.now()) return null;
    return entry.value;
  }

  private async set(key: string, value: string, ttl: number) {
    if (this.redis) {
      await this.redis.set(key, value, 'EX', ttl).catch(() => undefined);
      return;
    }
    this.memory.set(key, { value, expires: Date.now() + ttl * 1000 });
  }

  async onModuleDestroy() {
    if (this.redis) await this.redis.quit().catch(() => undefined);
  }
}
