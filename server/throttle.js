import { isIPv4, isIPv6 } from "node:net";

// Counts attempts per key in a fixed window, in memory. A restart forgets the
// counts, which is acceptable for slowing password guessing on one process.
export function createThrottle({ limit, windowMs, now = Date.now }) {
  const windows = new Map();

  return {
    // Records one attempt and returns true while the key is within its limit.
    take(key) {
      const time = now();
      const current = windows.get(key);
      if (!current || time >= current.resetAt) {
        if (windows.size > 50_000) {
          for (const [k, w] of windows) if (time >= w.resetAt) windows.delete(k);
        }
        windows.set(key, { count: 1, resetAt: time + windowMs });
        return true;
      }
      current.count += 1;
      return current.count <= limit;
    },
    clear(key) {
      windows.delete(key);
    },
    // Forgets the keys whose window is over, so that a key not seen again is not kept.
    prune() {
      const time = now();
      for (const [k, w] of windows) if (time >= w.resetAt) windows.delete(k);
    },
    // How many keys are held.
    size() {
      return windows.size;
    },
  };
}

// The key a visitor's address is counted under. An IPv4 address is its own
// key. An IPv6 address is keyed by its first 64 bits, the network one
// connection is given, written the same way whatever its letter case or
// shortening, and without a zone id. An IPv4 address written as IPv6
// (::ffff:a.b.c.d) is keyed as that IPv4 address. Anything else, including a
// value with spaces around it, is its own key, unchanged.
export function addressKey(address) {
  if (typeof address !== "string" || isIPv4(address) || !isIPv6(address)) return address;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

// The eight 16-bit groups of an address that isIPv6 accepts.
function ipv6Groups(address) {
  let text = address;
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  // A dotted IPv4 ending stands for the last two groups.
  const last = text.lastIndexOf(":");
  if (text.includes(".", last)) {
    const [a, b, c, d] = text.slice(last + 1).split(".").map(Number);
    text = `${text.slice(0, last + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  // "::" stands for as many zero groups as make eight.
  const [head, tail] = text.split("::").map((part) => (part ? part.split(":") : []));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return groups.map((group) => parseInt(group, 16));
}
