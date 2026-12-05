import { makeResolver } from "@forge/resolver";
import api, { route } from "@forge/api";
import { kvs } from "@forge/kvs";
import { DEFAULT_TRACKED_STATUSES, cleanTrackedStatuses } from "./tracker-core.mjs";
import { mergeAddressCheck } from "./address-core.mjs";
import { MYDHL_KEY_SECRET, MYDHL_SECRET_SECRET, runCheck } from "./address-check.js";

const CONFIG_KEY = "dhl-tracking-config";
const ACTIVITY_LOG_KEY = "dhl-activity-log";
const DHL_API_KEY_SECRET = "dhl-api-key";
const DHL_DEFAULT_URL = "https://api-eu.dhl.com/track/shipments";

const STANDARD_DHL_CATEGORIES = [
  { category: "pickedUp", label: "Picked Up", terminal: false },
  { category: "inTransit", label: "In Transit", terminal: false },
  { category: "outForDelivery", label: "Out for Delivery", terminal: false },
  { category: "awaitingCollection", label: "Awaiting Collection", terminal: false },
  { category: "onHold", label: "On Hold / Exception", terminal: false },
  { category: "customsDelay", label: "Customs / Clearance Delay", terminal: false },
  { category: "deliveryFailed", label: "Delivery Attempted / Failed", terminal: false },
  { category: "returnedToSender", label: "Returned to Sender", terminal: true },
  { category: "delivered", label: "Delivered", terminal: true },
  { category: "unknown", label: "Unknown / Other", terminal: false }
];

const DEFAULT_CONFIG = {
  enabled: true,
  projectKey: "SD",
  minDaysSinceSent: 0,
  maxPerRun: 3,
  dhlBaseUrl: DHL_DEFAULT_URL,
  fields: {
    tracking: "",
    deliveryStatus: "",
    deliveryDate: "",
    signedFor: "",
    dateSent: "",
    lastDhlCheck: "",
    client: ""
  },
  clients: [],
  trackedStatuses: DEFAULT_TRACKED_STATUSES,
  resend: {
    enabled: true,
    hardwareProjectKey: "HW",
    hwLinkType: "Cloners",
    sdLinkType: "Problem/Incident",
    sdStatusAfterResend: "Sent to Hardware"
  },
  additionalFieldMappings: [],
  statusMappings: [],
  comments: { enabled: true }
};

function categoryRows(savedRows = []) {
  return STANDARD_DHL_CATEGORIES.map((standard) => {
    const existing = (savedRows || []).find((row) =>
      row?.category === standard.category ||
      String(row?.dhlText || "").trim().toLowerCase() === standard.label.toLowerCase()
    ) || {};
    return {
      category: standard.category,
      label: standard.label,
      jiraStatus: existing.jiraStatus || "",
      deliveryStatus: existing.deliveryStatus || "",
      enabled: existing.enabled !== false,
      terminal: existing.terminal ?? standard.terminal,
      commentTemplate: existing.commentTemplate || ""
    };
  });
}

function mergeConfig(saved = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    fields: { ...DEFAULT_CONFIG.fields, ...(saved.fields || {}) },
    additionalFieldMappings: Array.isArray(saved.additionalFieldMappings)
      ? saved.additionalFieldMappings.filter((row) => row?.dhlPath || row?.jiraFieldId)
      : [],
    statusMappings: categoryRows(saved.statusMappings),
    trackedStatuses: cleanTrackedStatuses(saved.trackedStatuses),
    resend: { ...DEFAULT_CONFIG.resend, ...(saved.resend || {}) },
    addressCheck: mergeAddressCheck(saved.addressCheck),
    comments: { ...DEFAULT_CONFIG.comments, ...(saved.comments || {}) }
  };
}

async function getConfig() {
  return mergeConfig((await kvs.get(CONFIG_KEY)) || {});
}

function flattenObject(value, prefix = "", out = {}) {
  if (value === null || value === undefined) return out;
  if (Array.isArray(value)) {
    value.slice(0, 10).forEach((item, index) => {
      flattenObject(item, prefix ? `${prefix}.${index}` : String(index), out);
    });
    return out;
  }
  if (typeof value === "object") {
    Object.entries(value).forEach(([key, child]) => {
      flattenObject(child, prefix ? `${prefix}.${key}` : key, out);
    });
    return out;
  }
  out[prefix] = String(value);
  return out;
}

