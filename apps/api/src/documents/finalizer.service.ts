import { Inject, Injectable, Logger } from '@nestjs/common';
import { formatSigningDate } from '@ruliba/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { sha256Hex } from '../common/crypto.service';
import { AppConfig, CONFIG } from '../config';
import { Database, DbService } from '../db/db';
import { auditEvents, documentFiles, documents, fieldValues, fields, recipients, userRoles, users } from '../db/schema';
import { EmailService, OutgoingMail } from '../email/email.service';
import { StorageService } from '../files/storage.service';
import { SealService } from '../pdf/seal.service';
import { PDFDocument } from 'pdf-lib';
import { certificatePdf, stampDocument, StampField } from '../pdf/stamp';
import type { RequestMeta } from '../common/request-meta';
import type { GovcaStampResult } from '../govca/govca-sdk';

/** What the national (GovCA) stamp produced for one file. */
export interface GovcaStamped {
  stamp: (pdf: Buffer, what: 'document' | 'certificate') => Promise<GovcaStampResult>;
  certificateFingerprint: string;
  holder: string;
}

/** Short date and time for the label beside a signature, e.g. "14 Dec 2026, 10:32 CAT". */
const signedAt = (d: Date) =>
  `${new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Kigali' }).format(d)} CAT`;

const when = (d: Date | null | undefined) =>
  d ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'long', timeZone: 'Africa/Kigali' }).format(d) : 'n/a';

/** Graph allows about 3 MB of inline attachments; larger signed copies are downloaded from the app instead. */
const ATTACH_LIMIT = 3 * 1024 * 1024;

/**
 * When the last signer finishes: draw every field onto the PDF, add the signing record page,
 * store the signed copy with its fingerprint, mark the document completed and send everyone a copy.
 * Safe to run twice: it locks the document row and does nothing if it is already completed.
 * The worker re-runs it for any document left with everyone signed but no signed copy (self-repair).
 */
@Injectable()
export class FinalizerService {
  private readonly log = new Logger('Finalizer');
  private readonly db: Database;

  constructor(
    @Inject(DbService) dbs: { db: Database },
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly sealer: SealService,
    @Inject(CONFIG) private readonly config: Pick<AppConfig, 'APP_URL'>,
  ) {
    this.db = dbs.db;
  }

