// An IPv4 address as four decimal numbers: the form that the URL parser writes, also for a number, an octal or a
// hexadecimal form of the address.
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// The names that a name server of a private network resolves.
const PRIVATE_NAME_SUFFIXES: readonly string[] = ['.localhost', '.local', '.internal', '.home.arpa'];

/**
 * `true` when a browser reaches `hostname` without the public Internet (spec.md §11: validate external source links):
 * the host itself, a private network, a link-local address or the metadata service of a cloud.
 *
 * `hostname` is the form that the URL parser gives: lower-case letters, no dot at the end, and brackets around an
 * IPv6 address. A name of one label, such as `intranet`, is not a name of the public Internet.
 */
export function isNonPublicHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) {
    const address = host.slice(1, -1);
    // `::1`, `::` and each address that holds an IPv4 address (`::ffff:127.0.0.1`) start with two colons.
    if (address.startsWith('::')) return true;
    const first = Number.parseInt(address.split(':')[0] ?? '', 16);
    if (!Number.isFinite(first)) return true;
    // fc00::/7 is a unique local address, fe80::/10 is a link-local address and ff00::/8 is multicast.
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
  }
  const ipv4 = IPV4.exec(host);
  if (ipv4 !== null) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    return (
      first === 0 || first === 10 || first === 127 || (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) || (first === 198 && second >= 18 && second <= 19) || first >= 224
    );
  }
  return !host.includes('.') || host === 'localhost' || PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}
