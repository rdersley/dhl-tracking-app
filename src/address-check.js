// Address check: runs when the address form's automation comment (or #check-address) is added.
import api, { route, fetch } from "@forge/api";
import { kvs } from "@forge/kvs";
import {
  adfToText,
  cityMatches,
  formatReport,
  isOwnReport,
  lookupPostcode,
  mergeAddressCheck,
  offlineChecks,
  readAddress,
  ZIPPOPOTAM_COUNTRIES,
} from "./address-core.mjs";
import { createResendTicket, transitionTo } from "./resend.js";

export const RESEND_COMMAND = "#resend-hw";

const CONFIG_KEY = "dhl-tracking-config";
const ACTIVITY_LOG_KEY = "dhl-activity-log";
export const MYDHL_KEY_SECRET = "mydhl-api-key";
export const MYDHL_SECRET_SECRET = "mydhl-api-secret";
const MYDHL_URLS = {
  test: "https://express.api.dhl.com/mydhlapi/test",
  production: "https://express.api.dhl.com/mydhlapi",
};

async function jira(path, options = {}) {
  const response = await api.asApp().requestJira(path, {
    ...options,
    headers: { Accept: "application/json", "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { ok: response.ok, status: response.status, data, text };
}

async function logActivity(level, action, details, issueKey) {
  try {
    const log = (await kvs.get(ACTIVITY_LOG_KEY)) || [];
    log.unshift({ timestamp: new Date().toISOString(), level, action, details, issueKey });
    await kvs.set(ACTIVITY_LOG_KEY, log.slice(0, 100));
  } catch (error) {
    console.log(`Activity log write failed: ${String(error)}`);
  }
}

async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers: { Accept: "application/json", ...headers } });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { ok: response.ok, status: response.status, data };
}

// UK (incl. Northern Ireland): postcodes.io, free and open.
async function checkUk(address) {
  const pc = encodeURIComponent(address.postcode.replace(/\s+/g, ""));
  const live = await getJson(`https://api.postcodes.io/postcodes/${pc}`);
  if (live.ok) return { problems: [], source: "postcodes.io (UK postcode exists)" };
  if (live.status === 404) {
    const old = await getJson(`https://api.postcodes.io/terminated_postcodes/${pc}`);
    if (old.ok) {
      const text = `Postcode "${address.postcode}" is no longer in use.`;
      return { problems: [text], crew: [text], source: "postcodes.io" };
    }
    const text = `Postcode "${address.postcode}" was not found in the UK postcode list.`;
    return { problems: [text], crew: [text], source: "postcodes.io" };
  }
  return { problems: [], notes: [`UK postcode lookup unavailable (${live.status}), not checked.`], source: "" };
}

// Most EU countries: Zippopotam (free, GeoNames data). A miss is a soft warning because the list has gaps.
async function checkZippopotam(address) {
  const pc = lookupPostcode(address.countryCode, address.postcode);
  const result = await getJson(`https://api.zippopotam.us/${address.countryCode.toLowerCase()}/${encodeURIComponent(pc)}`);
  if (result.status === 404) {
    return {
      problems: [`Postcode "${address.postcode}" was not found in the free ${address.countryName} postcode list. Please double-check it (the list has some gaps).`],
      source: "Zippopotam postcode list",
    };
  }
  if (!result.ok) return { problems: [], notes: [`Postcode lookup unavailable (${result.status}), not checked.`], source: "" };
  const places = (result.data?.places || []).map((p) => ({ name: p["place name"], state: p.state }));
  if (address.city && places.length && !cityMatches(address.city, places)) {
    const listed = [...new Set(places.map((p) => p.name))].slice(0, 4).join(", ");
    return {
      crew: [`Postcode "${address.postcode}" does not match the town "${address.city}" (our records show ${listed}).`],
      problems: [`Postcode "${address.postcode}" belongs to ${listed}${places[0]?.state ? ` (${places[0].state})` : ""}, but the city entered is "${address.city}". Fine if it's a district of the same town; otherwise check the postcode.`],
      source: "Zippopotam postcode list",
    };
  }
  return { problems: [], source: "Zippopotam postcode list (postcode matches city)" };
}