  async finalize(documentId: string): Promise<boolean> {
    const outbox: OutgoingMail[] = [];
    const done = await this.db.transaction(async (tx) => {
      const locked = await tx.execute<{ status: string }>(sql`select status from documents where id = ${documentId} for update`);
      if (locked.rows[0]?.status !== 'IN_PROGRESS') return false;
      const doc = await tx.query.documents.findFirst({
        where: eq(documents.id, documentId),
        with: { recipients: { orderBy: [asc(recipients.stepOrder)] }, files: true, sender: { columns: { id: true, fullName: true, email: true } } },
      });
      if (!doc) return false;
      const signers = doc.recipients.filter((r) => r.role === 'SIGNER');
      if (!signers.length || signers.some((s) => s.status !== 'COMPLETED')) return false;

      const prepared = doc.files.find((f) => f.kind === 'CONVERTED') ?? doc.files.find((f) => f.kind === 'ORIGINAL')!;
      const pdf = await this.storage.get(prepared.storageKey, prepared.wrappedKey);
      if (sha256Hex(pdf) !== prepared.sha256) throw new Error(`Prepared file of ${documentId} does not match its fingerprint`);

      const rows = await tx
        .select({ f: fields, v: fieldValues })
        .from(fields)
        .leftJoin(fieldValues, eq(fieldValues.fieldId, fields.id))
        .where(eq(fields.documentId, documentId));
      const stamp: StampField[] = [];
      for (const { f, v } of rows) {
        if (!v) continue;
        const image = v.imageKey && v.wrappedKey ? await this.storage.get(v.imageKey, v.wrappedKey) : null;
        const who = f.type === 'SIGNATURE' ? doc.recipients.find((r) => r.id === f.recipientId) : undefined;
        const signedBy = who ? { name: who.fullName, at: signedAt(who.completedAt ?? v.filledAt) } : null;
        stamp.push({ type: f.type, page: f.page, x: f.x, y: f.y, width: f.width, height: f.height, value: v.value, image, signedBy });
      }

      const govca = doc.signatureLevel === 'GOVCA';
      const events = await tx.select().from(auditEvents).where(eq(auditEvents.documentId, documentId)).orderBy(asc(auditEvents.id));
      const completedAt = new Date();
      // Approvals first (they happened first), then signers, then copy recipients.
      const ordered = (['APPROVER', 'SIGNER', 'CC'] as const).flatMap((role) => doc.recipients.filter((r) => r.role === role));
      const people = ordered.map((r) => {
        const signed = events.filter((e) => e.recipientId === r.id && e.type === 'recipient.signed').at(-1);
        const verified = events.filter((e) => e.recipientId === r.id && e.type === 'recipient.verified').at(-1);
        const opened = events.find((e) => e.recipientId === r.id && e.type === 'document.viewed');
        const d = (signed?.details ?? {}) as { methods?: string[] };
        return {
          name: r.fullName,
          email: r.email,
          role:
            r.role === 'SIGNER'
              ? `Signer, step ${r.stepOrder}${r.isExternal ? ', outside Ruliba' : ', Ruliba staff'}`
              : r.role === 'APPROVER'
                ? `Internal approval, step ${r.stepOrder} (approval is not a signature on the document)`
                : 'Received a copy',
          rows:
            r.role === 'APPROVER'
              ? (() => {
                  const ok = events.filter((e) => e.recipientId === r.id && e.type === 'approval.approved').at(-1);
                  const c = (ok?.details as { comment?: string | null } | undefined)?.comment;
                  return [
                    { label: 'Asked to approve', value: when(r.sentAt) },
                    { label: 'Approved', value: when(r.completedAt) + ' (Ruliba staff sign-in)' },
                    ...(c ? [{ label: 'Comment', value: c }] : []),
                    { label: 'IP address', value: ok?.ip ?? 'n/a' },
                  ];
                })()
              : r.role === 'SIGNER'
              ? [
                  { label: 'Invited', value: when(r.sentAt) },
                  {
                    label: 'Identity checked by',
                    value: (() => {
                      const v = (verified?.details ?? {}) as { method?: string; twoStep?: boolean };
                      if (v.method !== 'account') return 'one-time code sent to this email address';
                      return v.twoStep ? 'Ruliba staff sign-in with two-step code' : 'Ruliba staff sign-in with password';
                    })(),
                  },
                  { label: 'First opened', value: when(opened?.occurredAt) },
                  { label: 'Agreed to sign electronically', value: when(r.consentAt) + (r.consentTextVersion ? ` (consent text ${r.consentTextVersion})` : '') },
                  { label: 'Signed', value: when(r.completedAt) },
                  { label: 'Signature made by', value: (d.methods ?? []).map((m) => m.toLowerCase()).join(', ') || 'n/a' },
                  ...((d as { stamps?: { name: string; sha256: string }[] }).stamps ?? []).map((st) => ({ label: 'Stamp applied', value: `${st.name} (image fingerprint ${st.sha256.slice(0, 16)})` })),
                  { label: 'IP address', value: signed?.ip ?? 'n/a' },
                  { label: 'Device', value: (signed?.userAgent ?? 'n/a').slice(0, 160) },
                  ...(r.govcaRequestedAt
                    ? [{ label: 'GovCA digital signature', value: 'chosen by this signer, to be added to this file after everyone signed. Whether it was added shows in the PDF signature panel and the activity log.' }]
                    : []),
                ]
              : [],
        };
      });

      const record = {
        title: doc.title,
        reference: doc.referenceNo,
        documentId: doc.id,
        preparedSha256: prepared.sha256,
        sender: `${doc.sender.fullName} <${doc.sender.email}>`,
        sentAt: when(doc.sentAt),
        completedAt: when(completedAt),
        people,
        footer:
          'Signed with Ruliba Clays eSign. Every step above is held in a tamper-evident activity log, together with the fingerprint (SHA-256) ' +
          (govca
            ? "of this signed file. The file carries the certification of Ruliba Clays Ltd under Rwanda's national certification authority (GovCA): any change made after signing shows in a PDF reader. "
            : 'of this signed file. The file carries the digital seal of Ruliba Clays Ltd: any change made after signing shows in a PDF reader. ') +
          `Anyone can check a copy at ${this.config.APP_URL}/check.`,
      };
      // Stamp the fields and the record page, then apply Ruliba's digital seal over the whole file.
      const stamped = await stampDocument(pdf, stamp, record);
      // The same signed pages without the certificate, for people who file the two separately.
      const docOnly = await stampDocument(pdf, stamp, record, { certificate: false });
      const docOnlyPages = (await PDFDocument.load(docOnly, { updateMetadata: false })).getPageCount();
      const baseName = prepared.fileName.replace(/\.pdf$/i, '');
      const docOnlyName = `${baseName} (signed, document only).pdf`;
      // The document's pages plus the certificate of completion (one page or more).
      const pages = (await PDFDocument.load(stamped, { updateMetadata: false })).getPageCount();

      if (govca) {
        // National level: the GovCA certification must be the file's first signature and needs a person
        // to type the certificate password, so the finished files wait unsealed for the stamp.
        const unsealedCert = await certificatePdf(record);
        const docKey = this.storage.newKey(`documents/${documentId}`);
        const docStored = await this.storage.put(docKey, stamped);
        const certKey = this.storage.newKey(`documents/${documentId}`);
        const certStored = await this.storage.put(certKey, unsealedCert);
        const onlyKey = this.storage.newKey(`documents/${documentId}`);
        const onlyStored = await this.storage.put(onlyKey, docOnly);
        await tx.insert(documentFiles).values([
          { documentId, kind: 'DOCUMENT_ONLY', storageKey: onlyKey, fileName: docOnlyName, mimeType: 'application/pdf', sizeBytes: docOnly.length, sha256: sha256Hex(docOnly), pageCount: docOnlyPages, wrappedKey: onlyStored.wrappedKey },
          { documentId, kind: 'SIGNED', storageKey: docKey, fileName: `${baseName} (signed).pdf`, mimeType: 'application/pdf', sizeBytes: stamped.length, sha256: sha256Hex(stamped), pageCount: pages, wrappedKey: docStored.wrappedKey },
          { documentId, kind: 'CERTIFICATE', storageKey: certKey, fileName: `${baseName} (certificate of completion).pdf`, mimeType: 'application/pdf', sizeBytes: unsealedCert.length, sha256: sha256Hex(unsealedCert), pageCount: null, wrappedKey: certStored.wrappedKey },
        ]);
        await tx.update(documents).set({ status: 'AWAITING_STAMP', completedAt }).where(eq(documents.id, documentId));
        await this.audit.record(
          { type: 'document.awaiting_stamp', documentId, docSha256: sha256Hex(stamped), details: { unstampedFileSha256: sha256Hex(stamped), preparedSha256: prepared.sha256, signers: signers.length, fieldsStamped: stamp.length } },
          tx,
        );
        // Tell the administrators, who hold the GovCA stamp.
        const admins = await tx
          .select({ id: users.id, email: users.email, name: users.fullName })
          .from(users)
          .innerJoin(userRoles, eq(userRoles.userId, users.id))
          .where(and(eq(userRoles.role, 'ADMIN'), eq(users.status, 'ACTIVE')));
        for (const a of admins) {
          outbox.push({
            to: a.email,
            userId: a.id,
            documentId,
            template: 'stamp-waiting',
            subject: `Ready for the national stamp: ${doc.title}`,
            data: { name: a.name, title: doc.title, reference: doc.referenceNo ?? '', link: `${this.config.APP_URL}/stamp` },
          });
        }
        return true;
      }

      // Locked against any later change, except staff adding the personal GovCA signatures they chose.
      const allowedChanges = doc.recipients.some((r) => r.role === 'SIGNER' && r.govcaRequestedAt) ? 2 : 1;
      // The three files are sealed side by side (each waits mostly on the timestamp service).
      const certificate = await certificatePdf(record);
      const [{ sealed: signed, certificateFingerprint, timestampedAt, durationMs: sealMs }, { sealed: cert }, { sealed: only }] = await Promise.all([
        this.sealer.seal(stamped, 'Signed by all parties with Ruliba Clays eSign', { allowedChanges }),
        this.sealer.seal(certificate, 'Certificate of completion issued by Ruliba Clays eSign'),
        this.sealer.seal(docOnly, 'Signed by all parties with Ruliba Clays eSign', { allowedChanges }),
      ]);
      const sha = sha256Hex(signed);
      const key = this.storage.newKey(`documents/${documentId}`);
      const { wrappedKey } = await this.storage.put(key, signed);
      const certKey = this.storage.newKey(`documents/${documentId}`);
      const certStored = await this.storage.put(certKey, cert);
      const onlyKey = this.storage.newKey(`documents/${documentId}`);
      const onlyStored = await this.storage.put(onlyKey, only);
      await tx.insert(documentFiles).values({
        documentId,
        kind: 'DOCUMENT_ONLY',
        storageKey: onlyKey,
        fileName: docOnlyName,
        mimeType: 'application/pdf',
        sizeBytes: only.length,
        sha256: sha256Hex(only),
        pageCount: docOnlyPages,
        wrappedKey: onlyStored.wrappedKey,
      });
      const [file] = await tx
        .insert(documentFiles)
        .values({
          documentId,
          kind: 'SEALED',
          storageKey: key,
          fileName: `${baseName} (signed).pdf`,
          mimeType: 'application/pdf',
          sizeBytes: signed.length,
          sha256: sha,
          pageCount: pages,
          wrappedKey,
        })
        .returning({ id: documentFiles.id });
      await tx.insert(documentFiles).values({
        documentId,
        kind: 'CERTIFICATE',
        storageKey: certKey,
        fileName: `${baseName} (certificate of completion).pdf`,
        mimeType: 'application/pdf',
        sizeBytes: cert.length,
        sha256: sha256Hex(cert),
        pageCount: null,
        wrappedKey: certStored.wrappedKey,
      });
      await tx.update(documents).set({ completedAt }).where(eq(documents.id, documentId));
      outbox.push(
        ...(await this.completeOrWait(tx, doc, { id: file.id, size: signed.length, sha }, {
          details: { signedFileSha256: sha, certificateSha256: sha256Hex(cert), documentOnlySha256: sha256Hex(only), preparedSha256: prepared.sha256, signers: signers.length, fieldsStamped: stamp.length, sealCertificate: certificateFingerprint, trustedTimestamp: timestampedAt?.toISOString() ?? null, lockedAgainstChanges: allowedChanges === 1 ? 'no changes allowed' : 'only further signatures allowed', sealMs },
        })),
      );
      return true;
    });
    for (const m of outbox) await this.email.enqueue(m);
    if (done) this.log.log(`Document ${documentId} completed`);
    return done;
  }

