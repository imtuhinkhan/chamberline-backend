import { Controller, Get } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Public } from '../../common/auth/decorators';
import { DatabaseService } from '../../database/database.service';

@Public()
@Controller('health')
export class HealthController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  async health() {
    await this.db.system.execute(sql`select 1`);
    return { ok: true, time: new Date().toISOString() };
  }
}
