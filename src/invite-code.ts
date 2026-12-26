/**
 * An invite as one word: letters and digits only, so a double click selects it and no chat app
 * changes it. It says the same as the link. The page loads this file too, so it uses nothing but
 * what every browser has.
 */
export interface InviteTarget {
  serverUrl: string;
  roomId: string;
  token: string;
}

const START = "MP";
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const TUNNEL = ".trycloudflare.com";
/** What the address is: a Cloudflare tunnel, an IPv4 address and port, or anything else as it is. */
const KIND = { tunnel: 1, wifi: 2, other: 3 } as const;

/** Notices a code that lost a piece on the way. */
function checksum(bytes: number[]): [number, number] {
  let a = 1;
  let b = 7;
  for (const byte of bytes) {
    a = (a + byte) % 251;
    b = (b + a) % 251;
  }
  return [a, b];
}

function toText(bytes: number[]): string {
  let value = 1n; // so zeros at the start count
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let out = "";
  for (; value > 0n; value /= 62n) out = DIGITS[Number(value % 62n)] + out;
  return out;
}

function toBytes(text: string): number[] {
  let value = 0n;
  for (const digit of text) value = value * 62n + BigInt(DIGITS.indexOf(digit));
  const bytes: number[] = [];
  for (; value > 1n; value /= 256n) bytes.unshift(Number(value % 256n));
  return bytes;
}

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));
const fromAscii = (bytes: number[]) => String.fromCharCode(...bytes);

export function encodeInvite({ serverUrl, roomId, token }: InviteTarget): string {
  const url = new URL(serverUrl);
  const secret = ascii(atob(token.replaceAll("-", "+").replaceAll("_", "/")));
  const ip = url.protocol === "http:" && url.hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  const port = Number(url.port || 80);
  const [kind, address] =
    url.protocol === "https:" && url.host.endsWith(TUNNEL)
      ? [KIND.tunnel, ascii(url.host.slice(0, -TUNNEL.length))]
      : ip
        ? [KIND.wifi, [...ip.slice(1).map(Number), port >> 8, port & 255]]
        : [KIND.other, ascii(url.origin)];
  const body = [kind, secret.length, ...secret, roomId.length, ...ascii(roomId), ...address];
  return START + toText([...checksum(body), ...body]);
}

/** Finds a code in what someone pasted, which may be a whole message. Null if there is none. */
export function decodeInvite(text: string): InviteTarget | null {
  for (const [, digits] of text.matchAll(/(?<![\w/#=.-])MP([0-9A-Za-z]{40,400})(?![\w/])/g)) {
    try {
      const [a, b, ...body] = toBytes(digits!);
      const [x, y] = checksum(body);
      if (a !== x || b !== y) continue;
      const kind = body.shift();
      const take = () => body.splice(0, body.shift());
      const token = btoa(fromAscii(take())).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
      const roomId = fromAscii(take());
      const serverUrl =
        kind === KIND.tunnel ? `https://${fromAscii(body)}${TUNNEL}` : kind === KIND.wifi ? `http://${body.slice(0, 4).join(".")}:${body[4]! * 256 + body[5]!}` : fromAscii(body);
      return { serverUrl: new URL(serverUrl).origin, roomId, token };
    } catch {
      // Something else that starts the same way.
    }
  }
  return null;
}

/** Whether this was meant to be a code, for saying that a part of it is missing. */
export const looksLikeCode = (text: string): boolean => /^MP[0-9A-Za-z]{12,}$/.test(text.trim());