  /** Everyone involved, and the sender, receives the finished copy. */
  private completedMails(
    doc: { id: string; title: string; referenceNo: string | null; recipients: { email: string; fullName: string; userId: string | null }[]; sender: { id: string; fullName: string; email: string } },
    fileId: string,
    size: number,
    sha: string,
  ): OutgoingMail[] {
    const attach = size <= ATTACH_LIMIT ? [{ documentFileId: fileId }] : [];
    const everyone = [
      ...doc.recipients.map((r) => ({ email: r.email, name: r.fullName, userId: r.userId ?? undefined })),
      ...(doc.recipients.some((r) => r.email === doc.sender.email) ? [] : [{ email: doc.sender.email, name: doc.sender.fullName, userId: doc.sender.id }]),
    ];
    return everyone.map((p) => ({
      to: p.email,
      userId: p.userId,
      documentId: doc.id,
      template: 'document-completed' as const,
      subject: `Completed: ${doc.title}`,
      data: {
        name: p.name,
        title: doc.title,
        reference: doc.referenceNo ?? '',
        sha256: sha,
        attached: attach.length ? 'yes' : '',
        link: `${this.config.APP_URL}/documents/${doc.id}`,
      },
      attachments: attach,
    }));
  }

  /**
   * National level: applies Ruliba's GovCA certification to a document waiting for it (the signed copy
   * and the certificate of completion), then completes it and sends everyone the stamped copy.
   * The certification runs before the transaction (it calls RISA's services); the status is checked
   * again under a lock, so two people stamping at once cannot both complete it.
   */
  async applyGovcaStamp(documentId: string, govca: GovcaStamped, by: { id: string; email: string; name: string }, meta: RequestMeta): Promise<void> {
    const before = await this.db.query.documents.findFirst({ where: eq(documents.id, documentId), with: { files: true } });
    if (!before || before.status !== 'AWAITING_STAMP') throw new StampConflict('This document is not waiting for the national stamp.');
    const unsealed = before.files.find((f) => f.kind === 'SIGNED');
    const cert = before.files.find((f) => f.kind === 'CERTIFICATE');
    const only = before.files.find((f) => f.kind === 'DOCUMENT_ONLY'); // absent on documents finished before it existed
    if (!unsealed || !cert) throw new Error(`Document ${documentId} has no file to stamp`);
    const docBytes = await this.storage.get(unsealed.storageKey, unsealed.wrappedKey);
    const certBytes = await this.storage.get(cert.storageKey, cert.wrappedKey);
    if (sha256Hex(docBytes) !== unsealed.sha256 || sha256Hex(certBytes) !== cert.sha256) throw new Error(`Files of ${documentId} do not match their fingerprints`);

    const onlyBytes = only ? await this.storage.get(only.storageKey, only.wrappedKey) : null;
    if (only && onlyBytes && sha256Hex(onlyBytes) !== only.sha256) throw new Error(`Files of ${documentId} do not match their fingerprints`);
    // The files are certified side by side (each waits mostly on RISA's timestamp and revocation services).
    const [stampedDoc, stampedCert, onlyResult] = await Promise.all([
      govca.stamp(docBytes, 'document'),
      govca.stamp(certBytes, 'certificate'),
      onlyBytes ? govca.stamp(onlyBytes, 'document') : Promise.resolve(null),
    ]);
    if (!stampedDoc.certified || !stampedCert.certified || (onlyResult && !onlyResult.certified)) {
      throw new Error('GovCA applied an approval signature instead of a certification: the file was already signed');
    }
    const stampedOnly: Buffer | null = onlyResult?.document ?? null;

    const sealedKey = this.storage.newKey(`documents/${documentId}`);
    const sealedStored = await this.storage.put(sealedKey, stampedDoc.document);
    const certKey = this.storage.newKey(`documents/${documentId}`);
    const certStored = await this.storage.put(certKey, stampedCert.document);
    const sha = sha256Hex(stampedDoc.document);
    const certSha = sha256Hex(stampedCert.document);
    const onlyKey = stampedOnly ? this.storage.newKey(`documents/${documentId}`) : null;
    const onlyStored = stampedOnly && onlyKey ? await this.storage.put(onlyKey, stampedOnly) : null;

    const outbox: OutgoingMail[] = [];
    try {
      await this.db.transaction(async (tx) => {
        const locked = await tx.execute<{ status: string }>(sql`select status from documents where id = ${documentId} for update`);
        if (locked.rows[0]?.status !== 'AWAITING_STAMP') throw new StampConflict('Someone else stamped this document a moment ago.');
        const doc = (await tx.query.documents.findFirst({
          where: eq(documents.id, documentId),
          with: { recipients: { orderBy: [asc(recipients.stepOrder)] }, sender: { columns: { id: true, fullName: true, email: true } } },
        }))!;
        const [file] = await tx
          .insert(documentFiles)
          .values({ documentId, kind: 'SEALED', storageKey: sealedKey, fileName: unsealed.fileName, mimeType: 'application/pdf', sizeBytes: stampedDoc.document.length, sha256: sha, pageCount: unsealed.pageCount, wrappedKey: sealedStored.wrappedKey })
          .returning({ id: documentFiles.id });
        // The stamped certificate replaces the unstamped one (its fingerprint is kept in the audit entry).
        await tx.update(documentFiles).set({ storageKey: certKey, wrappedKey: certStored.wrappedKey, sizeBytes: stampedCert.document.length, sha256: certSha }).where(eq(documentFiles.id, cert.id));
        if (only && stampedOnly && onlyKey && onlyStored) {
          await tx.update(documentFiles).set({ storageKey: onlyKey, wrappedKey: onlyStored.wrappedKey, sizeBytes: stampedOnly.length, sha256: sha256Hex(stampedOnly) }).where(eq(documentFiles.id, only.id));
        }
        outbox.push(
          ...(await this.completeOrWait(tx, doc, { id: file.id, size: stampedDoc.document.length, sha }, {
            meta,
            actor: by,
            details: {
              level: 'GOVCA',
              signedFileSha256: sha,
              certificateSha256: certSha,
              ...(stampedOnly && only ? { documentOnlySha256: sha256Hex(stampedOnly), unstampedDocumentOnlySha256: only.sha256 } : {}),
              unstampedFileSha256: unsealed.sha256,
              unstampedCertificateSha256: cert.sha256,
              govcaCertificate: govca.certificateFingerprint,
              govcaHolder: govca.holder,
              padesLevel: stampedDoc.padesLevel,
              timestampSource: stampedDoc.timestampSource,
              trustedTimestamp: stampedDoc.signingTime,
              stampedBy: by.name,
              ...(stampedDoc.durationMs !== undefined ? { stampMs: stampedDoc.durationMs } : {}),
            },
          })),
        );
      });
    } catch (e) {
      await Promise.allSettled([this.storage.remove(sealedKey), this.storage.remove(certKey), ...(onlyKey ? [this.storage.remove(onlyKey)] : [])]);
      throw e;
    }
    for (const m of outbox) await this.email.enqueue(m);
    this.log.log(`Document ${documentId} stamped (GovCA)`);
  }

