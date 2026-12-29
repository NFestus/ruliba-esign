import { constants, createHash, verify as verifySignature, X509Certificate } from 'node:crypto';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFRef } from 'pdf-lib';
import { body, children, oidOf, parseTime, raw, readTlv, Tlv } from './der';

/**
 * Reads every digital signature in a PDF and checks it cryptographically, without trusting anything
 * the file says about itself (RISA PKI guideline "Verification after signing"):
 *  - the signed bytes still hash to the digest inside the signature, and the signature over that
 *    digest verifies with the signer's public key (= made with that certificate's key, unchanged since);
 *  - the trusted timestamp, when present, belongs to this signature and is itself intact;
 *  - the certificate's validity period covers the signing time;
 *  - whether anything other than long-term validation data was added after the last signature;
 *  - whether the file is certified (DocMDP) and which later changes that allows.
 * Whether a certificate is *trusted* is decided by the caller (it knows Ruliba's and GovCA's certificates).
 */

export interface SignatureCheck {
  kind: 'signature' | 'document timestamp';
  /** Digest and signature both verify: the signed part of the file is exactly what was signed. */
  intact: boolean;
  problem: string | null;
  signerCertificate: X509Certificate | null;
  signedAt: Date | null;
  timeSource: 'trusted timestamp' | "signer's clock" | null;
  timestampAuthority: string | null;
  /** The certificate's validity period includes the signing time. */
  certificateValidAtSigning: boolean | null;
  /** The signature covers the file up to its end (nothing at all was added after it). */
  coversWholeFile: boolean;
  /** Certification (DocMDP) of this signature: 1 no changes, 2 forms and signatures, 3 also annotations. */
  certification: 1 | 2 | 3 | null;
}

export interface PdfSignatureReport {
  signatures: SignatureCheck[];
  /** After the last signature: null = nothing added; 'validation data' = only certificates and revocation lists; 'other' = other changes. */
  afterLastSignature: null | 'validation data' | 'other';
}

const OIDS = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signatureTimeStampToken: '1.2.840.113549.1.9.16.2.14',
  rsaPss: '1.2.840.113549.1.1.10',
};
const DIGESTS: Record<string, string> = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
};

class Broken extends Error {}

/** Checks a CMS SignedData over `content` (detached, or the encapsulated content when `content` is null). */
function checkSignedData(cms: Buffer, content: Buffer | null) {
  const ci = children(cms, readTlv(cms));
  if (ci.length < 2 || oidOf(cms, ci[0]) !== OIDS.signedData) throw new Broken('The signature is not in a format this check can read.');
  const sd = children(cms, children(cms, ci[1])[0]);
  const encap = children(cms, sd[2]);
  const contentType = oidOf(cms, encap[0]);
  const encapsulated = encap[1] ? Buffer.from(body(cms, children(cms, encap[1])[0])) : null;
  const signed = content ?? encapsulated;
  if (!signed) throw new Broken('The signature does not say what it signs.');
  const certSet = sd.find((x) => x.tag === 0xa0);
  const certificates = certSet
    ? children(cms, certSet)
        .filter((c) => c.tag === 0x30)
        .map((c) => {
          try {
            return new X509Certificate(raw(cms, c));
          } catch {
            return null;
          }
        })
        .filter((c): c is X509Certificate => !!c)
    : [];
  const signerInfos = children(cms, sd[sd.length - 1]);
  if (!signerInfos.length) throw new Broken('The signature has no signer.');
  const si = children(cms, signerInfos[0]);
  const digestName = DIGESTS[oidOf(cms, children(cms, si[2])[0])];
  if (!digestName) throw new Broken('The signature uses a digest this check does not support.');
  const signedAttrs = si.find((x) => x.tag === 0xa0);
  const sigAlgTlv = si[signedAttrs ? 4 : 3];
  const sigAlg = oidOf(cms, children(cms, sigAlgTlv)[0]);
  const signatureValue = Buffer.from(body(cms, si[signedAttrs ? 5 : 4]));
  const unsigned = si.find((x) => x.tag === 0xa1);

  const digest = createHash(digestName).update(signed).digest();
  let toVerify: Buffer;
  let signingTime: Date | null = null;
  if (signedAttrs) {
    const attrs = attributes(cms, signedAttrs);
    const md = attrs.get(OIDS.messageDigest);
    if (!md || !Buffer.from(body(cms, md)).equals(digest)) return { ok: false as const, problem: 'The document was changed after this signature was made.', certificates, contentType, encapsulated, signatureValue, unsigned, cms, signingTime };
    const st = attrs.get(OIDS.signingTime);
    if (st) signingTime = parseTime(cms, st);
    // The signature is over the DER SET OF the attributes (the [0] tag replaced by SET).
    toVerify = Buffer.concat([Buffer.from([0x31]), raw(cms, signedAttrs).subarray(1)]);
  } else {
    toVerify = signed;
  }

  const signer = certificates.find((c) => {
    try {
      const key = c.publicKey;
      if (sigAlg === OIDS.rsaPss) return verifySignature(digestName, toVerify, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_AUTO }, signatureValue);
      if (key.asymmetricKeyType === 'ec') return verifySignature(digestName, toVerify, { key, dsaEncoding: 'der' }, signatureValue);
      return verifySignature(digestName, toVerify, key, signatureValue);
    } catch {
      return false;
    }
  });
  if (!signer) return { ok: false as const, problem: 'The signature does not match the certificate in it (forged or damaged).', certificates, contentType, encapsulated, signatureValue, unsigned, cms, signingTime };
  return { ok: true as const, problem: null, signer, certificates, contentType, encapsulated, signatureValue, unsigned, cms, signingTime };
}

