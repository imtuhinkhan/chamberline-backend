import 'dotenv/config';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

/** Runs SQL migrations as the owner role. Used by `npm run db:migrate` and by the e2e tests. */
export async function runMigrations(url = process.env.DATABASE_URL_OWNER) {
  if (!url) throw new Error('DATABASE_URL_OWNER is not set');
  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: path.join(__dirname, 'migrations') });
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runMigrations()
    .then(() => {
      console.log('Migrations applied');
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