async function fetchDhlShipment(config, trackingNumber) {
  const apiKey = await kvs.getSecret(DHL_API_KEY_SECRET);
  if (!apiKey) throw new Error("Save a DHL API key first.");

  const response = await api.fetch(
    `${config.dhlBaseUrl || DHL_DEFAULT_URL}?trackingNumber=${encodeURIComponent(trackingNumber)}`,
    {
      method: "GET",
      headers: { "DHL-API-Key": apiKey, Accept: "application/json" }
    }
  );

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`DHL returned HTTP ${response.status}: ${text.slice(0, 800)}`);
  }

  const data = JSON.parse(text);
  return data?.shipments?.[0] || null;
}

function usefulPreviewFields(shipment) {
  const flat = flattenObject(shipment);
  const preferred = [
    "id",
    "service",
    "status.status",
    "status.statusCode",
    "status.description",
    "status.timestamp",
    "estimatedTimeOfDelivery",
    "estimatedDeliveryTimeFrame.estimatedFrom",
    "estimatedDeliveryTimeFrame.estimatedThrough",
    "origin.address.addressLocality",
    "origin.address.postalCode",
    "origin.address.countryCode",
    "destination.address.addressLocality",
    "destination.address.postalCode",
    "destination.address.countryCode",
    "events.0.timestamp",
    "events.0.statusCode",
    "events.0.status",
    "events.0.description",
    "events.0.location.address.addressLocality"
  ];

  return preferred
    .filter((path) => flat[path] !== undefined)
    .map((path) => ({ path, value: flat[path] }));
}