  /**
   * The signed copy is sealed (or stamped). If any staff signer chose to add a personal GovCA signature,
   * the document waits for them (AWAITING_SIGNATURES) and they are asked by email; otherwise it is
   * completed and everyone receives the copy. Returns the emails to send after the transaction.
   */
  private async completeOrWait(
    tx: Parameters<Parameters<Database['transaction']>[0]>[0],
    doc: Doc,
    file: { id: string; size: number; sha: string },
    entry: { meta?: RequestMeta; actor?: { id: string; email: string; name: string }; details: Record<string, unknown> },
  ): Promise<OutgoingMail[]> {
    const pending = doc.recipients.filter((r) => r.role === 'SIGNER' && r.govcaRequestedAt && !r.govcaSignedAt && !r.govcaWaivedAt);
    if (!pending.length) {
      await tx.update(documents).set({ status: 'COMPLETED' }).where(eq(documents.id, doc.id));
      await this.audit.record({ type: 'document.completed', meta: entry.meta, actor: entry.actor, documentId: doc.id, docSha256: file.sha, details: entry.details }, tx);
      return this.completedMails(doc, file.id, file.size, file.sha);
    }
    await tx.update(documents).set({ status: 'AWAITING_SIGNATURES' }).where(eq(documents.id, doc.id));
    await this.audit.record(
      { type: 'document.awaiting_govca_signatures', meta: entry.meta, actor: entry.actor, documentId: doc.id, docSha256: file.sha, details: { ...entry.details, waitingFor: pending.map((r) => r.fullName) } },
      tx,
    );
    return pending.map((r) => ({
      to: r.email,
      userId: r.userId ?? undefined,
      documentId: doc.id,
      template: 'govca-sign-request' as const,
      subject: `Add your GovCA digital signature: ${doc.title}`,
      data: { name: r.fullName, title: doc.title, reference: doc.referenceNo ?? '', link: `${this.config.APP_URL}/documents/${doc.id}` },
    }));
  }

