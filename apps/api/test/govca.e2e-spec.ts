import { INestApplication } from '@nestjs/common';
import { PDFDocument } from 'pdf-lib';
import QRCode from 'qrcode';
import request from 'supertest';
import { EmailService } from '../src/email/email.service';
import { GovcaError, GovcaSdk } from '../src/govca/govca-sdk';
import { GovcaService } from '../src/govca/govca.service';
import { makeCertificate } from '../src/pdf/seal.service';
import { activateAndSignIn, createApp, resetDatabase, signInFirstAdmin } from './helpers';

type Bearer = { authorization: string };
const png = async (text: string) => `data:image/png;base64,${(await QRCode.toBuffer(text, { width: 120 })).toString('base64')}`;
const PASSWORD = 'Organisation-PFX-password';

/**
 * A stand-in for RISA's SDK (it accepts only real GovCA certificates). The "PFX" here is just a
 * certificate's DER bytes, prefixed with "IND:" for an individual certificate.
 */
function fakeSdk() {
  const calls = { certify: [] as { what: string; size: number }[], sign: [] as string[], authenticate: 0 };
  /** Set to make GovCA report every certificate as revoked (as if RISA withdrew it after registration). */
  const state = { revoked: false, signFails: false };
  const der = (pfx: Buffer) => (['IND:', 'REV:', 'OTH:'].includes(pfx.subarray(0, 4).toString()) ? pfx.subarray(4) : pfx);
  const open = (pfx: Buffer, password: string) => {
    if (password !== PASSWORD) throw new GovcaError('WRONG_PASSWORD', 'wrong password');
    return der(pfx);
  };
  const info = (pfx: Buffer) => ({
    subject: 'CN=Ruliba Clays Ltd',
    commonName: pfx.subarray(0, 4).toString() === 'IND:' ? 'Sam Sender' : pfx.subarray(0, 4).toString() === 'OTH:' ? 'Jane Doe' : 'Ruliba Clays Ltd',
    issuer: 'CN=GovCA Issuing CA',
    serialNumber: '01',
    email: 'it@ruliba.com',
    notBefore: '2026-01-01T00:00:00Z',
    notAfter: '2028-01-01T00:00:00Z',
    individual: ['IND:', 'OTH:'].includes(pfx.subarray(0, 4).toString()),
    currentlyValid: true,
  });
  const sdk: GovcaSdk = {
    version: async () => ({ engine: '1.1.2-test', runtime: 'node' }),
    certificateDer: (pfx, password) => open(pfx, password),
    inspect: async (pfx, password) => (open(pfx, password), info(pfx)),
    check: async (pfx, password) => {
      open(pfx, password);
      const revoked = pfx.subarray(0, 4).toString() === 'REV:';
      return { verdict: revoked ? 'REVOKED' : 'VALID', valid: !revoked, detail: null, certificate: info(pfx) };
    },
    certify: async (document, pfx, password, signerId) => {
      open(pfx, password);
      calls.certify.push({ what: signerId.split(':')[1], size: document.length });
      // Marks the file so the test can tell a stamped copy from the unstamped one.
      return { document: Buffer.concat([document, Buffer.from('\n%GovCA-certified\n')]), certified: true, padesLevel: 'B-LT', signingTime: new Date().toISOString(), timestampSource: 'TSA' };
    },
    sign: async (document, pfx, password, signerId) => {
      if (state.signFails) throw new GovcaError('TSA_UNAVAILABLE', 'busy');
      open(pfx, password);
      calls.sign.push(signerId);
      return { document: Buffer.concat([document, Buffer.from(`\n%GovCA-signed ${info(pfx).commonName}\n`)]), certified: false, padesLevel: 'B-LT', signingTime: new Date().toISOString(), timestampSource: 'TSA' };
    },
    authenticate: async (pfx, password) => {
      calls.authenticate++;
      if (password !== PASSWORD) return { status: 'WRONG_PASSWORD', message: 'The password does not open the certificate.', verdict: null };
      const revoked = state.revoked || pfx.subarray(0, 4).toString() === 'REV:';
      return revoked ? { status: 'DENIED', message: 'Certificate rejected.', verdict: 'REVOKED' } : { status: 'AUTHENTICATED', message: 'Authentication successful.', verdict: 'VALID' };
    },
    verify: async () => ({ allValid: true, documentTrusted: true, containsCertification: true, message: 'The document is signed and all signatures are valid and trusted.', signatures: [] }),
    timestamp: async () => {
      throw new GovcaError('TSA_UNAVAILABLE', 'not used here');
    },
  };
  return { sdk, calls, state };
}