/** Attribute OID -> first value (inside its SET). */
function attributes(b: Buffer, set: Tlv) {
  const out = new Map<string, Tlv>();
  for (const a of children(b, set)) {
    const [type, values] = children(b, a);
    const first = children(b, values)[0];
    if (first) out.set(oidOf(b, type), first);
  }
  return out;
}

/** Reads a timestamp token: its time, imprint and whether its own signature is intact. */
function checkToken(token: Buffer) {
  const r = checkSignedData(token, null);
  if (r.contentType !== OIDS.tstInfo || !r.encapsulated) throw new Broken('Not a timestamp.');
  const tst = r.encapsulated;
  const f = children(tst, readTlv(tst));
  const imprintAlg = DIGESTS[oidOf(tst, children(tst, children(tst, f[2])[0])[0])];
  const imprint = Buffer.from(body(tst, children(tst, f[2])[1]));
  return { ok: r.ok, time: parseTime(tst, f[4]), imprint, imprintAlg, authority: r.ok ? r.signer.subject : (r.certificates[0]?.subject ?? null) };
}

const commonName = (subject: string | null) => (subject ? (/(?:^|\n)CN=([^\n]+)/.exec(subject)?.[1] ?? subject.split('\n')[0]) : null);

/** A timestamp authority's name with its organisation ("TSA (RISA)"), since some are named only "TSA". */
const authorityName = (subject: string | null) => {
  const cn = commonName(subject);
  const o = subject ? /(?:^|\n)O=([^\n]+)/.exec(subject)?.[1] : undefined;
  return cn && o && !cn.includes(o) ? `${cn} (${o})` : cn;
};

function checkOne(pdf: Buffer, range: number[]): SignatureCheck {
  const [a, b, c, d] = range;
  const base: SignatureCheck = { kind: 'signature', intact: false, problem: null, signerCertificate: null, signedAt: null, timeSource: null, timestampAuthority: null, certificateValidAtSigning: null, coversWholeFile: c + d === pdf.length, certification: null };
  if (a !== 0 || b <= 0 || c <= b || c + d > pdf.length) return { ...base, problem: 'The signature points to parts of the file that do not exist.' };
  const hex = pdf.subarray(b, c).toString('latin1').replace(/[<>\s]/g, '');
  let cms = Buffer.from(hex, 'hex');
  try {
    cms = cms.subarray(0, readTlv(cms).end); // the placeholder is padded with zeros
    const content = Buffer.concat([pdf.subarray(0, b), pdf.subarray(c, c + d)]);
    const ci = children(cms, readTlv(cms));
    const sd = children(cms, children(cms, ci[1])[0]);
    const isDocTimestamp = oidOf(cms, children(cms, sd[2])[0]) === OIDS.tstInfo;

    if (isDocTimestamp) {
      const t = checkToken(cms);
      const matches = !!t.imprintAlg && createHash(t.imprintAlg).update(content).digest().equals(t.imprint);
      return {
        ...base,
        kind: 'document timestamp',
        intact: t.ok && matches,
        problem: !matches ? 'The document was changed after this timestamp.' : t.ok ? null : 'The timestamp does not match its certificate.',
        signedAt: t.time,
        timeSource: 'trusted timestamp',
        timestampAuthority: authorityName(t.authority),
      };
    }

    const r = checkSignedData(cms, content);
    const out: SignatureCheck = { ...base, intact: r.ok, problem: r.problem, signerCertificate: r.ok ? r.signer : null, signedAt: r.signingTime, timeSource: r.signingTime ? "signer's clock" : null };
    // Signature timestamp (PAdES B-T): the token must be over this signature value.
    if (r.unsigned) {
      const token = attributes(cms, r.unsigned).get(OIDS.signatureTimeStampToken);
      if (token) {
        const t = checkToken(Buffer.from(raw(cms, token)));
        const matches = !!t.imprintAlg && createHash(t.imprintAlg).update(r.signatureValue).digest().equals(t.imprint);
        if (t.ok && matches) {
          out.signedAt = t.time;
          out.timeSource = 'trusted timestamp';
          out.timestampAuthority = authorityName(t.authority);
        } else if (out.intact) {
          out.intact = false;
          out.problem = 'The trusted timestamp on this signature is damaged or belongs to another signature.';
        }
      }
    }
    if (out.signerCertificate && out.signedAt) {
      out.certificateValidAtSigning = new Date(out.signerCertificate.validFrom) <= out.signedAt && out.signedAt <= new Date(out.signerCertificate.validTo);
    }
    return out;
  } catch (e) {
    return { ...base, problem: e instanceof Broken ? e.message : 'The signature is damaged and cannot be read.' };
  }
}

