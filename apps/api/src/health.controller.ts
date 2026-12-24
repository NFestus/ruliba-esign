import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { Public } from './auth/decorators';
import { sql } from 'drizzle-orm';
import { DbService } from './db/db';
import { AppConfig, CONFIG } from './config';
import { redisConnection } from './email/email.service';
import { EMAIL_FAILED_WINDOW_MINUTES, EMAIL_QUEUED_TOO_LONG_MINUTES, WORKER_HEARTBEAT_KEY } from './common/heartbeat';

@Controller('health')
export class HealthController {
  constructor(
    private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Used by Docker and monitoring. Says only up/down, nothing about versions or internals. */
  @Public()
  @Get()
  async health() {
    const checks = { database: await this.database(), queue: false };
    await this.withRedis(async (redis) => {
      checks.queue = (await redis.ping()) === 'PONG';
    });
    if (!checks.database || !checks.queue) throw new ServiceUnavailableException({ status: 'down', checks });
    return { status: 'up', checks };
  }

  /**
   * For an outside uptime monitor (not Docker: a stopped worker must not take the website down).
   * Also down when the background worker has stopped or emails are failing or stuck.
   * Still only yes/no per part, nothing about versions, counts or addresses.
   */
  @Public()
  @Get('full')
  async full() {
    const checks = { database: await this.database(), queue: false, worker: false, email: false };
    await this.withRedis(async (redis) => {
      checks.queue = (await redis.ping()) === 'PONG';
      checks.worker = (await redis.exists(WORKER_HEARTBEAT_KEY)) === 1;
    });
    if (checks.database) {
      try {
        const { rows } = await this.dbs.db.execute<{ failed: number; stuck: number }>(sql`
          select
            count(*) filter (where status = 'FAILED' and created_at > now() - make_interval(mins => ${EMAIL_FAILED_WINDOW_MINUTES}))::int as failed,
            count(*) filter (where status = 'QUEUED' and created_at < now() - make_interval(mins => ${EMAIL_QUEUED_TOO_LONG_MINUTES}))::int as stuck
          from notifications
          where channel = 'EMAIL' and created_at > now() - interval '1 day'`);
        checks.email = rows[0].failed === 0 && rows[0].stuck === 0;
      } catch {
        /* reported below */
      }
    }
    if (Object.values(checks).includes(false)) throw new ServiceUnavailableException({ status: 'down', checks });
    return { status: 'up', checks };
  }

  private async database() {
    try {
      await this.dbs.db.execute(sql`SELECT 1`);
      return true;
    } catch {
      return false;
    }
  }

  private async withRedis(run: (redis: Redis) => Promise<void>) {
    const redis = new Redis({ ...redisConnection(this.config.REDIS_URL), lazyConnect: true, connectTimeout: 2000 });
    try {
      await redis.connect();
      await run(redis);
    } catch {
      /* the caller's checks stay false */
    } finally {
      redis.disconnect();
    }
  }
}
