/**
 * Shared comparison identity for page paths and same-site URLs.
 *
 * `pageIdentity` returns the canonical path + query:
 * - absolute http(s) URLs keep only pathname + search; callers that need to keep
 *   different hosts apart compare `pageHostScope` separately;
 * - fragments and trailing path slashes are dropped;
 * - percent-encoded unreserved ASCII and valid UTF-8 non-ASCII sequences are
 *   decoded, percent hex is uppercased, and text is normalized to Unicode NFC;
 * - reserved delimiters such as `%2F`, `%3F`, `%23`, `%26` and `%3D` are never
 *   decoded, query order/parameters and path case are preserved, and malformed
 *   escapes are left untouched.
 *
 * The raw stored URL is never modified; this key exists only for comparison.
 */

function isUnreservedByte(value: number): boolean {
  return (
    (value >= 0x41 && value <= 0x5a) || // A-Z
    (value >= 0x61 && value <= 0x7a) || // a-z
    (value >= 0x30 && value <= 0x39) || // 0-9
    value === 0x2d || // -
    value === 0x2e || // .
    value === 0x5f || // _
    value === 0x7e // ~
  );
}

function utf8SequenceLength(leadByte: number): number {
  if (leadByte >= 0xc2 && leadByte <= 0xdf) return 2;
  if (leadByte >= 0xe0 && leadByte <= 0xef) return 3;
  if (leadByte >= 0xf0 && leadByte <= 0xf4) return 4;
  return 0;
}

function decodeSafeComponent(value: string): string {
  let result = "";
  let index = 0;
  while (index < value.length) {
    if (value[index] !== "%") {
      result += value[index];
      index += 1;
      continue;
    }
    const hex = value.slice(index + 1, index + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
      result += "%";
      index += 1;
      continue;
    }
    const byte = Number.parseInt(hex, 16);
    if (byte < 0x80) {
      if (isUnreservedByte(byte)) {
        result += String.fromCharCode(byte);
      } else {
        result += `%${hex.toUpperCase()}`;
      }
      index += 3;
      continue;
    }
    const sequenceLength = utf8SequenceLength(byte);
    if (sequenceLength > 1) {
      const bytes: number[] = [];
      let cursor = index;
      while (bytes.length < sequenceLength && value[cursor] === "%") {
        const part = value.slice(cursor + 1, cursor + 3);
        if (!/^[0-9A-Fa-f]{2}$/.test(part)) break;
        const partByte = Number.parseInt(part, 16);
        if (partByte < 0x80) break;
        bytes.push(partByte);
        cursor += 3;
      }
      if (bytes.length === sequenceLength) {
        try {
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
          if (decoded) {
            result += decoded;
            index = cursor;
            continue;
          }
        } catch {
          // Invalid UTF-8: keep the escape encoded and uppercase it.
        }
      }
    }
    result += `%${hex.toUpperCase()}`;
    index += 3;
  }
  return result.normalize("NFC");
}

/**
 * Canonical same-site comparison key: path + query, no host, fragment or
 * trailing path slash. Returns "" for an empty or invalid absolute URL.
 */
export function pageIdentity(pathOrUrl: string): string {
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return "";

  let rawPath: string;
  let rawSearch: string;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      rawPath = parsed.pathname;
      rawSearch = parsed.search;
    } catch {
      return "";
    }
  } else {
    const hashIndex = trimmed.indexOf("#");
    const withoutFragment = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
    const queryIndex = withoutFragment.indexOf("?");
    rawPath = queryIndex >= 0 ? withoutFragment.slice(0, queryIndex) : withoutFragment;
    rawSearch = queryIndex >= 0 ? withoutFragment.slice(queryIndex) : "";
  }

  let path = decodeSafeComponent(rawPath);
  if (!path) path = "/";
  if (!path.startsWith("/")) path = `/${path}`;
  path = path.replace(/\/+$/, "") || "/";
  const search = rawSearch ? decodeSafeComponent(rawSearch) : "";
  return `${path}${search}`;
}

/**
 * Normalized host scope of an absolute http(s) URL, or null for a path.
 * The `www.` alias is folded because a site's crawl, Search Console property
 * and proposal URLs may spell the same host either way; other hosts and ports
 * remain distinct.
 */
export function pageHostScope(pathOrUrl: string): string | null {
  const trimmed = pathOrUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    return parsed.port ? `${hostname}:${parsed.port}` : hostname;
  } catch {
    return null;
  }
}
