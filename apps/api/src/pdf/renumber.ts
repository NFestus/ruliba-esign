import { PDFArray, PDFDict, PDFDocument, PDFObject, PDFRef, PDFStream } from 'pdf-lib';

/**
 * Gives every object in the document a contiguous number (1, 2, 3, ...), generation 0.
 *
 * Why: a PDF loaded by pdf-lib keeps the numbers of its source, which has holes wherever the source
 * had object streams or cross-reference streams (e.g. files converted from Word). Saved without object
 * streams, those holes become a cross-reference table in several blocks. That is valid PDF, but RISA's
 * GovCA signing software mishandles it when it appends a signature to the sealed file: Adobe then
 * reports both the seal and the GovCA signature as "altered or corrupted", although the bytes are intact
 * (tested 30 Dec 2026: same file with a hole fails, without it passes). So the seal is always written
 * with contiguous numbers.
 *
 * Must run right after loading, before pages are looked up (pdf-lib caches page references).
 */
export function renumberObjects(doc: PDFDocument): void {
  const ctx = doc.context;
  const entries = ctx.enumerateIndirectObjects().sort(([a], [b]) => a.objectNumber - b.objectNumber || a.generationNumber - b.generationNumber);
  const contiguous = entries.every(([ref], i) => ref.objectNumber === i + 1 && ref.generationNumber === 0);
  if (contiguous) return;

  const map = new Map<string, PDFRef>();
  entries.forEach(([ref], i) => map.set(ref.tag, PDFRef.of(i + 1, 0)));
  const remap = (o: PDFObject | undefined): PDFObject | undefined => {
    if (o instanceof PDFRef) return map.get(o.tag) ?? o;
    if (o instanceof PDFDict) {
      for (const [k, v] of o.entries()) o.set(k, remap(v)!);
      return o;
    }
    if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) o.set(i, remap(o.get(i))!);
      return o;
    }
    if (o instanceof PDFStream) remap(o.dict);
    return o;
  };

  for (const [ref] of entries) ctx.delete(ref);
  entries.forEach(([, obj], i) => ctx.assign(PDFRef.of(i + 1, 0), remap(obj)!));
  ctx.largestObjectNumber = entries.length;

  const t = ctx.trailerInfo as { Root?: PDFObject; Info?: PDFObject; Encrypt?: PDFObject; ID?: PDFObject };
  t.Root = remap(t.Root);
  t.Info = remap(t.Info);
  t.Encrypt = remap(t.Encrypt);
  t.ID = remap(t.ID);
}
