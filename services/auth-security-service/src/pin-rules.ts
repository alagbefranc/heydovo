/**
 * Weak PINs (docs/ALGORITHMS.md §7, docs/AUTH.md §2): 4 to 6 digits, and refused when all the same
 * digit, a run up or down (1234, 4321, 123456, and wrapping round: 7890, 8901), the phone's last
 * digits, or on the common list below. Pure and synchronous: it runs before any hashing.
 */

/**
 * 110 common PINs, a stand-in [CONFIRM owner: the list]: the 20 most common 4-digit PINs of the
 * DataGenetics analysis (2012), keypad lines and shapes, pairs and mirrors, years 1984 to 2005,
 * common 5-digit patterns, and common 6-digit patterns. Some are also caught by the other rules;
 * the list stands on its own.
 */
export const COMMON_PINS: ReadonlySet<string> = new Set([
  // The DataGenetics top 20.
  "1234", "1111", "0000", "1212", "7777", "1004", "2000", "4444", "2222", "6969",
  "9999", "3333", "5555", "6666", "1122", "1313", "8888", "4321", "2001", "1010",
  // Keypad columns, diagonals and shapes.
  "2580", "0852", "1470", "0741", "3690", "0963", "1357", "2468", "1379", "1397",
  "7931", "9731", "1590", "0951", "7410", "3698",
  // Pairs, mirrors and near-repeats.
  "1100", "0011", "1001", "0101", "1221", "2112", "2121", "2323", "2525", "1414",
  "1515", "1616", "1717", "1818", "1919", "2020", "1123", "1112", "1211", "6699",
  // Years.
  "1984", "1985", "1986", "1987", "1988", "1989", "1990", "1991", "1992", "1993",
  "1994", "1995", "1996", "1997", "1998", "1999", "2002", "2003", "2004", "2005",
  // Five digits.
  "12312", "11223", "12321", "11122", "12121", "10101", "13579", "24680", "12233", "11211",
  // Six digits.
  "123456", "654321", "111111", "000000", "123123", "121212", "112233", "789456",
  "159753", "696969", "520520", "147258", "258369", "123321", "101010", "147852",
  "987654", "159357", "666666", "888888", "999999", "456789", "112211", "100100",
]); // prettier-ignore

const PIN_SHAPE = /^\d{4,6}$/;

/** A run up or down by one, wrapping round 9 and 0 (1234, 4321, 7890, 8901, 0987). */
function isSequence(pin: string): boolean {
  let up = true;
  let down = true;
  for (let i = 1; i < pin.length; i += 1) {
    const step = (pin.charCodeAt(i) - pin.charCodeAt(i - 1) + 10) % 10;
    if (step !== 1) up = false;
    if (step !== 9) down = false;
  }
  return up || down;
}

/**
 * True when the PIN must be refused (PIN_WEAK). `phoneE164` is the person's verified number; a PIN
 * equal to its last digits (4, 5 or 6), or ending with its last 4, is refused.
 */
export function isWeakPin(pin: string, phoneE164: string): boolean {
  if (!PIN_SHAPE.test(pin)) return true;
  if (new Set(pin).size === 1) return true;
  if (isSequence(pin)) return true;
  if (COMMON_PINS.has(pin)) return true;
  const digits = phoneE164.replace(/\D/g, "");
  // The PIN is the phone's last digits (4, 5 or 6), or ends with its last 4.
  if (digits.endsWith(pin)) return true;
  if (digits.length >= 4 && pin.endsWith(digits.slice(-4))) return true;
  return false;
}
