// Returned to sender → create a re-send HW ticket, link it, and note it on every ticket.
import api, { route } from "@forge/api";
import {
  buildResendFields,
  pickLinkedHardwareKey,
  resendDescription,
  resendSummary,
} from "./tracker-core.mjs";

export const RESEND_PROPERTY = "dhl-tracker.resend";

async function jira(path, options = {}) {
  const response = await api.asApp().requestJira(path, {
    ...options,
    headers: { Accept: "application/json", "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  return { ok: response.ok, status: response.status, data, text };
}

function adfComment(lines) {
  return {
    body: {
      type: "doc",
      version: 1,
      content: lines.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })),
    },
  };
}

async function addIssueComment(issueKey, lines, internal) {
  if (internal) {
    // Service-desk projects: keep it off the customer portal.
    const result = await jira(route`/rest/servicedeskapi/request/${issueKey}/comment`, {
      method: "POST",
      body: JSON.stringify({ public: false, body: lines.join("\n") }),
    });
    if (result.ok) return true;
  }
  const result = await jira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: "POST",
    body: JSON.stringify(adfComment(lines)),
  });
  return result.ok;
}

async function createLink(typeName, inwardKey, outwardKey) {
  const result = await jira(route`/rest/api/3/issueLink`, {
    method: "POST",
    body: JSON.stringify({ type: { name: typeName }, inwardIssue: { key: inwardKey }, outwardIssue: { key: outwardKey } }),
  });
  return result.ok ? null : `${typeName} link failed (${result.status}): ${String(result.text).slice(0, 200)}`;
}

