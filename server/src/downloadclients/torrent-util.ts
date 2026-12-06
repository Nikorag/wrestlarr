import crypto from 'node:crypto';

export function infoHashFromMagnet(magnet: string): string | null {
  const m = magnet.match(/[?&]xt=urn:btih:([^&]+)/i);
  if (!m) return null;
  const v = decodeURIComponent(m[1]);
  if (/^[0-9a-fA-F]{40}$/.test(v)) return v.toLowerCase();
  if (/^[A-Za-z2-7]{32}$/.test(v)) return base32ToHex(v);
  return null;
}

function base32ToHex(s: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of s.toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex.slice(0, 40);
}

/** Find the byte span of the top-level "info" value in a bencoded torrent and SHA-1 it. */
export function infoHashFromTorrent(bytes: Uint8Array): string | null {
  const b = Buffer.from(bytes);
  let pos = 0;
  const skip = (): void => {
    const c = b[pos];
    if (c === 0x69) { pos = b.indexOf(0x65, pos) + 1; if (pos === 0) throw new Error('bad int'); }
    else if (c === 0x6c || c === 0x64) { pos++; while (b[pos] !== 0x65) { if (pos >= b.length) throw new Error('eof'); skip(); } pos++; }
    else if (c >= 0x30 && c <= 0x39) { const colon = b.indexOf(0x3a, pos); const len = parseInt(b.toString('latin1', pos, colon), 10); pos = colon + 1 + len; }
    else throw new Error('bad bencode');
  };
  const readStr = (): string => { const colon = b.indexOf(0x3a, pos); const len = parseInt(b.toString('latin1', pos, colon), 10); const s = b.toString('latin1', colon + 1, colon + 1 + len); pos = colon + 1 + len; return s; };
  try {
    if (b[0] !== 0x64) return null;
    pos = 1;
    while (b[pos] !== 0x65) {
      const key = readStr();
      const start = pos;
      skip();
      if (key === 'info') return crypto.createHash('sha1').update(b.subarray(start, pos)).digest('hex');
    }
  } catch { return null; }
  return null;
}
