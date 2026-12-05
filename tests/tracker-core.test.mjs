import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TRACKED_STATUSES,
  buildEligibleJql,
  cleanTrackedStatuses,
  proofOfDeliveryLinks,
  signedForName,
  sortByLastCheck,
} from "../src/tracker-core.mjs";

const liveConfig = {
  projectKey: "SD",
  fields: { tracking: "customfield_10417", client: "customfield_10115", lastDhlCheck: "customfield_14400" },
  clients: ["RYR - Ryanair", "RYS - Buzz", "LDA - Lauda "],
  statusMappings: [],
};

test("JQL only searches the tracked Jira statuses, including on hold and failed", () => {
  const jql = buildEligibleJql(liveConfig);
  assert.equal(
    jql,
    '"customfield_10417" IS NOT EMPTY AND project = "SD" AND "customfield_10115" IN ("RYR - Ryanair", "RYS - Buzz", "LDA - Lauda ") ' +
      'AND status IN ("Dispatched to Customer", "Out for Delivery", "Delivery Awaiting Collection", "Delivery On Hold", "Delivery Failed")',
  );
});

test("configured statuses replace the defaults and are escaped", () => {
  const jql = buildEligibleJql({ ...liveConfig, trackedStatuses: ['Odd "name"', "Dispatched to Customer"] });
  assert.match(jql, /status IN \("Odd \\"name\\"", "Dispatched to Customer"\)/);
});

test("empty or messy status lists fall back or de-duplicate", () => {
  assert.deepEqual(cleanTrackedStatuses([]), DEFAULT_TRACKED_STATUSES);
  assert.deepEqual(cleanTrackedStatuses(undefined), DEFAULT_TRACKED_STATUSES);
  assert.deepEqual(cleanTrackedStatuses([" A ", "a", "", null, "B"]), ["A", "B"]);
});

test("terminal Delivery Status values are excluded when mapped", () => {
  const jql = buildEligibleJql({
    ...liveConfig,
    fields: { ...liveConfig.fields, deliveryStatus: "customfield_11952" },
    statusMappings: [{ terminal: true, deliveryStatus: "Delivered" }, { terminal: false, deliveryStatus: "In Transit" }],
  });
  assert.match(jql, /AND \("customfield_11952" IS EMPTY OR "customfield_11952" NOT IN \("Delivered"\)\)$/);
});

test("never-checked tickets come first, then the oldest check", () => {
  const f = "customfield_14400";
  const issues = [
    { key: "SD-5", fields: { [f]: "2026-12-03T11:30:00.000+0000" } },
    { key: "SD-9", fields: {} },
    { key: "SD-2", fields: { [f]: "2026-11-01T10:00:00.000+0000" } },
    { key: "SD-3", fields: { [f]: null } },
  ];
  assert.deepEqual(sortByLastCheck(issues, f).map((i) => i.key), ["SD-3", "SD-9", "SD-2", "SD-5"]);
});

test("signed-for name is read from details.proofOfDelivery.signed", () => {
  assert.equal(signedForName({ details: { proofOfDelivery: { signed: { name: "J MURPHY" } } } }), "J MURPHY");
  assert.equal(signedForName({ details: { proofOfDelivery: { signed: { givenName: "Ann", familyName: "Byrne" } } } }), "Ann Byrne");
  assert.equal(signedForName({ proofOfDelivery: { recipientName: "Old Path" } }), "Old Path");
  assert.equal(signedForName({}, {}), "Unknown");
});

test("proof-of-delivery links are passed through when present", () => {
  assert.deepEqual(
    proofOfDeliveryLinks({ details: { proofOfDelivery: { signatureUrl: "https://x/s", documentUrl: "https://x/d" } } }),
    { signatureUrl: "https://x/s", documentUrl: "https://x/d" },
  );
  assert.deepEqual(proofOfDeliveryLinks({}), { signatureUrl: "", documentUrl: "" });
});

import {
  RESEND_PREFIX,
  buildResendFields,
  isTerminal,
  pickLinkedHardwareKey,
  resendDescription,
  resendSummary,
  terminalMarker,
  toCreateValue,
} from "../src/tracker-core.mjs";

