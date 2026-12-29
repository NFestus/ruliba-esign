import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, UploadedFile, UseInterceptors } from '@nestjs/common';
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
const requiredSchema = z.object({ required: z.boolean() });
const exemptSchema = z.object({ reason: z.string().trim().min(5, 'Give the reason, at least 5 characters.').max(500) });
const personalSignSchema = z.object({ password: z.string().min(1, 'Enter your certificate password.').max(200) });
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
    return { enabled: s.enabled, personalRequired: s.personalRequired };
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

  /** Staff signers must sign with their own GovCA certificate (.pfx and password). */
  @Roles('ADMIN')
  @Put('personal-required')
  personalRequired(@Body(new ZodPipe(requiredSchema)) body: z.infer<typeof requiredSchema>, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.setPersonalRequired(body.required, user, meta);
  }

  /** The sender or an administrator lets this staff signer sign without a GovCA certificate (reason logged). */
  @Post('documents/:id/recipients/:recipientId/exempt')
  @HttpCode(200)
  exempt(@Param('id', ParseUUIDPipe) id: string, @Param('recipientId', ParseUUIDPipe) rid: string, @Body(new ZodPipe(exemptSchema)) body: z.infer<typeof exemptSchema>, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.exemptSigner(id, rid, body.reason, user, meta);
  }

  @Roles('ADMIN')
  @Get('waiting')
  waiting() {
    return this.govca.waiting();
  }

  // ───── Personal certificates (any staff member, for themselves) ─────

  @Get('my-certificate')
  myCertificate(@CurrentUser() user: AuthUser) {
    return this.govca.myCertificate(user);
  }

  /** Multipart: file = the person's own .pfx/.p12, password (used once, never stored). */
  @Throttle(PASSWORD_LIMIT)
  @Put('my-certificate')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 100_000, files: 1, fields: 2 } }))
  addMyCertificate(@UploadedFile() file: { buffer: Buffer } | undefined, @Body() body: { password?: string }, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.addMyCertificate(file?.buffer, body.password ?? '', user, meta);
  }

  @Delete('my-certificate')
  removeMyCertificate(@CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.removeMyCertificate(user, meta);
  }

  /** Adds the signed-in person's GovCA signature to a finished document waiting for it. */
  @Throttle(PASSWORD_LIMIT)
  @Post('documents/:id/sign')
  @HttpCode(200)
  signDocument(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(personalSignSchema)) body: z.infer<typeof personalSignSchema>, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.signAsMe(id, body.password, user, meta);
  }

  /** The sender or an administrator completes the document without this signer's GovCA signature. */
  @Post('documents/:id/recipients/:recipientId/complete-without')
  @HttpCode(200)
  completeWithout(@Param('id', ParseUUIDPipe) id: string, @Param('recipientId', ParseUUIDPipe) rid: string, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.waive(id, rid, user, meta);
  }

  @Roles('ADMIN')
  @Throttle(PASSWORD_LIMIT)
  @Post('stamp')
  @HttpCode(200)
  stamp(@Body(new ZodPipe(stampSchema)) body: z.infer<typeof stampSchema>, @CurrentUser() user: AuthUser, @Meta() meta: RequestMeta) {
    return this.govca.stamp(body.documentIds, body.password, user, meta);
  }
}
