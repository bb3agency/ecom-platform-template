/**
 * Detects whether a shipping provider's response indicates that a pickup is
 * ALREADY arranged for the warehouse/shipment, rather than a genuine failure.
 *
 * Pickup is a warehouse-level event: a single open pickup request collects every
 * ready AWB at that warehouse. When a merchant books many orders in a day and
 * clicks "Schedule pickup" on each, only the first creates a request — the rest
 * are already covered by that courier visit. Providers signal this by rejecting
 * the duplicate (Delhivery: "pickup ... already exists"; Shiprocket: "Already in
 * Pickup Queue"). We treat these as success so the operator is never blocked
 * from "scheduling" pickup on later orders.
 */
const EXISTING_PICKUP_PATTERNS: RegExp[] = [
  /\bin (?:the )?pickup queue\b/,
  /\bpickup(?: request)?(?: \d+)? (?:is |has been |was )?already (?:exists?|scheduled|generated|raised|created|requested|booked)\b/,
  /\balready (?:has|have|exists?)(?: an?)?(?: open| pending)? pickup\b/,
  /\balready (?:scheduled|raised|requested|generated)(?: an?| for)? pickup\b/,
  /\b(?:pickup|request) (?:is |has been )?already (?:in )?queued?\b/,
  /\b(?:open|pending|duplicate) pickup\b/,
  /\bpr_exist["']?\s*[:=]\s*["']?true\b/
];

/**
 * Sentences about something else that share those words: a missing pickup ADDRESS, or no open
 * pickup at all. Reading one as "already arranged" hides the "Schedule pickup" button and the
 * parcel is never collected, so these always win.
 */
const NOT_A_PICKUP_PATTERNS: RegExp[] = [
  /\bnot? (?:exist|found|match)/,
  /\bno (?:open|pending|existing) pickup/,
  /\bpickup (?:location|address|pincode|point|warehouse)\b[^.]*\balready\b/
];

export function isExistingPickupMessage(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return false;
  }
  const text = raw.toLowerCase();
  return (
    !NOT_A_PICKUP_PATTERNS.some((pattern) => pattern.test(text)) &&
    EXISTING_PICKUP_PATTERNS.some((pattern) => pattern.test(text))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads the "already scheduled" signal from a provider JSON body: the explicit `pr_exist`
 * flag (Delhivery) or a message in one of the known text fields, at the top level or inside
 * `response` / `data`. Nothing else in the body is searched.
 */
export function payloadIndicatesExistingPickup(payload: Record<string, unknown>): boolean {
  if (payload.pr_exist === true || payload.pr_exist === 'true') {
    return true;
  }
  const textFields = ['message', 'error', 'rmk', 'remarks', 'detail', 'reason', 'data'];
  for (const source of [payload, payload.response, payload.data]) {
    if (!isRecord(source)) {
      continue;
    }
    for (const field of textFields) {
      const value = source[field];
      const texts = Array.isArray(value) ? value : [value];
      if (texts.some((text) => isExistingPickupMessage(text))) {
        return true;
      }
    }
  }
  return false;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Reads the start of the slot a courier names in its own words, e.g. Delhivery's
 * "...Already Exist for 16 Jun in slot 18:00 - 21:00" (IST). Null when it names none.
 */
export function parsePickupSlot(raw: unknown, now: Date = new Date()): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = raw.match(/\bfor\s+(\d{1,2})\s+([a-z]{3})[a-z]*\s+(?:(\d{4})\s+)?in\s+slot\s+(\d{1,2}):(\d{2})/i);
  const month = match?.[2] ? MONTHS.indexOf(match[2].toLowerCase()) : -1;
  if (!match || month < 0) {
    return null;
  }
  const pad = (value: string | number | undefined) => String(value).padStart(2, '0');
  const slotIn = (year: number) =>
    new Date(`${year}-${pad(month + 1)}-${pad(match[1])}T${pad(match[4])}:${match[5]}:00+05:30`);
  let slot = slotIn(match[3] ? Number(match[3]) : now.getUTCFullYear());
  // No year in the text: "2 Jan" read in late December is next year.
  if (!match[3] && slot.getTime() < now.getTime() - 180 * 24 * 60 * 60 * 1000) {
    slot = slotIn(now.getUTCFullYear() + 1);
  }
  return Number.isNaN(slot.getTime()) ? null : slot.toISOString();
}

/**
 * Shiprocket rejects `/courier/generate/pickup` with HTTP 400 "Invalid Status
 * for pickup generation" when the shipment is no longer in a state where a NEW
 * pickup request can be raised — in practice because a pickup is already
 * arranged for it (it sits in an open Pickup ID / manifest) or because it has
 * already been collected.
 *
 * Unlike the phrasings in EXISTING_PICKUP_PATTERNS this message does NOT prove
 * a pickup exists, so it must never flip the shipment's `pickupScheduledDate`
 * green. It is still not a system failure: nothing is wrong on our side and
 * nothing was changed, so it is reported as a plain, explained rejection rather
 * than an INTERNAL_ERROR.
 */
const PICKUP_NOT_APPLICABLE_PATTERNS: RegExp[] = [
  /invalid status for pickup/,
  /pickup.*not.*(?:allowed|applicable|possible)/,
  /cannot generate pickup/
];

export function isPickupNotApplicableMessage(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return false;
  }
  const text = raw.toLowerCase();
  return PICKUP_NOT_APPLICABLE_PATTERNS.some((pattern) => pattern.test(text));
}
