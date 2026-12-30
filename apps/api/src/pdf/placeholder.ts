import { ANNOTATION_FLAGS, DEFAULT_BYTE_RANGE_PLACEHOLDER, SIG_FLAGS, SUBFILTER_ADOBE_PKCS7_DETACHED } from '@signpdf/utils';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFInvalidObject, PDFName, PDFNumber, PDFString } from 'pdf-lib';

/**
 * Which changes the seal still allows after it (PDF "DocMDP" certification, ISO 32000):
 *  1 = none: any later change, extra signature or annotation makes the seal show as broken;
 *  2 = only filling in forms and adding further signatures (used when staff will add their personal
 *      GovCA signatures after the seal; a signature from an untrusted certificate still shows as untrusted).
 * Long-term validation data (the DSS) may always be added; validators allow it at every level.
 */
export type AllowedChanges = 1 | 2;

/** Annotation flags (ISO 32000 12.5.3) and the field flag ReadOnly (12.7.3.1). */
const LOCKED = 128;
const LOCKED_CONTENTS = 512;
const READ_ONLY = 1;

const text = (s: string) => ([...s].some((c) => c.charCodeAt(0) > 127) ? PDFHexString.fromText(s) : PDFString.of(s));

/**
 * Adds an empty, invisible signature field to the PDF, ready for signPdf to fill. The same as
 * @signpdf/placeholder-pdf-lib, plus the DocMDP certification: the signature dictionary gets a
 * DocMDP reference and the document catalog points to it (/Perms), which makes this the file's
 * certifying signature. Must be the first signature in the file; if the PDF already carries a
 * signature, an ordinary (approval) signature is added instead.
 */
export function addSealPlaceholder(
  doc: PDFDocument,
  o: { reason: string; contactInfo: string; name: string; location: string; signatureLength: number; appName: string; allowedChanges: AllowedChanges },
): { certified: boolean } {
  const page = doc.getPages()[0];
  const ctx = doc.context;
  let acroForm = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  const alreadySigned = !!acroForm?.lookupMaybe(PDFName.of('Fields'), PDFArray)?.asArray().some((f) => {
    const field = ctx.lookup(f);
    return field instanceof PDFDict && field.get(PDFName.of('FT'))?.toString() === '/Sig' && !!field.get(PDFName.of('V'));
  });
  const certified = !alreadySigned && !doc.catalog.has(PDFName.of('Perms'));

  const byteRange = PDFArray.withContext(ctx);
  byteRange.push(PDFNumber.of(0));
  for (let i = 0; i < 3; i++) byteRange.push(PDFName.of(DEFAULT_BYTE_RANGE_PLACEHOLDER));

  const signatureDict = ctx.obj({
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: SUBFILTER_ADOBE_PKCS7_DETACHED,
    ByteRange: byteRange,
    Contents: PDFHexString.of('\0'.repeat(o.signatureLength)),
    Reason: text(o.reason),
    M: PDFString.fromDate(new Date()),
    ContactInfo: text(o.contactInfo),
    Name: text(o.name),
    Location: text(o.location),
    Prop_Build: { Filter: { Name: 'Adobe.PPKLite' }, App: { Name: o.appName } },
    ...(certified
      ? {
          Reference: [
            {
              Type: 'SigRef',
              TransformMethod: 'DocMDP',
              TransformParams: { Type: 'TransformParams', P: o.allowedChanges, V: '1.2' },
            },
          ],
        }
      : {}),
  });
  // Written as raw bytes so pdf-lib never moves it into an object stream (signPdf must find it).
  const bytes = new Uint8Array(signatureDict.sizeInBytes());
  signatureDict.copyBytesInto(bytes, 0);
  const signatureRef = ctx.register(PDFInvalidObject.of(bytes));

  const widget = ctx.register(
    ctx.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      Rect: [0, 0, 0, 0],
      V: signatureRef,
      T: PDFString.of(certified ? 'Seal' : 'Signature1'),
      // Locked like RISA's own signatures (sign.govca.rw): read-only field, locked widget, so PDF
      // viewers offer no "Clear Signature". Annotation flags Print 4 + Locked 128 + LockedContents 512.
      F: ANNOTATION_FLAGS.PRINT | LOCKED | LOCKED_CONTENTS,
      Ff: READ_ONLY,
      P: page.ref,
      AP: { N: ctx.register(ctx.formXObject([], { BBox: [0, 0, 0, 0], Resources: {} })) },
    }),
  );
  const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray) ?? ctx.obj([]);
  annots.push(widget);
  page.node.set(PDFName.of('Annots'), annots);

  if (!acroForm) {
    acroForm = ctx.obj({ Fields: [] });
    doc.catalog.set(PDFName.of('AcroForm'), ctx.register(acroForm));
  }
  const flags = acroForm.lookupMaybe(PDFName.of('SigFlags'), PDFNumber)?.asNumber() ?? 0;
  acroForm.set(PDFName.of('SigFlags'), PDFNumber.of(flags | SIG_FLAGS.SIGNATURES_EXIST | SIG_FLAGS.APPEND_ONLY));
  let fields = acroForm.lookupMaybe(PDFName.of('Fields'), PDFArray);
  if (!fields) {
    fields = ctx.obj([]);
    acroForm.set(PDFName.of('Fields'), fields);
  }
  fields.push(widget);

  if (certified) doc.catalog.set(PDFName.of('Perms'), ctx.obj({ DocMDP: signatureRef }));
  return { certified };
}