test("re-send copies delivery details but not the failed shipment", () => {
  const old = {
    summary: "RYR - training course devices",
    customfield_10107: "TEST01",
    customfield_10695: { self: "x", value: "MAD", id: "12320" },
    customfield_10411: { self: "x", value: "Training Course - Device Set", id: "11439" },
    customfield_10775: "Unit 1, Example Business Park",
    customfield_10782: 353100000000,
    customfield_10402: 30,
    customfield_10115: { self: "x", value: "RYR - Ryanair", id: "10489" },
    customfield_10417: "1234567890",
    customfield_10433: "2026-11-09",
    customfield_10444: [{ self: "x", value: "DHL", id: "11630" }],
    customfield_10439: "BP50=TESTBP1^68:AA",
    customfield_10098: { accountId: "630b40a63310c2492b599759", displayName: "Unassigned" },
    customfield_10010: { requestType: { id: "1" }, currentStatus: {} },
    labels: ["urgent"],
    priority: { self: "x", name: "Major", id: "10002" },
    customfield_10776: null,
  };
  const fields = buildResendFields(old, Object.keys(old));
  assert.deepEqual(fields, {
    customfield_10107: "TEST01",
    customfield_10695: { id: "12320" },
    customfield_10411: { id: "11439" },
    customfield_10775: "Unit 1, Example Business Park",
    customfield_10782: 353100000000,
    customfield_10402: 30,
    customfield_10115: { id: "10489" },
    labels: ["urgent"],
    priority: { id: "10002" },
  });
});

test("only fields on the create screen are copied", () => {
  assert.deepEqual(buildResendFields({ customfield_1: "a", customfield_2: "b" }, ["customfield_2"]), { customfield_2: "b" });
});

test("cascading selects and users convert to create shape", () => {
  assert.deepEqual(toCreateValue({ id: 1, value: "A", child: { id: 2, value: "B" } }), { id: "1", child: { id: "2" } });
  assert.deepEqual(toCreateValue({ accountId: "abc", displayName: "Pat" }), { accountId: "abc" });
});

test("summary is prefixed once", () => {
  assert.equal(resendSummary("RYR - PED"), `${RESEND_PREFIX}RYR - PED`);
  assert.equal(resendSummary(`${RESEND_PREFIX}RYR - PED`), `${RESEND_PREFIX}RYR - PED`);
});

test("description explains the return and keeps the original text", () => {
  const doc = resendDescription({
    oldHwKey: "HW-1", sdKey: "SD-2", trackingNumber: "123", dhlDescription: "Returned to shipper",
    oldDescription: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Original" }] }] },
  });
  const text = JSON.stringify(doc);
  assert.match(text, /HW-1 was returned to sender by DHL \(tracking 123\)/);
  assert.match(text, /DHL: Returned to shipper/);
  assert.match(text, /"rule"/);
  assert.match(text, /Original/);
});

test("the linked HW ticket with the same tracking number is chosen", () => {
  const links = [
    { inwardIssue: { key: "HW-10" } },
    { outwardIssue: { key: "HW-20" } },
    { outwardIssue: { key: "CS-5" } },
  ];
  assert.equal(pickLinkedHardwareKey(links, "HW", { "HW-10": "999", "HW-20": "111" }, "999"), "HW-10");
  assert.equal(pickLinkedHardwareKey(links, "HW", {}, "555"), "HW-20");
  assert.equal(pickLinkedHardwareKey([{ outwardIssue: { key: "CS-1" } }], "HW"), null);
});

test("terminal markers are per shipment, old bare keys still count", () => {
  const set = new Set([terminalMarker("SD-1", "111"), "SD-9"]);
  assert.equal(isTerminal(set, "SD-1", "111"), true);
  assert.equal(isTerminal(set, "SD-1", "222"), false);
  assert.equal(isTerminal(set, "SD-9", "anything"), true);
});

test("embedded images are removed from the copied description", async () => {
  const { resendDescription } = await import("../src/tracker-core.mjs");
  const old = { type: "doc", version: 1, content: [
    { type: "paragraph", content: [{ type: "text", text: "Keep me" }] },
    { type: "mediaSingle", content: [{ type: "media", attrs: { id: "x", type: "file" } }] },
    { type: "bulletList", content: [{ type: "listItem", content: [{ type: "mediaGroup", content: [{ type: "media" }] }] }] },
  ] };
  const text = JSON.stringify(resendDescription({ oldHwKey: "HW-1", sdKey: "SD-1", trackingNumber: "1", oldDescription: old }));
  assert.ok(text.includes("Keep me"));
  assert.ok(!text.includes("media"));
  assert.ok(!text.includes("bulletList"));
});