/** The bytes of a PDF object, for comparing two versions of it. */
function bytesOf(o: PDFObject) {
  const buf = new Uint8Array(o.sizeInBytes());
  o.copyBytesInto(buf, 0);
  return Buffer.from(buf);
}

/**
 * What was added after the last signature. Long-term validation data (a /DSS dictionary with
 * certificates, revocation lists and OCSP answers) may be added at any time; anything else counts.
 * Rule: every object that already existed in the signed version must be unchanged, except the
 * document catalog, which may only gain /DSS (and /Extensions). New objects are then reachable
 * only through the DSS, so they cannot change what the document shows.
 */
async function afterSigned(pdf: Buffer, signedEnd: number): Promise<PdfSignatureReport['afterLastSignature']> {
  if (signedEnd >= pdf.length) return null;
  if (!pdf.subarray(signedEnd).toString('latin1').trim()) return null;
  try {
    const [before, after] = await Promise.all([
      PDFDocument.load(pdf.subarray(0, signedEnd), { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false }),
      PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false }),
    ]);
    const catalogRef = after.context.trailerInfo.Root as PDFRef | undefined;
    for (const [ref, obj] of before.context.enumerateIndirectObjects()) {
      const now = after.context.lookup(ref);
      if (!now) return 'other';
      if (bytesOf(now).equals(bytesOf(obj))) continue;
      if (catalogRef && ref.toString() === catalogRef.toString() && obj instanceof PDFDict && now instanceof PDFDict) {
        const skip = new Set(['/DSS', '/Extensions']);
        const keys = new Set([...obj.keys(), ...now.keys()].map((k) => k.toString()).filter((k) => !skip.has(k)));
        const same = [...keys].every((k) => {
          const x = obj.get(PDFName.of(k.slice(1)));
          const y = now.get(PDFName.of(k.slice(1)));
          return !!x && !!y && bytesOf(x).equals(bytesOf(y));
        });
        if (same) continue;
      }
      // Cross-reference streams are rewritten by every update; they are not document content.
      if (now instanceof Object && 'dict' in now && (now as { dict: PDFDict }).dict.get(PDFName.of('Type'))?.toString() === '/XRef') continue;
      return 'other';
    }
    return 'validation data';
  } catch {
    return 'other';
  }
}

/** DocMDP level of the certifying signature, keyed by its ByteRange (from the catalog's /Perms). */
async function certifications(pdf: Buffer): Promise<Map<string, 1 | 2 | 3>> {
  const out = new Map<string, 1 | 2 | 3>();
  try {
    const doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    const sig = doc.catalog.lookupMaybe(PDFName.of('Perms'), PDFDict)?.lookupMaybe(PDFName.of('DocMDP'), PDFDict);
    const br = sig?.lookupMaybe(PDFName.of('ByteRange'), PDFArray);
    const refs = sig?.lookupMaybe(PDFName.of('Reference'), PDFArray);
    if (!br || !refs) return out;
    let p: number | undefined;
    for (let i = 0; i < refs.size(); i++) {
      const r = refs.lookup(i);
      if (r instanceof PDFDict && r.get(PDFName.of('TransformMethod'))?.toString() === '/DocMDP') {
        p = r.lookupMaybe(PDFName.of('TransformParams'), PDFDict)?.lookupMaybe(PDFName.of('P'), PDFNumber)?.asNumber() ?? 2;
      }
    }
    if (p === 1 || p === 2 || p === 3) out.set(br.asArray().map((n) => (n as PDFNumber).asNumber()).join(' '), p);
  } catch {
    /* an unreadable structure simply reports no certification */
  }
  return out;
}

export async function checkPdfSignatures(pdf: Buffer): Promise<PdfSignatureReport> {
  const text = pdf.toString('latin1');
  const seen = new Set<string>();
  const ranges: number[][] = [];
  for (const m of text.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)) {
    const key = m.slice(1, 5).join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    ranges.push(m.slice(1, 5).map(Number));
  }
  ranges.sort((x, y) => x[2] + x[3] - (y[2] + y[3]));
  const certified = ranges.length ? await certifications(pdf) : new Map<string, 1 | 2 | 3>();
  const signatures = ranges.map((r) => ({ ...checkOne(pdf, r), certification: certified.get(r.join(' ')) ?? null }));
  const last = ranges.at(-1);
  return { signatures, afterLastSignature: last ? await afterSigned(pdf, last[2] + last[3]) : null };
}