// MyDHL API address-validate: can DHL deliver to this postcode/city?
async function checkDhl(address, settings) {
  const key = await kvs.getSecret(MYDHL_KEY_SECRET);
  const secret = await kvs.getSecret(MYDHL_SECRET_SECRET);
  if (!key || !secret) return null;
  const base = MYDHL_URLS[settings.dhl?.environment] || MYDHL_URLS.test;
  const params = new URLSearchParams({
    type: "delivery",
    countryCode: address.countryCode,
    cityName: address.city,
    strictValidation: "true",
  });
  if (address.postcode) params.set("postalCode", address.postcode.trim());
  const auth = Buffer.from(`${key}:${secret}`).toString("base64");
  const result = await getJson(`${base}/address-validate?${params}`, { Authorization: `Basic ${auth}` });
  if (result.ok) return { problems: [], source: "DHL Express address validation (DHL delivers to this postcode and city)" };
  if (result.status === 400 || result.status === 404 || result.status === 422) {
    const detail = result.data?.detail || result.data?.title || "address not recognised";
    return {
      problems: [`DHL could not validate this postcode and city: ${String(detail).slice(0, 200)}`],
      crew: [`Our courier could not confirm postcode "${address.postcode}" for "${address.city}".`],
      source: "DHL Express address validation",
    };
  }
  // Auth/limit/outage: fall back to the free checks, but say why.
  const why = result.data?.detail || result.data?.title || result.data?.message || "";
  console.warn(`MyDHL address-validate HTTP ${result.status} ${String(why).slice(0, 200)}`);
  return { unavailable: `DHL address check unavailable (HTTP ${result.status}${why ? `: ${String(why).slice(0, 120)}` : ""}); used the free postcode list instead.` };
}

export async function checkAddress(issueKey, settings) {
  const ids = settings.fields;
  const issue = await jira(route`/rest/api/3/issue/${issueKey}?fields=${Object.values(ids).filter(Boolean).join(",")}`);
  if (!issue.ok) throw new Error(`Could not read ${issueKey} (${issue.status})`);
  const address = readAddress(issue.data?.fields || {}, ids);
  const { problems, notes } = offlineChecks(address);
  // Problems clear enough to ask the crew member about (soft ones are for agents only).
  const crew = [...problems];

  let online = null;
  const formatOk = address.postcode && !problems.some((p) => p.includes("Postcode") || p.includes("Eircode"));
  if (address.countryCode && address.city) {
    if (settings.dhl?.enabled) {
      try {
        online = await checkDhl(address, settings);
        if (online?.unavailable) { notes.push(online.unavailable); online = null; }
        else if (!online) notes.push("DHL check skipped: no MyDHL credentials saved.");
      } catch (error) {
        notes.push(`DHL check failed: ${String(error).slice(0, 120)}`);
      }
    }
    if (!online && formatOk) {
      try {
        if (address.countryCode === "GB") online = await checkUk(address);
        else if (ZIPPOPOTAM_COUNTRIES.has(address.countryCode)) online = await checkZippopotam(address);
      } catch (error) {
        notes.push(`Postcode lookup failed: ${String(error).slice(0, 120)}`);
      }
    }
  }
  if (online) {
    problems.push(...(online.problems || []));
    crew.push(...(online.crew || []));
    notes.push(...(online.notes || []));
  } else if (address.countryCode && formatOk && !["IE", "MT"].includes(address.countryCode)) {
    notes.push(`The postcode format was checked, but not against a postcode list for ${address.countryName}.`);
  }

  return { address, problems, crew, notes, source: online?.source || "" };
}

async function addInternalComment(issueKey, text) {
  const sd = await jira(route`/rest/servicedeskapi/request/${issueKey}/comment`, {
    method: "POST",
    body: JSON.stringify({ public: false, body: text }),
  });
  if (sd.ok) return true;
  const plain = await jira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: "POST",
    body: JSON.stringify({
      body: { type: "doc", version: 1, content: text.split("\n").map((line) => ({ type: "paragraph", content: line ? [{ type: "text", text: line }] : [] })) },
    }),
  });
  return plain.ok;
}

function crewMessage(name, crewProblems, signature) {
  return [
    `Hello ${name || ""},`.replace(" ,", ","),
    "",
    "Before we send your replacement device, please check the delivery address on your request. Our courier may not be able to deliver to it:",
    ...crewProblems.map((p) => `• ${p}`),
    "",
    "Please reply to this message with your full, correct address: street, town, postcode and country, plus a phone number with country code. If the address is correct, reply \"Address correct\".",
    "",
    signature || "Retail inMotion Service Desk",
  ].join("\n");
}

async function addPublicComment(issueKey, text) {
  const result = await jira(route`/rest/servicedeskapi/request/${issueKey}/comment`, {
    method: "POST",
    body: JSON.stringify({ public: true, body: text }),
  });
  return result.ok ? null : `crew message failed (${result.status})`;
}

async function setLabel(issueKey, label, present) {
  if (!label) return;
  await jira(route`/rest/api/3/issue/${issueKey}`, {
    method: "PUT",
    body: JSON.stringify({ update: { labels: [present ? { add: label } : { remove: label }] } }),
  });
}

