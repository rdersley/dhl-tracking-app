// Pure helpers for the address check. No Forge imports, so they can be unit-tested.

export const DEFAULT_ADDRESS_CHECK = {
  enabled: true,
  triggerText: "Address Details added",
  command: "#check-address",
  failLabel: "address-check-failed",
  notifyCrew: true,
  statusOnFail: "Awaiting Customer Feedback",
  signature: "Retail inMotion Service Desk",
  fields: {
    address1: "customfield_10775",
    address2: "customfield_10780",
    city: "customfield_10784",
    postcode: "customfield_10730",
    country: "customfield_10777",
    phone: "customfield_15920", // Phone Number (text)
    phoneFallback: "customfield_10782", // old number field, used when the text one is empty
  },
  dhl: { enabled: false, environment: "test" },
};

export function mergeAddressCheck(saved = {}) {
  // Blank field ids fall back to the defaults (an old save bug stored them as "").
  const savedFields = Object.fromEntries(
    Object.entries(saved?.fields || {}).filter(([, value]) => typeof value === "string" && value.trim()),
  );
  if (savedFields.phone === "customfield_10782") delete savedFields.phone; // moved to the text field
  const merged = {
    ...DEFAULT_ADDRESS_CHECK,
    ...(saved || {}),
    fields: { ...DEFAULT_ADDRESS_CHECK.fields, ...savedFields },
    dhl: { ...DEFAULT_ADDRESS_CHECK.dhl, ...(saved?.dhl || {}) },
  };
  // The same bug turned "address-check-failed" into "addre--check-failed".
  if (merged.failLabel === "addre--check-failed") merged.failLabel = DEFAULT_ADDRESS_CHECK.failLabel;
  return merged;
}

// Lower-case, no accents, punctuation as spaces, single spaces.
export function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/gi, "l")
    .replace(/ø/gi, "o")
    .replace(/æ/gi, "ae")
    .replace(/ß/g, "ss")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Country name → ISO code

const COUNTRY_ALIASES = {
  "united kingdom": "GB", "uk": "GB", "great britain": "GB", "england": "GB", "scotland": "GB",
  "wales": "GB", "northern ireland": "GB", "united kingdom of great britain and northern ireland": "GB",
  "ireland": "IE", "republic of ireland": "IE", "eire": "IE",
  "netherlands": "NL", "the netherlands": "NL", "holland": "NL", "netherlands kingdom of the": "NL",
  "czech republic": "CZ", "czechia": "CZ", "slovakia": "SK", "moldova": "MD", "moldova the republic of": "MD",
  "russia": "RU", "russian federation": "RU", "turkey": "TR", "turkiye": "TR", "macedonia": "MK",
  "north macedonia": "MK", "kosovo": "XK", "bosnia": "BA", "bosnia and herzegovina": "BA",
  "usa": "US", "united states": "US", "united states of america": "US", "uae": "AE",
  "united arab emirates": "AE", "morocco": "MA", "jordan": "JO", "israel": "IL", "cyprus": "CY",
  "malta": "MT", "italy": "IT", "spain": "ES", "portugal": "PT", "poland": "PL", "belgium": "BE",
  "france": "FR", "germany": "DE", "austria": "AT", "denmark": "DK", "sweden": "SE", "norway": "NO",
  "finland": "FI", "hungary": "HU", "croatia": "HR", "greece": "GR", "romania": "RO", "bulgaria": "BG",
  "lithuania": "LT", "latvia": "LV", "estonia": "EE", "luxembourg": "LU", "switzerland": "CH",
  "slovenia": "SI", "iceland": "IS", "serbia": "RS", "montenegro": "ME", "albania": "AL", "ukraine": "UA",
  "georgia": "GE", "armenia": "AM", "egypt": "EG", "tunisia": "TN", "algeria": "DZ",
};

let intlNames = null;
function intlCountryNames() {
  if (intlNames) return intlNames;
  intlNames = {};
  try {
    const names = new Intl.DisplayNames(["en"], { type: "region" });
    const A = 65;
    for (let i = 0; i < 26; i += 1) {
      for (let j = 0; j < 26; j += 1) {
        const code = String.fromCharCode(A + i, A + j);
        const name = names.of(code);
        if (name && name !== code) intlNames[norm(name)] = code;
      }
    }
  } catch {
    // No ICU data: the alias table still covers the common countries.
  }
  return intlNames;
}