async function samplePdf() {
  const pdf = await PDFDocument.create();
  pdf.addPage([595, 842]).drawText('Sales contract', { x: 60, y: 760, size: 16 });
  return Buffer.from(await pdf.save());
}

const asBuffer = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const c: Buffer[] = [];
    res.on('data', (d: Buffer) => c.push(d));
    res.on('end', () => cb(null, Buffer.concat(c)));
  });

describe('National level (GovCA) stamp', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let admin: Bearer;
  let sender: Bearer;
  let fake: ReturnType<typeof fakeSdk>;
  let frmId: string;
  let outbox: EmailService['testOutbox'];
  const orgCert = makeCertificate({ commonName: 'Ruliba Clays Ltd', years: 2, isCa: false });
  const orgPfx = Buffer.from(orgCert.certPem.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64');

  beforeAll(async () => {
    await resetDatabase();
    app = await createApp();
    http = request(app.getHttpServer());
    fake = fakeSdk();
    app.get(GovcaService).useSdk(fake.sdk);
    outbox = app.get(EmailService).testOutbox;
    admin = { authorization: `Bearer ${(await signInFirstAdmin(app)).token}` };
    const dept = (await http.get('/api/departments').set(admin)).body.find((d: { code: string }) => d.code === 'PRO').id;
    await http.post('/api/users').set(admin).send({ email: 'sam@ruliba.com', fullName: 'Sam Sender', roles: ['SENDER', 'SIGNER'], departmentId: dept }).expect(201);
    sender = { authorization: `Bearer ${(await activateAndSignIn(app, 'sam@ruliba.com')).body.accessToken}` };
    frmId = (await http.get('/api/document-types').set(admin)).body.find((t: { code: string }) => t.code === 'FRM').id;
  });
  afterAll(async () => app.close());

  async function draft(title: string) {
    const created = await http.post('/api/documents').set(sender).field('title', title).field('documentTypeId', frmId).attach('file', await samplePdf(), 'c.pdf').expect(201);
    const id = created.body.id as string;
    const r = await http.put(`/api/documents/${id}/recipients`).set(sender).send({ routingMode: 'PARALLEL', recipients: [{ role: 'SIGNER', fullName: 'Sam Sender', email: 'sam@ruliba.com' }] }).expect(200);
    await http.put(`/api/documents/${id}/fields`).set(sender).send({ fields: [{ recipientId: r.body.recipients[0].id, type: 'SIGNATURE', page: 1, x: 0.1, y: 0.7, width: 0.3, height: 0.06 }] }).expect(200);
    return id;
  }

  async function signAll(id: string, govca = false, who: Bearer = sender, password = PASSWORD) {
    const s = await http.post(`/api/documents/${id}/sign-session`).set(who).expect(200);
    const sign = { authorization: `Bearer ${s.body.signToken}` };
    const view = await http.get('/api/sign/session').set(sign).expect(200);
    await http.post('/api/sign/session/consent').set(sign).send({ version: view.body.consent.version }).expect(200);
    const done = await http.post('/api/sign/session/complete').set(sign).send({ values: [{ fieldId: view.body.fields[0].id, image: await png('Sam'), method: 'DRAWN' }], govca, ...(govca ? { govcaPassword: password } : {}) });
    return { ...done.body, status: done.status, govcaAvailable: view.body.govcaAvailable, view: view.body };
  }

  it('is off until an organisation certificate is added and it is switched on', async () => {
    expect((await http.get('/api/govca/status').set(sender).expect(200)).body).toEqual({ enabled: false, personalRequired: false });
    const st = (await http.get('/api/govca/status').set(admin).expect(200)).body;
    expect(st).toMatchObject({ enabled: false, certificate: null, software: { installed: true, version: '1.1.2-test' } });
    const id = await draft('Too early');
    const res = await http.post(`/api/documents/${id}/send`).set(sender).send({ signatureLevel: 'GOVCA' }).expect(400);
    expect(res.body.message).toMatch(/not switched on/);
    await http.put('/api/govca/enabled').set(admin).send({ enabled: true }).expect(400);
  });

  it('adds only an organisation certificate that opens with its password; the password is not kept', async () => {
    const upload = (file: Buffer, password: string, who: Bearer = admin) => http.put('/api/govca/certificate').set(who).field('password', password).attach('file', file, 'ruliba.pfx');
    await upload(orgPfx, PASSWORD, sender).expect(403);
    expect((await upload(orgPfx, 'wrong').expect(400)).body.message).toMatch(/password does not open/);
    const individual = Buffer.concat([Buffer.from('IND:'), orgPfx]);
    expect((await upload(individual, PASSWORD).expect(422)).body.message).toMatch(/individual certificate/);
    // RISA: a revoked certificate is refused with a clear message, and the refusal is in the audit log
    const revoked = Buffer.concat([Buffer.from('REV:'), orgPfx]);
    expect((await upload(revoked, PASSWORD).expect(422)).body.message).toBe('This certificate has been revoked and can no longer be used. Contact RISA (pki@risa.gov.rw).');
    const refusals = await http.get('/api/audit/events?type=govca.certificate_refused').set(admin).expect(200);
    expect(JSON.stringify(refusals.body)).toContain('REVOKED');
    const ok = (await upload(orgPfx, PASSWORD).expect(200)).body;
    expect(ok.certificate).toMatchObject({ holderName: 'Ruliba Clays Ltd', addedBy: 'Test Admin', expired: false });
    expect(ok.enabled).toBe(false);
    // Stored encrypted; the password appears nowhere in the database
    const { createDb } = await import('../src/db/db');
    const { sql } = await import('drizzle-orm');
    const { pool, db } = createDb(process.env.DATABASE_URL!, 1);
    const dump = await db.execute(sql`select row_to_json(t)::text j from signing_certificates t union all select row_to_json(t)::text from settings t union all select row_to_json(t)::text from audit_events t`);
    await pool.end();
    expect(dump.rows.some((r) => String(r.j).includes(PASSWORD))).toBe(false);
    await http.put('/api/govca/enabled').set(admin).send({ enabled: true }).expect(200);
    expect((await http.get('/api/govca/status').set(sender).expect(200)).body).toEqual({ enabled: true, personalRequired: false });
  });

  it('holds a national-level document after the last signature until an administrator stamps it', async () => {
    const id = await draft('Supply contract (GovCA)');
    await http.post(`/api/documents/${id}/send`).set(sender).send({ signatureLevel: 'GOVCA' }).expect(200);
    const done = await signAll(id);
    expect(done.status).toBe(200);
    expect(done.documentCompleted).toBe(true);

    const waiting = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
    expect(waiting).toMatchObject({ status: 'AWAITING_STAMP', signatureLevel: 'GOVCA' });
    expect(waiting.files.map((f: { kind: string }) => f.kind).sort()).toEqual(['CERTIFICATE', 'DOCUMENT_ONLY', 'ORIGINAL', 'SIGNED']);
    // Nobody gets the unstamped copy, or a "completed" email, yet
    expect((await http.get(`/api/documents/${id}/files/signed`).set(sender).expect(409)).body.message).toMatch(/waiting for the national stamp/);
    await http.get(`/api/documents/${id}/files/certificate`).set(sender).expect(409);
    await http.get(`/api/documents/${id}/files/document`).set(sender).expect(409);
    expect(outbox.some((m) => m.template === 'document-completed' && m.data.link?.endsWith(id))).toBe(false);
    expect(outbox.some((m) => m.template === 'stamp-waiting' && m.data.title === 'Supply contract (GovCA)' && m.to === 'admin@ruliba.com')).toBe(true);
    expect((await http.get('/api/govca/waiting').set(admin).expect(200)).body.map((d: { id: string }) => d.id)).toContain(id);
    await http.get('/api/govca/waiting').set(sender).expect(403);

    // A wrong password stamps nothing
    await http.post('/api/govca/stamp').set(admin).send({ documentIds: [id], password: 'nope' }).expect(400);
    expect(fake.calls.certify).toHaveLength(0);
    await http.post('/api/govca/stamp').set(sender).send({ documentIds: [id], password: PASSWORD }).expect(403);

    const stamped = (await http.post('/api/govca/stamp').set(admin).send({ documentIds: [id], password: PASSWORD }).expect(200)).body;
    expect(stamped).toMatchObject({ stamped: 1, results: [{ id, stamped: true }] });
    expect(fake.calls.certify.map((c) => c.what)).toEqual(['document', 'certificate', 'document']);

    const after = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
    expect(after.status).toBe('COMPLETED');
    const signedPdf = (await asBuffer(http.get(`/api/documents/${id}/files/signed`).set(sender)).expect(200)).body as Buffer;
    expect(signedPdf.toString('latin1')).toContain('%GovCA-certified');
    const cert = (await asBuffer(http.get(`/api/documents/${id}/files/certificate`).set(sender)).expect(200)).body as Buffer;
    expect(cert.toString('latin1')).toContain('%GovCA-certified');
    const only = (await asBuffer(http.get(`/api/documents/${id}/files/document`).set(sender)).expect(200)).body as Buffer;
    expect(only.toString('latin1')).toContain('%GovCA-certified');
    // The certificate of completion says which certification the file carries
    const completed = after.events.find((e: { type: string }) => e.type === 'document.completed');
    expect(completed.details).toMatchObject({ level: 'GOVCA', govcaHolder: 'Ruliba Clays Ltd', padesLevel: 'B-LT', stampedBy: 'Test Admin' });
    expect(outbox.filter((m) => m.template === 'document-completed' && m.data.link?.endsWith(id)).length).toBeGreaterThan(0);

    // Stamping again is refused for that document, without touching it
    const again = (await http.post('/api/govca/stamp').set(admin).send({ documentIds: [id], password: PASSWORD }).expect(200)).body;
    expect(again).toMatchObject({ stamped: 0, results: [{ id, stamped: false }] });
    expect(fake.calls.certify).toHaveLength(3);
  });

  it('keeps platform-level documents on the Ruliba seal', async () => {
    const id = await draft('Leave form');
    await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200);
    await signAll(id);
    const doc = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
    expect(doc).toMatchObject({ status: 'COMPLETED', signatureLevel: 'PLATFORM' });
    expect(doc.files.map((f: { kind: string }) => f.kind)).toContain('SEALED');
    // The GovCA certificate never becomes the platform seal
    const certs = (await http.get('/api/signing/certificates').set(admin).expect(200)).body as { kind: string; level: string; holderName: string }[];
    expect(certs.filter((c) => c.kind === 'ORGANIZATION_SEAL' && c.level === 'PLATFORM').map((c) => c.holderName)).toEqual(['Ruliba Clays Ltd - Document Seal']);
    expect(fake.calls.certify).toHaveLength(3);
  });

  describe('personal GovCA signatures (each staff signer chooses)', () => {
    const personal = makeCertificate({ commonName: 'Sam Sender', years: 2, isCa: false });
    const personalPfx = Buffer.concat([Buffer.from('IND:'), Buffer.from(personal.certPem.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64')]);
    const upload = (file: Buffer, password: string) => http.put('/api/govca/my-certificate').set(sender).field('password', password).attach('file', file, 'me.pfx');

    it('cannot be chosen without a registered certificate', async () => {
      const id = await draft('No certificate yet');
      await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200);
      const r = await signAll(id, true);
      expect(r.govcaAvailable).toBe(false);
      expect(r.status).toBe(400);
      expect(r.message).toMatch(/Add your GovCA certificate first/);
    });

    it('registers only the person\'s own individual certificate', async () => {
      expect((await upload(orgPfx, PASSWORD).expect(422)).body.message).toMatch(/organisation certificate/);
      await upload(personalPfx, 'wrong').expect(400);
      // RISA's registration without VID: someone else's certificate is refused, and the refusal is kept
      const someoneElse = Buffer.concat([Buffer.from('OTH:'), personalPfx.subarray(4)]);
      const refused = await upload(someoneElse, PASSWORD).expect(422);
      expect(refused.body).toMatchObject({ code: 'NOT_THE_HOLDER' });
      expect(refused.body.message).toMatch(/belongs to Jane Doe, not to you \(Sam Sender\)/);
      const audit = await http.get('/api/audit/events?type=govca.certificate_refused').set(admin).expect(200);
      expect(JSON.stringify(audit.body)).toContain('NOT_THE_HOLDER');
      const ok = (await upload(personalPfx, PASSWORD).expect(200)).body;
      expect(ok.certificate).toMatchObject({ holderName: 'Sam Sender', expired: false }); // the stand-in names IND: certificates Sam Sender, OTH: ones Jane Doe
      // Removing it and adding the same file again works (the earlier record is reused, not duplicated)
      await http.delete('/api/govca/my-certificate').set(sender).expect(200);
      expect((await upload(personalPfx, PASSWORD).expect(200)).body.certificate).toMatchObject({ holderName: 'Sam Sender', expired: false });
      // An unexpected failure inside GovCA's check shows a readable message, not "Internal server error"
      const check = fake.sdk.check;
      fake.sdk.check = async () => {
        throw new TypeError('fetch failed');
      };
      try {
        const res = await upload(personalPfx, PASSWORD).expect(422);
        expect(res.body.message).toMatch(/GovCA's check could not be completed \(fetch failed\)/);
      } finally {
        fake.sdk.check = check;
      }
    });

    it('a signer chooses "My GovCA certificate" at signing: the password is checked then, and the GovCA signature is added at once', async () => {
      const id = await draft('Signed with my certificate');
      await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200);
      const wrong = await signAll(id, true, sender, 'wrong');
      expect(wrong.status).toBe(400);
      expect(wrong.view).toMatchObject({ govcaOffered: true, govcaCertificate: { holderName: 'Sam Sender' } });
      const r = await signAll(id, true);
      expect(r).toMatchObject({ status: 200, documentCompleted: true, govcaSigned: true });
      const after = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
      expect(after.status).toBe('COMPLETED');
      expect(after.recipients[0].govcaSignedAt).toBeTruthy();
    });

    it('if the GovCA signature cannot be added at once, the signer adds it from the document; then the document completes', async () => {
      const id = await draft('Contract with personal GovCA');
      await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200); // platform level
      const signedBefore = fake.calls.sign.length;
      fake.state.signFails = true;
      const r = await signAll(id, true).finally(() => (fake.state.signFails = false));
      expect(r.govcaAvailable).toBe(true);
      expect(r.govcaSigned).toBe(false);

      const waiting = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
      expect(waiting.status).toBe('AWAITING_SIGNATURES');
      expect(waiting.recipients[0].govcaRequestedAt).toBeTruthy();
      await http.get(`/api/documents/${id}/files/signed`).set(sender).expect(409);
      expect(outbox.some((m) => m.template === 'govca-sign-request' && m.data.title === 'Contract with personal GovCA')).toBe(true);
      expect(outbox.some((m) => m.template === 'document-completed' && m.data.link?.endsWith(id))).toBe(false);

      await http.post(`/api/govca/documents/${id}/sign`).set(sender).send({ password: 'wrong' }).expect(400);
      expect(fake.calls.sign).toHaveLength(signedBefore);
      await http.post(`/api/govca/documents/${id}/sign`).set(admin).send({ password: PASSWORD }).expect(400); // admin has no personal certificate
      const signed = (await http.post(`/api/govca/documents/${id}/sign`).set(sender).send({ password: PASSWORD }).expect(200)).body;
      expect(signed).toEqual({ completed: true });

      const after = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
      expect(after.status).toBe('COMPLETED');
      expect(after.recipients[0].govcaSignedAt).toBeTruthy();
      const pdf = (await asBuffer(http.get(`/api/documents/${id}/files/signed`).set(sender)).expect(200)).body as Buffer;
      expect(pdf.toString('latin1')).toContain('%GovCA-signed Sam Sender');
      // The document-only copy carries the same signature
      const only = (await asBuffer(http.get(`/api/documents/${id}/files/document`).set(sender)).expect(200)).body as Buffer;
      expect(only.toString('latin1')).toContain('%GovCA-signed Sam Sender');
      expect(outbox.some((m) => m.template === 'document-completed' && m.data.link?.endsWith(id))).toBe(true);
      expect(after.events.some((e: { type: string }) => e.type === 'recipient.govca_signed')).toBe(true);
      // Once added, it cannot be added again
      await http.post(`/api/govca/documents/${id}/sign`).set(sender).send({ password: PASSWORD }).expect(409);
    });

    it('a signer who does not choose GovCA signs exactly as before', async () => {
      const id = await draft('Plain contract');
      await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200);
      await signAll(id, false);
      expect((await http.get(`/api/documents/${id}`).set(sender).expect(200)).body.status).toBe('COMPLETED');
    });

    it('the sender can complete the document without a GovCA signature that has not come', async () => {
      const id = await draft('Waiting too long');
      await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200);
      fake.state.signFails = true;
      await signAll(id, true).finally(() => (fake.state.signFails = false));
      const doc = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
      expect(doc.status).toBe('AWAITING_SIGNATURES');
      const rid = doc.recipients[0].id;
      await http.post(`/api/govca/documents/${id}/recipients/${rid}/complete-without`).set(sender).expect(200);
      const after = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
      expect(after.status).toBe('COMPLETED');
      expect(after.recipients[0].govcaWaivedAt).toBeTruthy();
      expect(after.events.some((e: { type: string }) => e.type === 'recipient.govca_waived')).toBe(true);
      await http.post(`/api/govca/documents/${id}/recipients/${rid}/complete-without`).set(sender).expect(409);
    });

    describe('when an administrator requires staff to sign with their certificate', () => {
      /** Signs the only field, sending `extra` (e.g. the certificate password) with "Finish signing". */
      async function signWith(id: string, extra: Record<string, unknown>) {
        const s = await http.post(`/api/documents/${id}/sign-session`).set(sender).expect(200);
        const sign = { authorization: `Bearer ${s.body.signToken}` };
        const view = await http.get('/api/sign/session').set(sign).expect(200);
        if (!view.body.recipient.consentAt) await http.post('/api/sign/session/consent').set(sign).send({ version: view.body.consent.version }).expect(200);
        const done = await http.post('/api/sign/session/complete').set(sign).send({ values: [{ fieldId: view.body.fields[0].id, image: await png('Sam'), method: 'DRAWN' }], ...extra });
        return { body: done.body, status: done.status, view: view.body };
      }

      it('only an administrator switches it on', async () => {
        await http.put('/api/govca/personal-required').set(sender).send({ required: true }).expect(403);
        const st = (await http.put('/api/govca/personal-required').set(admin).send({ required: true }).expect(200)).body;
        expect(st.personalRequired).toBe(true);
        expect((await http.get('/api/govca/status').set(sender).expect(200)).body.personalRequired).toBe(true);
      });

      it('asks for the certificate password at signing, checks it with GovCA, and adds the GovCA signature at once', async () => {
        const id = await draft('Required certificate');
        await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200);
        const none = await signWith(id, {});
        expect(none.view.govcaRequired).toBe(true);
        expect(none.status).toBe(400);
        expect(none.body.code).toBe('GOVCA_PASSWORD_REQUIRED');
        const wrong = await signWith(id, { govcaPassword: 'wrong' });
        expect(wrong.status).toBe(400);
        expect(wrong.body.message).toMatch(/password does not open/);
        expect((await http.get(`/api/documents/${id}`).set(sender).expect(200)).body.recipients[0].status).not.toBe('COMPLETED');

        const ok = await signWith(id, { govcaPassword: PASSWORD });
        expect(ok.status).toBe(200);
        expect(ok.body).toMatchObject({ done: true, documentCompleted: true, govcaSigned: true });
        const after = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
        expect(after.status).toBe('COMPLETED');
        expect(after.recipients[0].govcaSignedAt).toBeTruthy();
        const signedEvent = after.events.find((e: { type: string }) => e.type === 'recipient.signed');
        expect(signedEvent.details).toMatchObject({ govcaRequired: true, govcaCertificateConfirmed: expect.any(String) });
        const pdf = (await asBuffer(http.get(`/api/documents/${id}/files/signed`).set(sender)).expect(200)).body as Buffer;
        expect(pdf.toString('latin1')).toContain('%GovCA-signed Sam Sender');
      });

      it('a staff signer without a certificate cannot sign until the sender lets them, with a reason', async () => {
        await http.delete('/api/govca/my-certificate').set(sender).expect(200);
        const id = await draft('No certificate, required');
        await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200);
        const blocked = await signWith(id, { govcaPassword: PASSWORD });
        expect(blocked.status).toBe(422);
        expect(blocked.body.code).toBe('GOVCA_CERTIFICATE_REQUIRED');

        const rid = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body.recipients[0].id;
        await http.post(`/api/govca/documents/${id}/recipients/${rid}/exempt`).set(sender).send({ reason: 'no' }).expect(400);
        await http.post(`/api/govca/documents/${id}/recipients/${rid}/exempt`).set(sender).send({ reason: 'Certificate not yet issued by RISA' }).expect(200);
        const ok = await signWith(id, {});
        expect(ok.view.govcaRequired).toBe(false);
        expect(ok.status).toBe(200);
        const after = (await http.get(`/api/documents/${id}`).set(sender).expect(200)).body;
        expect(after.status).toBe('COMPLETED');
        const exempted = after.events.find((e: { type: string }) => e.type === 'govca.signer_exempted');
        expect(exempted.details).toMatchObject({ reason: 'Certificate not yet issued by RISA' });
        await http.post(`/api/govca/documents/${id}/recipients/${rid}/exempt`).set(sender).send({ reason: 'Too late now' }).expect(409);
      });

      it('switched off, signing is as before', async () => {
        await http.put('/api/govca/personal-required').set(admin).send({ required: false }).expect(200);
        const id = await draft('Not required any more');
        await http.post(`/api/documents/${id}/send`).set(sender).send({}).expect(200);
        const ok = await signWith(id, {});
        expect(ok.status).toBe(200);
        expect(ok.view.govcaRequired).toBe(false);
      });
    });
  });

  it("authenticates the holder with RISA before stamping: a certificate GovCA no longer accepts stops it", async () => {
    const before = { certify: fake.calls.certify.length, auth: fake.calls.authenticate };
    fake.state.revoked = true;
    try {
      const res = await http.post('/api/govca/stamp').set(admin).send({ documentIds: ['00000000-0000-4000-8000-000000000001'], password: PASSWORD }).expect(422);
      expect(res.body.message).toBe('This certificate has been revoked and can no longer be used. Contact RISA (pki@risa.gov.rw).');
    } finally {
      fake.state.revoked = false;
    }
    expect(fake.calls.authenticate).toBe(before.auth + 1);
    expect(fake.calls.certify.length).toBe(before.certify); // nothing was stamped
    const refusals = await http.get('/api/audit/events?type=govca.certificate_refused').set(admin).expect(200);
    expect(refusals.body.some((e: { details: { certificate: string; reason: string } }) => e.details.certificate === 'organisation' && e.details.reason === 'REVOKED')).toBe(true);
  });

  it('emails administrators 30, 7 and 1 days before the organisation certificate expires, once each', async () => {
    const { createDb } = await import('../src/db/db');
    const { sql } = await import('drizzle-orm');
    const { JobsService } = await import('../src/documents/jobs.service');
    const jobs = app.get(JobsService);
    const { pool, db } = createDb(process.env.DATABASE_URL!, 1);
    const expireIn = (days: number) => db.execute(sql`update signing_certificates set not_after = now() + make_interval(secs => ${days * 86400 - 60}) where kind = 'ORGANIZATION_SEAL' and level = 'GOVCA' and revoked_at is null`);
    const notices = () => outbox.filter((m) => m.template === 'certificate-expiring');
    try {
      await expireIn(400);
      expect(await jobs.remindExpiringCertificates()).toBe(0);
      await expireIn(25);
      expect(await jobs.remindExpiringCertificates()).toBe(1);
      expect(notices().at(-1)).toMatchObject({ to: 'admin@ruliba.com', data: expect.objectContaining({ days: '25', holder: 'Ruliba Clays Ltd', organisation: 'yes' }) });
      expect(await jobs.remindExpiringCertificates()).toBe(0); // the 30-day notice goes once
      await expireIn(6);
      expect(await jobs.remindExpiringCertificates()).toBe(1);
      expect(notices().at(-1)?.subject).toBe('GovCA certificate expires in 6 days: Ruliba Clays Ltd');
      expect(await jobs.remindExpiringCertificates()).toBe(0);
    } finally {
      await expireIn(400);
      await pool.end();
    }
  });
});
