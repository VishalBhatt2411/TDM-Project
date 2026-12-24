/** The comparison form of an address: compatibility-normalised (full-width letters, odd spaces), trimmed and lower-cased. */
function canonicalAddress(address: string): string {
  return address.normalize("NFKC").trim().toLowerCase();
}

/**
 * Whether the address a person typed is the one a sign-up stored — ignoring case, surrounding whitespace and Unicode
 * compatibility forms, so "Jane.Doe@Example.com " matches "jane.doe@example.com". A missing or blank stored address
 * never matches, not even a blank one.
 */
export function emailsMatch(stored: string | null | undefined, typed: string): boolean {
  if (!stored) return false;
  const expected = canonicalAddress(stored);
  return expected.length > 0 && expected === canonicalAddress(typed);
}