async function creatableFieldIds(projectKey, issueTypeId) {
  const ids = [];
  let startAt = 0;
  for (let page = 0; page < 10; page += 1) {
    const result = await jira(
      route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${issueTypeId}?startAt=${startAt}&maxResults=100`,
    );
    if (!result.ok) return null;
    const fields = result.data?.fields || result.data?.values || [];
    for (const field of fields) if (field?.fieldId) ids.push(field.fieldId);
    if (result.data?.isLast !== false || !fields.length) break;
    startAt += fields.length;
  }
  return ids;
}

export async function transitionTo(issueKey, targetName) {
  if (!targetName) return "not configured";
  const list = await jira(route`/rest/api/3/issue/${issueKey}/transitions`);
  if (!list.ok) return `could not read transitions (${list.status})`;
  const match = (list.data?.transitions || []).find(
    (t) => String(t.to?.name || "").trim().toLowerCase() === targetName.trim().toLowerCase(),
  );
  if (!match) return `"${targetName}" is not available from the current status`;
  const result = await jira(route`/rest/api/3/issue/${issueKey}/transitions`, {
    method: "POST",
    body: JSON.stringify({ transition: { id: match.id } }),
  });
  return result.ok ? null : `transition failed (${result.status})`;
}

// Returns { created, newKey, oldHwKey, warnings[] } or { skipped, reason }.
export async function createResendTicket({ sdKey, trackingNumber, dhlDescription, config, log }) {
  const resend = config.resend || {};
  const trackingField = config.fields?.tracking;
  const hwProject = resend.hardwareProjectKey || "HW";

  const sd = await jira(route`/rest/api/3/issue/${sdKey}?fields=issuelinks`);
  if (!sd.ok) return { skipped: true, reason: `Could not read ${sdKey} (${sd.status})` };

  // Find candidate HW tickets and their tracking numbers.
  const linkedKeys = (sd.data?.fields?.issuelinks || [])
    .map((link) => link?.inwardIssue?.key || link?.outwardIssue?.key)
    .filter((key) => key && key.startsWith(`${hwProject}-`));
  const trackingByKey = {};
  for (const key of linkedKeys.slice(0, 10)) {
    const hw = await jira(route`/rest/api/3/issue/${key}?fields=${trackingField}`);
    if (hw.ok) trackingByKey[key] = hw.data?.fields?.[trackingField] || "";
  }
  const oldHwKey = pickLinkedHardwareKey(sd.data?.fields?.issuelinks, hwProject, trackingByKey, trackingNumber);
  if (!oldHwKey) return { skipped: true, reason: `No ${hwProject} ticket is linked to ${sdKey}` };

  // Never create twice for the same returned shipment.
  const existing = await jira(route`/rest/api/3/issue/${oldHwKey}/properties/${RESEND_PROPERTY}`);
  if (existing.ok && existing.data?.value?.trackingNumber === String(trackingNumber)) {
    return { skipped: true, reason: `Re-send ticket ${existing.data.value.newKey} already exists for ${oldHwKey}` };
  }

  const old = await jira(route`/rest/api/3/issue/${oldHwKey}?fields=*all`);
  if (!old.ok) return { skipped: true, reason: `Could not read ${oldHwKey} (${old.status})` };
  const oldFields = old.data?.fields || {};
  const projectKey = oldFields.project?.key || hwProject;
  const issueTypeId = oldFields.issuetype?.id;

  const createIds = (await creatableFieldIds(projectKey, issueTypeId)) || [];
  const copied = buildResendFields(oldFields, createIds);
  const base = {
    project: { key: projectKey },
    issuetype: { id: issueTypeId },
    summary: resendSummary(oldFields.summary),
  };
  if (createIds.includes("description") || !createIds.length) {
    base.description = resendDescription({
      oldHwKey, sdKey, trackingNumber, dhlDescription, oldDescription: oldFields.description,
    });
  }

  let created = await jira(route`/rest/api/3/issue`, {
    method: "POST",
    body: JSON.stringify({ fields: { ...base, ...copied } }),
  });
  const warnings = [];
  if (!created.ok) {
    // One bad copied value rejects the whole create: retry with just the essentials.
    warnings.push(`Full copy rejected (${created.status}); created with summary and a short description only.`);
    log?.(`⚠️ Re-send create with copied fields failed for ${oldHwKey}: ${String(created.text).slice(0, 400)}`);
    const minimal = { ...base };
    if (minimal.description) {
      minimal.description = resendDescription({ oldHwKey, sdKey, trackingNumber, dhlDescription, oldDescription: null });
    }
    created = await jira(route`/rest/api/3/issue`, { method: "POST", body: JSON.stringify({ fields: minimal }) });
  }
  if (!created.ok) {
    return { skipped: true, reason: `Could not create re-send ticket (${created.status}): ${String(created.text).slice(0, 300)}` };
  }
  const newKey = created.data?.key;

  // Record first so a later failure can never cause a duplicate.
  await jira(route`/rest/api/3/issue/${oldHwKey}/properties/${RESEND_PROPERTY}`, {
    method: "PUT",
    body: JSON.stringify({ newKey, sdKey, trackingNumber: String(trackingNumber), createdAt: new Date().toISOString() }),
  });

  // New HW "clones" old HW; new HW "causes" the SD ticket, like the original.
  const hwLinkType = resend.hwLinkType || "Cloners";
  const sdLinkType = resend.sdLinkType || "Problem/Incident";
  for (const error of [
    await createLink(hwLinkType, oldHwKey, newKey),
    await createLink(sdLinkType, sdKey, newKey),
  ]) if (error) warnings.push(error);

  const reason = `DHL returned shipment ${trackingNumber} to sender${dhlDescription ? ` (${dhlDescription})` : ""}.`;
  await addIssueComment(newKey, [
    `Created automatically because ${oldHwKey} was returned to sender.`,
    reason,
    `Service desk ticket: ${sdKey}. Please prepare and send a new device.`,
  ], false);
  await addIssueComment(oldHwKey, [
    `Returned to sender: ${reason}`,
    `Re-send ticket ${newKey} has been created.`,
  ], false);
  await addIssueComment(sdKey, [
    `DHL returned the device to sender (tracking ${trackingNumber}).`,
    `A new hardware ticket ${newKey} has been raised to send it again (original ${oldHwKey}).`,
  ], true);

  const sdTransitionError = await transitionTo(sdKey, resend.sdStatusAfterResend ?? "Sent to Hardware");
  if (sdTransitionError && sdTransitionError !== "not configured") {
    warnings.push(`${sdKey} not moved: ${sdTransitionError}`);
  }

  return { created: true, newKey, oldHwKey, warnings };
}