// Agent comments #resend-hw: create the re-send HW ticket by hand (e.g. if the automatic one failed).
async function manualResend(issueKey, saved) {
  const trackingField = saved.fields?.tracking;
  try {
    if (!trackingField) throw new Error("Tracking number field is not configured.");
    const sd = await jira(route`/rest/api/3/issue/${issueKey}?fields=${trackingField}`);
    const trackingNumber = String(sd.data?.fields?.[trackingField] || "").trim();
    if (!trackingNumber) throw new Error("This ticket has no tracking number.");
    const result = await createResendTicket({
      sdKey: issueKey,
      trackingNumber,
      dhlDescription: "",
      config: { ...saved, resend: { hardwareProjectKey: "HW", hwLinkType: "Cloners", sdLinkType: "Problem/Incident", sdStatusAfterResend: "Sent to Hardware", ...(saved.resend || {}) } },
      log: (line) => console.log(line),
    });
    if (result.created) {
      await logActivity("info", "Re-send HW ticket created (#resend-hw)", `${result.newKey} created from ${result.oldHwKey}.${result.warnings.length ? " " + result.warnings.join(" ") : ""}`, issueKey);
      console.log(`🔁 ${issueKey}: #resend-hw created ${result.newKey} from ${result.oldHwKey}`);
    } else {
      await addInternalComment(issueKey, `⚠️ Address check: #resend-hw did not create a ticket. ${result.reason}`);
      await logActivity("warning", "Re-send HW ticket not created (#resend-hw)", result.reason, issueKey);
    }
  } catch (error) {
    await addInternalComment(issueKey, `⚠️ Address check: #resend-hw failed. ${String(error).slice(0, 300)}`);
    await logActivity("error", "Re-send HW ticket failed (#resend-hw)", String(error).slice(0, 400), issueKey);
  }
}

export async function run(event) {
  const issueKey = event?.issue?.key;
  const commentId = event?.comment?.id;
  if (!issueKey) return;

  const saved = (await kvs.get(CONFIG_KEY)) || {};
  const settings = mergeAddressCheck(saved.addressCheck);
  if (!settings.enabled) return;
  const projectKey = saved.projectKey || "SD";
  if (!issueKey.startsWith(`${projectKey}-`)) return;

  let text = adfToText(event?.comment?.body);
  if (!text && commentId) {
    const comment = await jira(route`/rest/api/3/issue/${issueKey}/comment/${commentId}`);
    text = adfToText(comment.data?.body);
  }
  if (!text || isOwnReport(text)) return;
  const lower = text.toLowerCase();

  if (lower.includes(RESEND_COMMAND)) {
    await manualResend(issueKey, saved);
    return;
  }
  const triggered = (settings.triggerText && lower.includes(settings.triggerText.toLowerCase()))
    || (settings.command && lower.includes(settings.command.toLowerCase()));
  if (!triggered) return;
  await runCheck(issueKey, settings, { notifyCrew: settings.notifyCrew !== false });
}

// Checks one ticket, posts the internal note and label, and (optionally) messages the crew.
export async function runCheck(issueKey, settings, { notifyCrew }) {
  try {
    const result = await checkAddress(issueKey, settings);
    const report = formatReport({ ...result, command: settings.command });
    await addInternalComment(issueKey, report);
    await setLabel(issueKey, settings.failLabel, result.problems.length > 0);

    const extra = [];
    if (result.crew.length && notifyCrew) {
      const reporter = await jira(route`/rest/api/3/issue/${issueKey}?fields=reporter`);
      const name = reporter.data?.fields?.reporter?.displayName || "";
      const error = await addPublicComment(issueKey, crewMessage(name, result.crew, settings.signature));
      extra.push(error || "Crew member asked to confirm the address.");
      if (!error && settings.statusOnFail) {
        const moveError = await transitionTo(issueKey, settings.statusOnFail);
        extra.push(moveError ? `Not moved to ${settings.statusOnFail}: ${moveError}.` : `Moved to ${settings.statusOnFail}.`);
      }
    }
    await logActivity(
      result.problems.length ? "warning" : "info",
      result.problems.length ? "Address check failed" : "Address check passed",
      result.problems.length ? [...result.problems, ...extra].join(" ").slice(0, 400) : (result.source || "Format checks passed."),
      issueKey,
    );
    console.log(`📮 Address check ${issueKey}: ${result.problems.length ? `${result.problems.length} problem(s)` : "passed"}`);
    return { key: issueKey, passed: !result.problems.length, problems: result.problems };
  } catch (error) {
    console.log(`❌ Address check ${issueKey} failed: ${String(error)}`);
    await logActivity("error", "Address check error", String(error).slice(0, 400), issueKey);
    return { key: issueKey, error: String(error).slice(0, 200) };
  }
}