  /**
   * Adds one signer's personal GovCA signature to the sealed copy. The document row is locked while the
   * signature is made, so two people signing at once each sign the latest file in turn.
   */
  async applyPersonalSignature(
    documentId: string,
    by: { id: string; email: string; name: string },
    sign: (pdf: Buffer) => Promise<GovcaStampResult>,
    certificate: { fingerprint: string; holder: string },
    meta: RequestMeta,
  ): Promise<{ completed: boolean }> {
    const outbox: OutgoingMail[] = [];
    const oldKeys: string[] = [];
    const newKeys: string[] = [];
    let completed = false;
    try {
      await this.db.transaction(async (tx) => {
        const locked = await tx.execute<{ status: string }>(sql`select status from documents where id = ${documentId} for update`);
        if (locked.rows[0]?.status !== 'AWAITING_SIGNATURES') throw new StampConflict('This document is not waiting for GovCA digital signatures.');
        const doc = (await this.loadDoc(tx, documentId))!;
        const me = doc.recipients.find((r) => r.role === 'SIGNER' && r.userId === by.id && r.govcaRequestedAt && !r.govcaSignedAt && !r.govcaWaivedAt);
        if (!me) throw new StampConflict('Your GovCA digital signature is not expected on this document (already added, or no longer needed).');
        const sealed = doc.files.find((f) => f.kind === 'SEALED');
        if (!sealed) throw new Error(`Document ${documentId} has no sealed copy`);
        const pdf = await this.storage.get(sealed.storageKey, sealed.wrappedKey);
        if (sha256Hex(pdf) !== sealed.sha256) throw new Error(`Sealed copy of ${documentId} does not match its fingerprint`);

        // The document-only copy carries the same signature (absent on documents finished before it
        // existed); both are signed side by side.
        const only = doc.files.find((f) => f.kind === 'DOCUMENT_ONLY');
        const onlyPdf = only ? await this.storage.get(only.storageKey, only.wrappedKey) : null;
        if (only && onlyPdf && sha256Hex(onlyPdf) !== only.sha256) throw new Error(`Document-only copy of ${documentId} does not match its fingerprint`);
        const [result, signedOnly] = await Promise.all([sign(pdf), onlyPdf ? sign(onlyPdf) : Promise.resolve(null)]);
        const sha = sha256Hex(result.document);
        const newKey = this.storage.newKey(`documents/${documentId}`);
        newKeys.push(newKey);
        const stored = await this.storage.put(newKey, result.document);
        oldKeys.push(sealed.storageKey);
        await tx.update(documentFiles).set({ storageKey: newKey, wrappedKey: stored.wrappedKey, sizeBytes: result.document.length, sha256: sha }).where(eq(documentFiles.id, sealed.id));
        let onlySha: string | null = null;
        if (only && signedOnly) {
          onlySha = sha256Hex(signedOnly.document);
          const onlyKey = this.storage.newKey(`documents/${documentId}`);
          newKeys.push(onlyKey);
          const onlyStored = await this.storage.put(onlyKey, signedOnly.document);
          oldKeys.push(only.storageKey);
          await tx.update(documentFiles).set({ storageKey: onlyKey, wrappedKey: onlyStored.wrappedKey, sizeBytes: signedOnly.document.length, sha256: onlySha }).where(eq(documentFiles.id, only.id));
        }
        const now = new Date();
        await tx.update(recipients).set({ govcaSignedAt: now }).where(eq(recipients.id, me.id));
        me.govcaSignedAt = now;
        await this.audit.record(
          {
            type: 'recipient.govca_signed',
            meta,
            actor: by,
            documentId,
            recipientId: me.id,
            docSha256: sha,
            details: { previousFileSha256: sealed.sha256, signedFileSha256: sha, ...(onlySha ? { documentOnlySha256: onlySha } : {}), certificate: certificate.fingerprint, holder: certificate.holder, padesLevel: result.padesLevel, timestampSource: result.timestampSource, trustedTimestamp: result.signingTime, ...(result.durationMs !== undefined ? { signMs: result.durationMs } : {}) },
          },
          tx,
        );
        const mails = await this.completeOrWait(tx, doc, { id: sealed.id, size: result.document.length, sha }, { meta, actor: by, details: { signedFileSha256: sha, personalGovcaSignatures: this.govcaSummary(doc) } });
        completed = mails.some((m) => m.template === 'document-completed');
        outbox.push(...mails.filter((m) => m.template === 'document-completed'));
      });
    } catch (e) {
      for (const k of newKeys) await this.storage.remove(k).catch(() => undefined);
      throw e;
    }
    for (const k of oldKeys) await this.storage.remove(k).catch(() => undefined); // the earlier versions are superseded
    for (const m of outbox) await this.email.enqueue(m);
    return { completed };
  }