// Accepts a select option ({value}), a plain name, or an ISO code.
export function countryCode(raw) {
  const text = typeof raw === "object" && raw ? raw.value ?? raw.name ?? "" : raw;
  const name = String(text ?? "").trim();
  if (!name) return "";
  if (/^[A-Za-z]{2}$/.test(name)) return name.toUpperCase();
  const full = norm(name);
  const stripped = norm(name.replace(/\(.*?\)/g, " "));
  for (const key of [full, stripped, stripped.replace(/^the /, "")]) {
    if (COUNTRY_ALIASES[key]) return COUNTRY_ALIASES[key];
    const fromIntl = intlCountryNames()[key];
    if (fromIntl) return fromIntl;
  }
  return "";
}

// ---------------------------------------------------------------------------
// Postcodes

const FORMATS = {
  GB: { re: /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i, example: "SW1A 1AA" },
  IE: { re: /^[AC-FHKNPRTV-Y](\d{2}|6W)\s?[AC-FHKNPRTV-Y0-9]{4}$/i, example: "D02 X285 (Eircode)" },
  MT: { re: /^[A-Z]{3}\s?\d{4}$/i, example: "VLT 1117" },
  PT: { re: /^\d{4}-?\d{3}$/, example: "1000-001" },
  ES: { re: /^\d{5}$/, example: "28042" },
  IT: { re: /^\d{5}$/, example: "00184" },
  FR: { re: /^\d{5}$/, example: "75001" },
  DE: { re: /^\d{5}$/, example: "51147" },
  FI: { re: /^\d{5}$/, example: "01530" },
  HR: { re: /^\d{5}$/, example: "10000" },
  EE: { re: /^\d{5}$/, example: "10111" },
  MA: { re: /^\d{5}$/, example: "20000" },
  PL: { re: /^\d{2}-?\d{3}$/, example: "00-001" },
  BE: { re: /^\d{4}$/, example: "1930" },
  AT: { re: /^\d{4}$/, example: "1300" },
  DK: { re: /^\d{4}$/, example: "2770" },
  NO: { re: /^\d{4}$/, example: "2060" },
  HU: { re: /^\d{4}$/, example: "1185" },
  BG: { re: /^\d{4}$/, example: "1540" },
  CH: { re: /^\d{4}$/, example: "8058" },
  SI: { re: /^\d{4}$/, example: "1000" },
  CY: { re: /^\d{4}$/, example: "6011" },
  LU: { re: /^(L-?)?\d{4}$/i, example: "L-1110" },
  NL: { re: /^\d{4}\s?[A-Z]{2}$/i, example: "1118 CP" },
  SE: { re: /^\d{3}\s?\d{2}$/, example: "190 45" },
  CZ: { re: /^\d{3}\s?\d{2}$/, example: "161 00" },
  SK: { re: /^\d{3}\s?\d{2}$/, example: "821 04" },
  GR: { re: /^\d{3}\s?\d{2}$/, example: "190 19" },
  RO: { re: /^\d{6}$/, example: "075100" },
  LT: { re: /^(LT-?)?\d{5}$/i, example: "LT-01100" },
  LV: { re: /^(LV-?)?\d{4}$/i, example: "LV-1001" },
  IS: { re: /^\d{3}$/, example: "235" },
};

export function postcodeFormat(code) {
  return FORMATS[code] || null;
}

// Countries where the free Zippopotam postcode list is reliable enough to check against.
export const ZIPPOPOTAM_COUNTRIES = new Set(["IT", "ES", "PT", "PL", "BE", "FR", "DE", "NL", "AT", "DK", "HU", "SE", "NO", "FI", "HR", "CH", "LU"]);

// The form Zippopotam expects (e.g. PL 00-001, PT 1000-001, NL 4 digits only).
export function lookupPostcode(code, postcode) {
  const compact = String(postcode ?? "").trim().toUpperCase().replace(/\s+/g, "");
  if (code === "PL" && /^\d{5}$/.test(compact)) return `${compact.slice(0, 2)}-${compact.slice(2)}`;
  if (code === "PT" && /^\d{7}$/.test(compact)) return `${compact.slice(0, 4)}-${compact.slice(4)}`;
  if (code === "NL") return compact.slice(0, 4);
  if (code === "LU") return compact.replace(/^L-?/, "");
  return compact;
}

// ---------------------------------------------------------------------------
// City matching

const CITY_ALIASES = {
  milan: "milano", rome: "roma", naples: "napoli", turin: "torino", florence: "firenze", venice: "venezia",
  genoa: "genova", padua: "padova", leghorn: "livorno", syracuse: "siracusa", lisbon: "lisboa", oporto: "porto",
  seville: "sevilla", saragossa: "zaragoza", corunna: "a coruna", "la coruna": "a coruna", warsaw: "warszawa",
  cracow: "krakow", brussels: "bruxelles", brussel: "bruxelles", antwerp: "antwerpen", ghent: "gent",
  liege: "liege", cologne: "koln", munich: "munchen", nuremberg: "nurnberg", vienna: "wien",
  copenhagen: "kobenhavn", gothenburg: "goteborg", athens: "athina", prague: "praha", bucharest: "bucuresti",
  "the hague": "s gravenhage", "den haag": "s gravenhage", marseilles: "marseille", lyons: "lyon",
  "palma de mallorca": "palma", "las palmas": "las palmas de gran canaria",
};

