// Initials for the host square (UI v2 spec §7.3). They carry identity only,
// no state; their element is `aria-hidden`, and the name is shown next to it.
//
// Rule: split the alias at `-`, `_`, `.` and spaces; parts of digits only are
// not word parts.
//  (a) word parts present and the last part digits only -> first letter of
//      the last word part plus the last digit        (vm-build-01 -> B1)
//  (b) else two or more word parts -> first letters of the first two
//                                                     (dev-box -> DB)
//  (c) exactly one word part -> its first two characters (dev -> DE)
//  (d) no word parts -> the first two characters of the alias (2024 -> 20)
//  No alias -> the first two characters of the hostname. All upper case.
//  Special case for an alias, before it is split: an IPv4 address gives its
//  LAST octet (192.0.2.20 -> 20). The implementation addendum of the UI v2
//  spec sets this rule; its §7.3 still shows the older example.
//  Only letters and digits count: other characters in a part are skipped, a
//  part without letters and digits drops out, and an alias without any counts
//  as no alias. So "VM 20 (accept)" gives VA, not "V(".

/** Only the letters and digits of a text, in any script. */
function lettersAndDigits(text: string): string {
  return text.replace(/[^\p{L}\p{N}]+/gu, "");
}

function hostnameInitials(hostname: string): string {
  return lettersAndDigits(hostname).slice(0, 2).toUpperCase();
}

export function hostInitials(alias: string, hostname: string): string {
  const name = alias.trim();
  if (name.length === 0) return hostnameInitials(hostname);

  // BEFORE the split: two hosts in the same network differ only at the end.
  // The first two characters would give both the same initials ("19"), and
  // the square has exactly one job -- identity.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)) return name.slice(name.lastIndexOf(".") + 1);

  const parts = name
    .split(/[-_.\s]+/)
    .map(lettersAndDigits)
    .filter((part) => part.length > 0);
  if (parts.length === 0) return hostnameInitials(hostname);
  const isDigits = (part: string) => /^\d+$/.test(part);
  const words = parts.filter((part) => !isDigits(part));
  const last = parts[parts.length - 1];

  if (words.length > 0 && parts.length >= 2 && isDigits(last)) {
    return (words[words.length - 1][0] + last[last.length - 1]).toUpperCase();
  }
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return parts.join("").slice(0, 2).toUpperCase();
}
