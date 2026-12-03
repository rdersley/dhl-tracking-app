// Pure helpers for the DHL scheduler. No Forge imports, so they can be unit-tested.

// Jira statuses whose tickets are still with DHL. Only these are tracked.
export const DEFAULT_TRACKED_STATUSES = [
  "Dispatched to Customer",
  "Out for Delivery",
  "Delivery Awaiting Collection",
  "Delivery On Hold",
  "Delivery Failed",
];

export function jqlString(value) {
  return `"${String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Trimmed, de-duplicated (case-insensitive) status names. An empty or missing
// list falls back to the defaults so the scheduler never searches every ticket.
export function cleanTrackedStatuses(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const cleaned = [];
  for (const raw of list) {
    const name = String(raw ?? "").trim().slice(0, 100);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    cleaned.push(name);
  }
  return cleaned.length ? cleaned : [...DEFAULT_TRACKED_STATUSES];
}

export function buildEligibleJql(config = {}) {
  const fields = config.fields || {};
  if (!fields.tracking) throw new Error("Tracking number field is not configured.");

  let jql = `${jqlString(fields.tracking)} IS NOT EMPTY AND project = ${jqlString(config.projectKey)}`;

  if (fields.client && config.clients?.length) {
    jql += ` AND ${jqlString(fields.client)} IN (${config.clients.map(jqlString).join(", ")})`;
  }

  const statuses = cleanTrackedStatuses(config.trackedStatuses);
  jql += ` AND status IN (${statuses.map(jqlString).join(", ")})`;

  const terminalDeliveryValues = (config.statusMappings || [])
    .filter((mapping) => mapping?.terminal && mapping?.deliveryStatus)
    .map((mapping) => mapping.deliveryStatus);

  if (fields.deliveryStatus && terminalDeliveryValues.length) {
    jql += ` AND (${jqlString(fields.deliveryStatus)} IS EMPTY OR ${jqlString(fields.deliveryStatus)} NOT IN (${terminalDeliveryValues.map(jqlString).join(", ")}))`;
  }

  return jql;
}

// Never-checked tickets first, then the longest since their last DHL check.
// Ties keep a stable order by issue key so every ticket gets a turn.
export function sortByLastCheck(issues = [], lastCheckField) {
  const time = (issue) => {
    const raw = lastCheckField ? issue?.fields?.[lastCheckField] : null;
    const parsed = raw ? Date.parse(raw) : NaN;
    return Number.isNaN(parsed) ? -Infinity : parsed;
  };
  const keyNumber = (issue) => Number(String(issue?.key || "").split("-")[1]) || 0;
  return [...issues].sort((a, b) => (time(a) - time(b)) || (keyNumber(a) - keyNumber(b)));
}

// DHL Unified Tracking puts the signer under details.proofOfDelivery.signed
// (a person: name, or givenName/familyName). Older fallbacks are kept.
export function signedForName(shipment = {}, latestEvent = {}) {
  const signed = shipment?.details?.proofOfDelivery?.signed;
  const fromPerson = (person) => {
    if (!person) return "";
    if (typeof person === "string") return person.trim();
    const full = String(person.name || "").trim();
    if (full) return full;
    return [person.givenName, person.familyName].map((part) => String(part || "").trim()).filter(Boolean).join(" ");
  };
  return fromPerson(signed)
    || String(shipment?.proofOfDelivery?.recipientName || "").trim()
    || String(latestEvent?.receiverName || "").trim()
    || String(latestEvent?.signature || "").trim()
    || "Unknown";
}

// Links DHL gives for the proof of delivery, if any.
export function proofOfDeliveryLinks(shipment = {}) {
  const pod = shipment?.details?.proofOfDelivery || {};
  return {
    signatureUrl: typeof pod.signatureUrl === "string" ? pod.signatureUrl : "",
    documentUrl: typeof pod.documentUrl === "string" ? pod.documentUrl : "",
  };
}

// ---------------------------------------------------------------------------
// Returned to sender → new HW ticket

// Fields that belong to the failed shipment (or to Jira itself) and must not be
// copied onto the re-send ticket.
export const RESEND_SKIP_FIELDS = new Set([
  "summary", "description", "project", "issuetype", "status", "resolution", "resolutiondate",
  "issuelinks", "attachment", "comment", "worklog", "subtasks", "watches", "votes", "created",
  "updated", "creator", "reporter", "assignee", "timetracking", "statuscategorychangedate", "lastViewed",
  "customfield_10417", // Tracking Number
  "customfield_10433", // Date Sent
  "customfield_10434", // Date Delivered
  "customfield_10442", // Signed for by
  "customfield_10444", // Delivery Method
  "customfield_10779", // Delivery Failed Reason
  "customfield_11952", // Delivery Status
  "customfield_14400", // Last DHL Check
  "customfield_10437", "customfield_10438", "customfield_10439", // replacement device IDs (new device will be scanned)
]);

const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

// Converts a value read from GET /issue into the shape POST /issue accepts.
// Returns undefined for values that should not be sent.
export function toCreateValue(value) {
  if (value === null || value === undefined || value === "") return undefined;
  if (Array.isArray(value)) {
    const items = value.map(toCreateValue).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (typeof value !== "object") return value;
  if (value.type === "doc" && Array.isArray(value.content)) return value; // ADF text
  if (value.accountId) return value.displayName === "Unassigned" ? undefined : { accountId: value.accountId };
  if (value.id !== undefined && (value.value !== undefined || value.name !== undefined || value.self)) {
    const out = { id: String(value.id) };
    if (value.child) {
      const child = toCreateValue(value.child);
      if (child) out.child = child;
    }
    return out;
  }
  return undefined; // unknown object shapes (SLA, progress, request type …)
}

// Copies the old HW ticket's values for the fields the create screen allows.
export function buildResendFields(oldFields = {}, creatableIds = [], skip = RESEND_SKIP_FIELDS) {
  const fields = {};
  for (const id of creatableIds) {
    if (skip.has(id)) continue;
    const value = toCreateValue(oldFields[id]);
    if (value !== undefined) fields[id] = value;
  }
  return fields;
}

export const RESEND_PREFIX = "RESEND (returned to sender) - ";

export function resendSummary(oldSummary = "") {
  const base = String(oldSummary || "").trim().replace(/^RESEND \(returned to sender\) - /i, "");
  return `${RESEND_PREFIX}${base}`.slice(0, 254);
}

function adfParagraphs(lines) {
  return {
    type: "doc",
    version: 1,
    content: lines.map((text) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] })),
  };
}

// Embedded images/files point at the old ticket's attachments, which Jira
// rejects on create. Drop them (and any node left empty) from copied ADF.
const MEDIA_NODES = new Set(["media", "mediaSingle", "mediaGroup", "mediaInline"]);
export function stripMedia(nodes = []) {
  const out = [];
  for (const node of nodes || []) {
    if (!node || MEDIA_NODES.has(node.type)) continue;
    if (Array.isArray(node.content)) {
      const content = stripMedia(node.content);
      if (!content.length && node.type !== "paragraph") continue;
      out.push({ ...node, content });
    } else {
      out.push(node);
    }
  }
  return out;
}

export function resendDescription({ oldHwKey, sdKey, trackingNumber, dhlDescription, oldDescription }) {
  const intro = adfParagraphs([
    `The previous shipment for ${oldHwKey} was returned to sender by DHL (tracking ${trackingNumber}).`,
    dhlDescription ? `DHL: ${dhlDescription}` : "",
    `Please prepare and send a new device. Service desk ticket: ${sdKey}.`,
    "Check the delivery address with the customer before dispatch.",
  ].filter((line, index) => index !== 1 || line));
  if (oldDescription?.type === "doc" && Array.isArray(oldDescription.content) && oldDescription.content.length) {
    const kept = stripMedia(oldDescription.content);
    if (kept.length) intro.content.push({ type: "rule" }, ...kept);
  }
  return intro;
}

// Picks the HW ticket linked to the SD ticket: same tracking number first,
// otherwise the most recently created/highest-numbered HW link.
export function pickLinkedHardwareKey(issueLinks = [], hwProjectKey = "HW", trackingByKey = {}, trackingNumber = "") {
  const prefix = `${String(hwProjectKey || "HW").trim().toUpperCase()}-`;
  const keys = [];
  for (const link of issueLinks || []) {
    const other = link?.inwardIssue?.key || link?.outwardIssue?.key;
    if (other && ISSUE_KEY.test(other) && other.startsWith(prefix) && !keys.includes(other)) keys.push(other);
  }
  if (!keys.length) return null;
  const wanted = String(trackingNumber || "").trim();
  const sameTracking = wanted ? keys.find((key) => String(trackingByKey[key] || "").trim() === wanted) : null;
  if (sameTracking) return sameTracking;
  return [...keys].sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))[0];
}

// Terminal markers are per shipment so a re-send on the same SD ticket is tracked again.
// Bare keys written by older versions still count as terminal.
export function terminalMarker(issueKey, trackingNumber) {
  return `${issueKey}::${String(trackingNumber || "").trim()}`;
}

export function isTerminal(set, issueKey, trackingNumber) {
  return set.has(terminalMarker(issueKey, trackingNumber)) || set.has(issueKey);
}
