const INDIAN_MOBILE = /^0*(?:91)?0*(\d{10})$/;

/**
 * One value for every spelling of a phone number (`98765 43210`, `09876543210`,
 * `+91-98765-43210`): ten digits, or all digits for a number outside India. It compares digits
 * only, as the SMS and WhatsApp adapters do when they send.
 */
export function normalisePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  return INDIAN_MOBILE.exec(digits)?.[1] ?? (digits || raw.trim());
}

/**
 * The spellings under which a number may already be saved, for an indexed `phone: { in: [...] }`
 * lookup. Accounts from before numbers were normalised keep the spelling they signed up with.
 */
export function phoneSpellings(raw: string): string[] {
  const phone = normalisePhone(raw);
  const spellings = new Set([raw.trim(), phone, `+${phone}`]);
  if (phone.length === 10) {
    for (const separator of ['', ' ', '-']) {
      const groups = [[5, 5], [3, 3, 4], [4, 3, 3], [2, 4, 4]].map((sizes) => {
        let start = 0;
        return sizes.map((size) => phone.slice(start, (start += size))).join(separator);
      });
      for (const prefix of ['', '0', '91', '+91', '910', '+910', '0091']) {
        for (const group of [phone, ...groups]) {
          spellings.add(prefix ? `${prefix}${group}` : group);
          if (prefix) spellings.add(`${prefix}${separator}${group}`);
          if (prefix) spellings.add(`${prefix} ${group}`);
        }
      }
    }
  }
  return [...spellings];
}
