import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Two connection pools, two database roles.
 *
 * - `tenant(orgId, fn)`: everyday work. Runs `fn` in a transaction as chamberline_app with
 *   app.org_id set, so row-level security limits every query to that organization. A missing
 *   WHERE clause returns nothing instead of another chamber's data.
 * - `system`: chamberline_system bypasses RLS. Only sign-up, claiming, invitations, the doctor's
 *   cross-organization schedule and the public patient page use it.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly appPool: Pool;
  private readonly systemPool: Pool;
  readonly app: Db;
  readonly system: Db;

  constructor(config: ConfigService) {
    this.appPool = new Pool({ connectionString: config.getOrThrow<string>('DATABASE_URL_APP'), max: 10 });
    this.systemPool = new Pool({ connectionString: config.getOrThrow<string>('DATABASE_URL_SYSTEM'), max: 5 });
    this.app = drizzle(this.appPool, { schema });
    this.system = drizzle(this.systemPool, { schema });
  }

  async tenant<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.app.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
      return fn(tx);
    });
  }

  async onModuleDestroy() {
    await Promise.all([this.appPool.end(), this.systemPool.end()]);
  }
}