export const handler = makeResolver({
  async getSettings() {
    return {
      config: await getConfig(),
      hasApiKey: Boolean(await kvs.getSecret(DHL_API_KEY_SECRET)),
      hasMyDhl: Boolean((await kvs.getSecret(MYDHL_KEY_SECRET)) && (await kvs.getSecret(MYDHL_SECRET_SECRET))),
      standardCategories: STANDARD_DHL_CATEGORIES
    };
  },

  async saveSettings({ payload }) {
    const current = await getConfig();
    const incoming = payload?.config || {};
    const config = mergeConfig({ ...current, ...incoming });

    if (!config.projectKey?.trim()) throw new Error("Project key is required.");
    if (!config.fields?.tracking) throw new Error("Select a Jira tracking number field.");

    config.minDaysSinceSent = Math.max(0, Number(config.minDaysSinceSent ?? 0));
    config.maxPerRun = Math.min(50, Math.max(1, Number(config.maxPerRun ?? 3)));
    config.additionalFieldMappings = (config.additionalFieldMappings || []).filter(
      (row) => row && row.jiraFieldId && row.dhlPath
    );
    config.statusMappings = categoryRows(config.statusMappings);
    config.trackedStatuses = cleanTrackedStatuses(config.trackedStatuses);
    const text = (value, fallback, max = 100) => String(value ?? "").trim().slice(0, max) || fallback;
    config.resend = {
      enabled: config.resend?.enabled !== false,
      hardwareProjectKey: text(config.resend?.hardwareProjectKey, "HW", 20).toUpperCase(),
      hwLinkType: text(config.resend?.hwLinkType, "Cloners"),
      sdLinkType: text(config.resend?.sdLinkType, "Problem/Incident"),
      sdStatusAfterResend: String(config.resend?.sdStatusAfterResend ?? "").trim().slice(0, 100)
    };

    const ac = mergeAddressCheck(config.addressCheck);
    const fieldId = (value) => (/^(customfield_\d+|[a-z]+)$/.test(String(value || "")) ? String(value) : "");
    config.addressCheck = {
      enabled: ac.enabled !== false,
      triggerText: text(ac.triggerText, "", 200),
      command: text(ac.command, "#check-address", 50),
      failLabel: text(ac.failLabel, "", 100).replace(/\s+/g, "-"),
      notifyCrew: ac.notifyCrew !== false,
      statusOnFail: String(ac.statusOnFail ?? "").trim().slice(0, 100),
      signature: text(ac.signature, "Retail inMotion Service Desk", 100),
      fields: Object.fromEntries(Object.entries(ac.fields).map(([k, v]) => [k, fieldId(v)])),
      dhl: { enabled: Boolean(ac.dhl?.enabled), environment: ac.dhl?.environment === "production" ? "production" : "test" }
    };

    await kvs.set(CONFIG_KEY, config);

    const myKey = payload?.myDhlKey?.trim();
    const mySecret = payload?.myDhlSecret?.trim();
    // Only replace MyDHL credentials as a pair: browser autofill can fill the key box on its own.
    if (myKey && mySecret) {
      await kvs.setSecret(MYDHL_KEY_SECRET, myKey);
      await kvs.setSecret(MYDHL_SECRET_SECRET, mySecret);
    }

    const apiKey = payload?.dhlApiKey?.trim();
    // Check a new tracking key with DHL first, so a browser-autofilled value can't replace a working key.
    let keyRejected = false;
    if (apiKey) {
      const probe = await api.fetch(`${config.dhlBaseUrl || "https://api-eu.dhl.com/track/shipments"}?trackingNumber=0000000000`, {
        headers: { "DHL-API-Key": apiKey, Accept: "application/json" }
      });
      keyRejected = probe.status === 401 || probe.status === 403;
      if (!keyRejected) await kvs.setSecret(DHL_API_KEY_SECRET, apiKey);
    }

    const log = (await kvs.get(ACTIVITY_LOG_KEY)) || [];
    log.unshift({
      timestamp: new Date().toISOString(),
      level: "info",
      action: "Settings saved",
      details: "DHL/Jira mappings were updated by an administrator."
    });
    await kvs.set(ACTIVITY_LOG_KEY, log.slice(0, 250));

    return {
      ok: true,
      keyRejected,
      hasApiKey: Boolean(await kvs.getSecret(DHL_API_KEY_SECRET)),
      hasMyDhl: Boolean((await kvs.getSecret(MYDHL_KEY_SECRET)) && (await kvs.getSecret(MYDHL_SECRET_SECRET)))
    };
  },

  async getJiraMetadata() {
    const [fieldsRes, statusesRes] = await Promise.all([
      api.asApp().requestJira(route`/rest/api/3/field`, {
        headers: { Accept: "application/json" }
      }),
      api.asApp().requestJira(route`/rest/api/3/status`, {
        headers: { Accept: "application/json" }
      })
    ]);

    if (!fieldsRes.ok) throw new Error(`Could not read Jira fields: ${await fieldsRes.text()}`);
    if (!statusesRes.ok) throw new Error(`Could not read Jira statuses: ${await statusesRes.text()}`);

    const fields = await fieldsRes.json();
    const statuses = await statusesRes.json();

    return {
      fields: fields
        .map((field) => ({
          id: field.id,
          name: field.name,
          custom: Boolean(field.custom),
          schemaType: field.schema?.type || "",
          customType: field.schema?.custom || ""
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      statuses: statuses
        .map((status) => ({ id: status.id, name: status.name }))
        .sort((a, b) => a.name.localeCompare(b.name))
    };
  },

  async getFieldOptions({ payload }) {
    const fieldId = String(payload?.fieldId || "").trim();
    if (!fieldId?.startsWith("customfield_")) return [];

    const contextsRes = await api.asApp().requestJira(
      route`/rest/api/3/field/${fieldId}/context?maxResults=100`,
      { headers: { Accept: "application/json" } }
    );
    if (!contextsRes.ok) return [];

    const contexts = (await contextsRes.json())?.values || [];
    const options = [];

    for (const context of contexts) {
      const optionsRes = await api.asApp().requestJira(
        route`/rest/api/3/field/${fieldId}/context/${context.id}/option?maxResults=1000`,
        { headers: { Accept: "application/json" } }
      );
      if (!optionsRes.ok) continue;
      const data = await optionsRes.json();
      for (const item of data?.values || []) {
        options.push({ id: item.id, value: item.value, contextId: context.id });
      }
    }

    // Field-context endpoints need an admin scope the app doesn't have; fall back to
    // the allowed values in create metadata, which read:jira-work can see.
    if (!options.length) {
      const config = await getConfig();
      const projects = [...new Set([config.projectKey || "SD", config.resend?.hardwareProjectKey || "HW"])];
      for (const projectKey of projects) {
        const typesRes = await api.asApp().requestJira(
          route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=50`,
          { headers: { Accept: "application/json" } }
        );
        if (!typesRes.ok) continue;
        const types = (await typesRes.json())?.issueTypes || [];
        for (const type of types.slice(0, 15)) {
          for (let startAt = 0, page = 0; page < 10; page += 1) {
            const metaRes = await api.asApp().requestJira(
              route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${type.id}?startAt=${startAt}&maxResults=100`,
              { headers: { Accept: "application/json" } }
            );
            if (!metaRes.ok) break;
            const data = await metaRes.json();
            const fields = data?.fields || data?.values || [];
            const field = fields.find((f) => f?.fieldId === fieldId);
            if (field) {
              for (const item of field.allowedValues || []) {
                if (item?.value) options.push({ id: item.id, value: item.value });
              }
              break;
            }
            if (data?.isLast !== false || !fields.length) break;
            startAt += fields.length;
          }
        }
        if (options.length) break;
      }
    }

    const seen = new Set();
    return options.filter((item) => {
      if (seen.has(item.value)) return false;
      seen.add(item.value);
      return true;
    });
  },

  async inspectDhlTracking({ payload }) {
    const trackingNumber = String(payload?.trackingNumber || "").trim();
    if (!trackingNumber) throw new Error("Enter a tracking number to inspect.");

    const config = await getConfig();
    const shipment = await fetchDhlShipment(config, trackingNumber);
    if (!shipment) {
      return { ok: true, shipmentFound: false, fields: [] };
    }

    return {
      ok: true,
      shipmentFound: true,
      description:
        shipment?.status?.description || shipment?.events?.[0]?.description || "DHL shipment found.",
      fields: usefulPreviewFields(shipment)
    };
  },

  async testDhlConnection({ payload }) {
    const trackingNumber = String(payload?.trackingNumber || "").trim();
    if (!trackingNumber) throw new Error("Enter a tracking number to test.");

    const config = await getConfig();
    const shipment = await fetchDhlShipment(config, trackingNumber);
    return {
      ok: true,
      shipmentFound: Boolean(shipment),
      description:
        shipment?.status?.description || shipment?.events?.[0]?.description ||
        "DHL API connection successful."
    };
  },

  // Admin tool: check a few tickets with an internal note only (no crew message). Called in small batches.
  async checkAddresses({ payload }) {
    const keys = String(payload?.keys || "").toUpperCase().match(/[A-Z][A-Z0-9_]+-\d+/g) || [];
    const config = await getConfig();
    const settings = mergeAddressCheck(config.addressCheck);
    const results = [];
    for (const key of [...new Set(keys)].slice(0, 5)) {
      results.push(await runCheck(key, settings, { notifyCrew: false }));
    }
    return results;
  },

  // Keys of form tickets not yet sent to Hardware (no HW ticket linked) and not checked yet.
  async findUncheckedAddressTickets() {
    const config = await getConfig();
    const settings = mergeAddressCheck(config.addressCheck);
    const project = config.projectKey || "SD";
    const jql = `project = "${project}" AND comment ~ "\\"${settings.triggerText.replace(/"/g, "")}\\"" AND status = "Waiting for Support" ORDER BY created ASC`;
    const keys = [];
    let nextPageToken;
    for (let page = 0; page < 5; page += 1) {
      const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ jql, fields: ["issuelinks", "labels"], maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) }),
      });
      if (!res.ok) throw new Error(`Search failed: ${await res.text()}`);
      const data = await res.json();
      for (const issue of data.issues || []) {
        const hasHw = (issue.fields?.issuelinks || []).some((l) => String(l.inwardIssue?.key || l.outwardIssue?.key || "").startsWith("HW-"));
        if (!hasHw) keys.push(issue.key);
      }
      nextPageToken = data.nextPageToken;
      if (!nextPageToken) break;
    }
    return keys;
  },

  async getActivityLog() {
    return (await kvs.get(ACTIVITY_LOG_KEY)) || [];
  },

  async clearActivityLog() {
    await kvs.set(ACTIVITY_LOG_KEY, []);
    return { ok: true };
  }
});
