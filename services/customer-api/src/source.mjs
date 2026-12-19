// Who is calling, for the sign-in limits. The socket's peer is the source unless that peer is a proxy the operator named
// (CUSTOMER_API_TRUSTED_PROXIES); then X-Forwarded-For is read from the right, skipping the trusted proxies, and the first address
// that is not one is the caller. A header from any other peer is ignored, so a caller cannot choose its own source, and a header that
// does not parse is ignored whole.
import { isIP } from 'node:net';

const plain = address => (address ?? '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1').toLowerCase();
const v4 = address => address.split('.').reduce((n, part) => n * 256 + Number(part), 0);

// '10.0.0.1', '10.0.0.0/8' or an IPv6 address; anything else is an error.
export function parseTrusted(text) {
  const out = [];
  for (const raw of String(text ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const [address, bits, extra] = raw.split('/');
    const ip = plain(address);
    if (extra !== undefined || !isIP(ip)) throw new Error(`not an address: ${raw}`);
    if (bits === undefined) { out.push({ ip }); continue; }
    if (isIP(ip) !== 4 || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) throw new Error(`only IPv4 ranges are taken: ${raw}`);
    out.push({ ip, bits: Number(bits) });
  }
  return out;
}

const trustedAddress = (trusted, address) => trusted.some(t => {
  if (t.bits === undefined) return t.ip === address;
  if (isIP(address) !== 4) return false;
  const mask = t.bits === 0 ? 0 : (~0 << (32 - t.bits)) >>> 0;
  return ((v4(address) & mask) >>> 0) === ((v4(t.ip) & mask) >>> 0);
});

export function clientSource(peer, forwardedFor, trusted = []) {
  const from = plain(peer);
  if (!trusted.length || !trustedAddress(trusted, from) || typeof forwardedFor !== 'string') return from;
  const chain = forwardedFor.split(',').map(s => plain(s.trim()));
  if (!chain.length || chain.length > 20 || chain.some(a => !isIP(a))) return from;
  for (let i = chain.length - 1; i >= 0; i -= 1) if (!trustedAddress(trusted, chain[i])) return chain[i];
  return chain[0];
}
