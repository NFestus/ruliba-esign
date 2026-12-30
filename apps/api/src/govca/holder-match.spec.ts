import { certificateBelongsTo } from './holder-match';

describe('certificateBelongsTo', () => {
  const festus = { name: 'Festus Niyonagize', email: 'festus@ruliba.com' };

  it('accepts the same name in any case or order, with extra names', () => {
    expect(certificateBelongsTo({ commonName: 'Festus NIYONAGIZE', email: 'fniyonagize1@gmail.com' }, festus)).toBe(true);
    expect(certificateBelongsTo({ commonName: 'NIYONAGIZE Festus' }, festus)).toBe(true);
    expect(certificateBelongsTo({ commonName: 'NIYONAGIZE Festus Jean' }, festus)).toBe(true);
    expect(certificateBelongsTo({ commonName: 'Fèstus Niyonagize' }, festus)).toBe(true);
  });

  it('accepts the account email whatever the name', () => {
    expect(certificateBelongsTo({ commonName: 'F. N.', email: 'Festus@Ruliba.com' }, festus)).toBe(true);
  });

  it("refuses someone else's certificate", () => {
    expect(certificateBelongsTo({ commonName: 'Jane Doe', email: 'jane@example.org' }, festus)).toBe(false);
    expect(certificateBelongsTo({ commonName: 'Festus Mugabo' }, festus)).toBe(false);
    expect(certificateBelongsTo({ commonName: 'Festus' }, festus)).toBe(false); // one word is not enough
  });
});