  /** The sender or an administrator completes the document without one signer's GovCA signature. */
  async waivePersonalSignature(documentId: string, recipientId: string, by: { id: string; email: string; name: string; roles: string[] }, meta: RequestMeta) {
    const outbox: OutgoingMail[] = [];
    await this.db.transaction(async (tx) => {
      const locked = await tx.execute<{ status: string }>(sql`select status from documents where id = ${documentId} for update`);
      if (locked.rows[0]?.status !== 'AWAITING_SIGNATURES') throw new StampConflict('This document is not waiting for GovCA digital signatures.');
      const doc = (await this.loadDoc(tx, documentId))!;
      if (doc.senderId !== by.id && !by.roles.includes('ADMIN')) throw new WaiveForbidden();
      const r = doc.recipients.find((x) => x.id === recipientId && x.govcaRequestedAt && !x.govcaSignedAt && !x.govcaWaivedAt);
      if (!r) throw new StampConflict('That GovCA signature is no longer awaited.');
      const now = new Date();
      await tx.update(recipients).set({ govcaWaivedAt: now }).where(eq(recipients.id, r.id));
      r.govcaWaivedAt = now;
      await this.audit.record({ type: 'recipient.govca_waived', meta, actor: by, documentId, recipientId: r.id, details: { signer: r.fullName } }, tx);
      const sealed = doc.files.find((f) => f.kind === 'SEALED')!;
      const mails = await this.completeOrWait(tx, doc, { id: sealed.id, size: sealed.sizeBytes, sha: sealed.sha256 }, { meta, actor: by, details: { signedFileSha256: sealed.sha256, personalGovcaSignatures: this.govcaSummary(doc) } });
      outbox.push(...mails.filter((m) => m.template === 'document-completed'));
    });
    for (const m of outbox) await this.email.enqueue(m);
  }

