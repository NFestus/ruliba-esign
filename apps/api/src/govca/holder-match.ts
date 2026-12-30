/**
 * Whether a personal GovCA certificate belongs to the staff member registering it (RISA's "register
 * without VID" flow: the person is known from their sign-in, so the certificate must name that person).
 *
 * Accepted when the certificate's email is the account's email, or when the names agree: every word
 * of the shorter name appears in the longer one, ignoring case, accents and word order, with at least
 * two words in common ("Festus NIYONAGIZE" = "Festus Niyonagize" = "NIYONAGIZE Festus Jean").
 */
export function certificateBelongsTo(cert: { commonName: string; email?: string | null }, person: { name: string; email: string }): boolean {
  if (cert.email && cert.email.trim().toLowerCase() === person.email.trim().toLowerCase()) return true;
  const a = nameWords(cert.commonName);
  const b = nameWords(person.name);
  const [shorter, longer] = a.size <= b.size ? [a, b] : [b, a];
  if (shorter.size < 2) return false;
  for (const w of shorter) if (!longer.has(w)) return false;
  return true;
}

function nameWords(name: string): Set<string> {
  return new Set(
    name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1),
  );
}
