const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ID_LENGTH = 8;
// 256 - (256 % 62) = 248 -> unbiased rejection sampling threshold
const REJECT_THRESHOLD = 248;

export function generateId(): string {
  const chars: string[] = [];
  const buf = new Uint8Array(16);
  while (chars.length < ID_LENGTH) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && chars.length < ID_LENGTH; i++) {
      const b = buf[i];
      if (b < REJECT_THRESHOLD) {
        chars.push(BASE62[b % 62]);
      }
    }
  }
  return chars.join("");
}

export function isValidId(id: string): boolean {
  return /^[0-9A-Za-z]{8}$/.test(id);
}
