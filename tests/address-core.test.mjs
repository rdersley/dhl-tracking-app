import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeAddressCheck,
  adfToText, cityMatches, countryCode, formatReport, isOwnReport, lookupPostcode, offlineChecks, readAddress,
} from "../src/address-core.mjs";

test("countryCode maps form names, ISO long names and codes", () => {
  assert.equal(countryCode({ value: "United Kingdom of Great Britain and Northern Ireland (the)" }), "GB");
  assert.equal(countryCode({ value: "Italy" }), "IT");
  assert.equal(countryCode("Netherlands (Kingdom of the)"), "NL");
  assert.equal(countryCode("Moldova (the Republic of)"), "MD");
  assert.equal(countryCode("pt"), "PT");
  assert.equal(countryCode(""), "");
});

test("lookupPostcode normalises for the postcode list", () => {
  assert.equal(lookupPostcode("PL", "00001"), "00-001");
  assert.equal(lookupPostcode("PT", "1000001"), "1000-001");
  assert.equal(lookupPostcode("NL", "1118 cp"), "1118");
  assert.equal(lookupPostcode("IT", " 00184 "), "00184");
});

test("cityMatches handles English names, accents, districts and regions", () => {
  assert.ok(cityMatches("Rome", [{ name: "Roma", state: "Lazio" }]));
  assert.ok(cityMatches("Malaga", [{ name: "Málaga", state: "Andalucia" }]));
  assert.ok(cityMatches("Krakow", [{ name: "Kraków", state: "Malopolskie" }]));
  assert.ok(cityMatches("Charleroi", [{ name: "Charleroi Gosselies", state: "Hainaut" }]));
  assert.ok(cityMatches("Madrid", [{ name: "Barajas", state: "Madrid" }]));
  assert.ok(!cityMatches("Bergamo", [{ name: "Roma", state: "Lazio" }]));
});

const ids = { address1: "a1", address2: "a2", city: "c", postcode: "p", country: "co", phone: "ph" };

test("offlineChecks passes a complete address", () => {
  const address = readAddress({ a1: "1 Test Street", c: "Roma", p: "00184", co: { value: "Italy" }, ph: 393001234567 }, ids);
  assert.deepEqual(offlineChecks(address).problems, []);
});

test("offlineChecks flags bad postcode, missing Eircode and short phone", () => {
  const be = readAddress({ a1: "x", c: "Brussels", p: "1/000", co: { value: "Belgium" }, ph: 32123456789 }, ids);
  assert.match(offlineChecks(be).problems[0], /usual Belgium format/);
  const ie = readAddress({ a1: "x", c: "Dublin", p: "", co: { value: "Ireland" }, ph: 353870000000 }, ids);
  assert.match(offlineChecks(ie).problems[0], /Eircode/);
  const short = readAddress({ a1: "x", c: "Roma", p: "00184", co: { value: "Italy" }, ph: 8700000 }, ids);
  assert.match(offlineChecks(short).problems[0], /only 7 digits/);
});

test("valid Eircode and UK postcode pass format checks", () => {
  const ie = readAddress({ a1: "x", c: "Dublin", p: "D02 X285", co: { value: "Ireland" }, ph: 353870000000 }, ids);
  assert.deepEqual(offlineChecks(ie).problems, []);
  const gb = readAddress({ a1: "x", c: "London", p: "SW1A 1AA", co: { value: "United Kingdom of Great Britain and Northern Ireland (the)" }, ph: 447700900000 }, ids);
  assert.deepEqual(offlineChecks(gb).problems, []);
});

test("report text and own-report detection", () => {
  const address = { postcode: "00184", city: "Roma", countryName: "Italy" };
  const ok = formatReport({ address, problems: [], notes: [], source: "x", command: "#check-address" });
  const bad = formatReport({ address, problems: ["Bad"], notes: [], source: "", command: "#check-address" });
  assert.ok(isOwnReport(ok) && isOwnReport(bad));
  assert.match(bad, /#check-address/);
  assert.ok(!isOwnReport("Address Details added please send to Hardware"));
});

test("adfToText reads comment bodies", () => {
  const adf = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Address Details added please send to Hardware" }] }] };
  assert.equal(adfToText(adf), "Address Details added please send to Hardware");
});

test("phone falls back to the old number field when the text field is empty", async () => {
  const { DEFAULT_ADDRESS_CHECK, mergeAddressCheck } = await import("../src/address-core.mjs");
  const f = DEFAULT_ADDRESS_CHECK.fields;
  assert.equal(readAddress({ [f.phoneFallback]: 353870000000 }, f).phone, "353870000000");
  assert.equal(readAddress({ [f.phone]: "+353 87 000 0000", [f.phoneFallback]: 1 }, f).phone, "+353 87 000 0000");
  assert.equal(mergeAddressCheck({ fields: { phone: "customfield_10782" } }).fields.phone, "customfield_15920");
});

test("mergeAddressCheck repairs blank field ids and the mangled label from the old save bug", () => {
  const merged = mergeAddressCheck({ failLabel: "addre--check-failed", fields: { address1: "", city: "", postcode: "customfield_99999" } });
  assert.equal(merged.failLabel, "address-check-failed");
  assert.equal(merged.fields.address1, "customfield_10775");
  assert.equal(merged.fields.city, "customfield_10784");
  assert.equal(merged.fields.postcode, "customfield_99999");
});