function cityVariants(city) {
  const base = norm(city);
  const out = new Set([base]);
  if (CITY_ALIASES[base]) out.add(CITY_ALIASES[base]);
  // "Dublin 2", "Roma RM", "Milano (MI)" → first word(s) without trailing codes.
  const trimmed = base.replace(/\s+(\d+|[a-z]{2})$/, "");
  out.add(trimmed);
  if (CITY_ALIASES[trimmed]) out.add(CITY_ALIASES[trimmed]);
  return [...out].filter(Boolean);
}

// True when the typed city matches any place (or region) listed for the postcode.
export function cityMatches(city, places = []) {
  const variants = cityVariants(city);
  if (!variants.length) return false;
  for (const place of places) {
    for (const candidate of [place?.name, place?.state]) {
      const p = norm(candidate);
      if (!p) continue;
      for (const v of variants) {
        if (p === v || p.includes(v) || v.includes(p)) return true;
        if (p.split(" ")[0] === v.split(" ")[0] && v.split(" ")[0].length > 3) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Report

export function readAddress(fields = {}, ids = DEFAULT_ADDRESS_CHECK.fields) {
  const get = (id) => (id ? fields[id] : undefined);
  const str = (value) => (value === null || value === undefined ? "" : typeof value === "object" ? String(value.value ?? value.name ?? "") : String(value)).trim();
  const countryRaw = get(ids.country);
  return {
    address1: str(get(ids.address1)),
    address2: str(get(ids.address2)),
    city: str(get(ids.city)),
    postcode: str(get(ids.postcode)),
    countryName: str(countryRaw),
    countryCode: countryCode(countryRaw),
    phone: (str(get(ids.phone)) || str(get(ids.phoneFallback))).replace(/\.0+$/, ""),
  };
}

// Checks that need no network. Returns { problems[], notes[] }.
export function offlineChecks(address) {
  const problems = [];
  const notes = [];
  if (!address.address1) problems.push("Address line 1 is empty.");
  if (!address.city) problems.push("City is empty.");
  if (!address.countryName) problems.push("Country is empty.");
  else if (!address.countryCode) notes.push(`Country "${address.countryName}" was not recognised, so the postcode was not checked.`);

  const format = postcodeFormat(address.countryCode);
  if (!address.postcode) {
    problems.push(address.countryCode === "IE" ? "No Eircode. DHL requires an Eircode for Irish addresses." : "Postcode is empty.");
  } else if (format && !format.re.test(address.postcode.trim())) {
    problems.push(
      address.countryCode === "IE"
        ? `"${address.postcode}" is not a valid Eircode (example: ${format.example}). DHL requires an Eircode for Irish addresses.`
        : `Postcode "${address.postcode}" is not in the usual ${address.countryName} format (example: ${format.example}).`,
    );
  }

  const digits = address.phone.replace(/\D/g, "");
  if (!digits) problems.push("No phone number. DHL needs one to contact the recipient.");
  else if (digits.length < 8) {
    problems.push(`Phone number has only ${digits.length} digits. The country code or a leading 0 may be missing.`);
  }
  return { problems, notes };
}

export function formatReport({ address, problems, notes, source, command }) {
  const where = [address.postcode, address.city, address.countryName].filter(Boolean).join(", ");
  if (!problems.length) {
    return [
      `✅ Address check passed (${where}).`,
      ...(source ? [`Checked with: ${source}.`] : []),
      ...notes,
    ].join("\n");
  }
  return [
    `⚠️ Address check: please confirm the address with the crew member before sending to Hardware (${where}).`,
    ...problems.map((p) => `• ${p}`),
    ...notes.map((n) => `• ${n}`),
    ...(source ? [`Checked with: ${source}.`] : []),
    `After correcting the address fields, comment ${command} to check again.`,
  ].join("\n");
}

export function isOwnReport(text) {
  return /^\s*(✅|⚠️)\s*Address check/.test(String(text || ""));
}

// Plain text from an ADF document or a string.
export function adfToText(body) {
  if (typeof body === "string") return body;
  const parts = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "text" && node.text) parts.push(node.text);
    if (node.type === "hardBreak" || node.type === "paragraph") parts.push(" ");
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(body);
  return parts.join("").replace(/\s+/g, " ").trim();
}
