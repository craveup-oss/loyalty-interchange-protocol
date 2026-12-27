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

/** Every address in an email field, to compare. A field can hold several. */
export function addressesIn(email: string | undefined): string[] {
  return plainText(email).toLowerCase()
    .split(/[\s,;:<>()[\]"'|/\\]+/)
    .map((part) => part.replace(/^\.+|\.+$/g, ""))
    .filter((part) => part.includes("@"));
}

const LOCAL_DIGITS = 7;
/** No phone number is longer, so more digits than this are several numbers in a row. */
const LONGEST_NUMBER = 15;

/** Arabic and Persian digits as 0-9. Other lookalikes are plain by now. */
const westernDigits = (value: string) => value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) & 15));

export const digitsOf = (phone: string | undefined): string => westernDigits(plainText(phone)).replace(/\D/g, "");

/**
 * The end of every number in a phone field, to compare. Only the last seven
 * digits count, because the same number is written with and without its country
 * or area code. Two different numbers can match, which holds back too much
 * rather than too little: use this only to honour a no, never to find a guest.
 */
export function numbersIn(phone: string | undefined): string[] {
  return westernDigits(plainText(phone))
    .split(/[^\d\s().+-]+/)
    .map(digitsOf)
    .filter((digits) => digits.length >= LOCAL_DIGITS)
    .flatMap((digits) => digits.length <= LONGEST_NUMBER
      ? [digits.slice(-LOCAL_DIGITS)]
      : Array.from({ length: digits.length - LOCAL_DIGITS + 1 }, (_, start) => digits.slice(start, start + LOCAL_DIGITS)));
}
