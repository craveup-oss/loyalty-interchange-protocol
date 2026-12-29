// No imports, so the browser can use this file too.

// Characters that draw nothing: joiners, direction marks, variation selectors,
// tags, private-use and unassigned code points, and halves of surrogate pairs.
const UNSEEN = /[\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}]/gu;
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

/** One line, nothing unseen, and lookalike characters turned into the plain ones. */
export function plainText(value: string | undefined): string {
  return (value ?? "")
    .replace(UNSEEN, "")
    .normalize("NFKC")
    .replace(UNSEEN, "")
    .replace(BREAKS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Every address in an email field, to compare. Anything an address cannot hold ends it. */
export function addressesIn(email: string | undefined): string[] {
  // Bounded, because an endless part would make one very long field stall every question.
  const found = plainText(email).toLowerCase().match(/[\p{L}\p{M}\p{N}.'!#$%*+^_~-]{1,64}@[\p{L}\p{M}\p{N}.-]{1,255}/gu) ?? [];
  return found.map((address) => address.replace(/^[.'*~]+|[.-]+$/g, ""));
}

/** Arabic and Persian digits as 0-9. Other lookalikes are plain by now. */
export const westernDigits = (value: string): string => value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) & 15));

export const digitsOf = (phone: string | undefined): string => westernDigits(plainText(phone)).replace(/\D/g, "");

const LOCAL_DIGITS = 7;
/** Longer than this is more likely two local numbers in a row than one with a country code. */
const LONGEST_NUMBER = 13;
/** One number, perhaps after a label such as "tel:" or "Cell". */
const ONE_NUMBER = /^(?:\p{L}+[.:]{0,2}\s?)?[\d\s().+\p{Pd}]*$/u;

/**
 * What to compare a phone field by. One plain number counts by its last seven
 * digits, because it is written with and without a country or area code. Any
 * other field may hold an extension or several numbers, so every seven digits
 * in a row count. Different numbers can match, which holds back too much rather
 * than too little: use this only to honour a no, never to find a guest.
 */
export function numbersIn(phone: string | undefined): string[] {
  const digits = digitsOf(phone);
  if (digits.length <= LOCAL_DIGITS) return digits ? [digits] : [];
  if (digits.length <= LONGEST_NUMBER && ONE_NUMBER.test(westernDigits(plainText(phone)))) return [digits.slice(-LOCAL_DIGITS)];
  return Array.from({ length: digits.length - LOCAL_DIGITS + 1 }, (_, start) => digits.slice(start, start + LOCAL_DIGITS));
}
