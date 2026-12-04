import { Body, Controller, Get, HttpCode, Post, Put, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { AuthUser, CurrentUser, Roles } from '../auth/decorators';
import { Meta, RequestMeta } from '../common/request-meta';
import { ZodPipe } from '../common/zod.pipe';
import { GovcaService } from './govca.service';

/** Typing a certificate password is like signing in: same strict per-IP limit. */
const PASSWORD_LIMIT = { default: { limit: Number(process.env.AUTH_RATE_LIMIT ?? 10), ttl: 60_000 } };

const enabledSchema = z.object({ enabled: z.boolean() });
const stampSchema = z.object({
  documentIds: z.array(z.string().uuid()).min(1, 'Choose at least one document.').max(50, 'Stamp at most 50 documents at a time.'),
  password: z.string().min(1, 'Enter the certificate password.').max(200),
});

/** National level (RISA GovCA): settings for administrators, the stamp, and whether senders may choose it. */
@Controller('govca')
export class GovcaController {
  constructor(private readonly govca: GovcaService) {}

  /** Any signed-in staff member: senders need to know whether they may choose the national level. */
  @Get('status')
  async status(@CurrentUser() user: AuthUser) {
    const s = await this.govca.status();
    if (user.roles.includes('ADMIN') || user.roles.includes('AUDITOR')) return s;
    return { enabled: s.enabled };
  }

  /** Multipart: file = the organisation .pfx/.p12, password = its password (used once, never stored). */
  @Roles('ADMIN')
  @Throttle(PASSWORD_LIMIT)
  @Put('certificate')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 100_000, files: 1, fields: 2 } }))
  certificate(@UploadedFile() file: { buffer: Buffer } | undefined, @Body() body: { password?: string }, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.addCertificate(file?.buffer, body.password ?? '', user, meta);
  }

  @Roles('ADMIN')
  @Put('enabled')
  enabled(@Body(new ZodPipe(enabledSchema)) body: z.infer<typeof enabledSchema>, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.setEnabled(body.enabled, user, meta);
  }

  @Roles('ADMIN')
  @Get('waiting')
  waiting() {
    return this.govca.waiting();
  }

  @Roles('ADMIN')
  @Throttle(PASSWORD_LIMIT)
  @Post('stamp')
  @HttpCode(200)
  stamp(@Body(new ZodPipe(stampSchema)) body: z.infer<typeof stampSchema>, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.stamp(body.documentIds, body.password, user, meta);
  }
}