  private govcaSummary(doc: Doc) {
    return doc.recipients
      .filter((r) => r.govcaRequestedAt)
      .map((r) => ({ signer: r.fullName, added: !!r.govcaSignedAt, completedWithout: !!r.govcaWaivedAt }));
  }

  private loadDoc(tx: Parameters<Parameters<Database['transaction']>[0]>[0], documentId: string) {
    return tx.query.documents.findFirst({
      where: eq(documents.id, documentId),
      with: { recipients: { orderBy: [asc(recipients.stepOrder)] }, files: true, sender: { columns: { id: true, fullName: true, email: true } } },
    });
  }

  /** Documents where everyone has signed but no signed copy was made (e.g. the server stopped mid-way). */
  async repairPending(): Promise<number> {
    const stuck = await this.db.execute<{ id: string }>(sql`
      select d.id from documents d
      where d.status = 'IN_PROGRESS'
        and exists (select 1 from recipients r where r.document_id = d.id and r.role = 'SIGNER')
        and not exists (select 1 from recipients r where r.document_id = d.id and r.role = 'SIGNER' and r.status <> 'COMPLETED')`);
    let n = 0;
    for (const { id } of stuck.rows) if (await this.finalize(id)) n++;
    return n;
  }
}

/** The document is no longer waiting for the national stamp (already stamped, or never was). */
export class StampConflict extends Error {}

/** Only the sender or an administrator may complete a document without someone's GovCA signature. */
export class WaiveForbidden extends Error {}

type Doc = {
  id: string;
  title: string;
  referenceNo: string | null;
  senderId: string;
  recipients: { id: string; role: string; email: string; fullName: string; userId: string | null; govcaRequestedAt: Date | null; govcaSignedAt: Date | null; govcaWaivedAt: Date | null }[];
  sender: { id: string; fullName: string; email: string };
};
