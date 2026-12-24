// Reads the text copied from gst.gov.in > Search Taxpayer.
// The portal's copy layout puts each value after its label (same line, a tab, or
// the next line), so we look for known labels and take what follows.
import { STATE_CODES, isGSTINValid } from './constants.js';

export const GST_SEARCH_URL = 'https://services.gst.gov.in/services/searchtp';

// null = a label we don't keep, listed so it ends the previous value.
const LABELS = [
  ['legalName', /^legal name of (the )?business/i],
  ['tradeName', /^trade name/i],
  ['status', /^gstin\s*\/\s*uin\s+status/i],
  ['address', /^principal place of business/i],
  [null, /^(effective date of (registration|cancellation)|constitution of business|taxpayer type|additional trade name|administrative office|other office|jurisdiction|nature of (core )?business|core business activity|whether |search result|additional place|centre\b|state\s*-|dealing in|hsn\b|goods\b|services\b|show filing|filing |aadhaa?r|e-?kyc)/i],
];

export function parsePortalText(text) {
  const lines = String(text || '').split(/[\r\n\t]+/).map(l => l.trim()).filter(Boolean);
  const found = {};
  let key = null;
  for (const line of lines) {
    const hit = LABELS.find(([, re]) => re.test(line));
    if (hit) {
      key = hit[0];
      const rest = line.replace(hit[1], '').replace(/^\s*[:\-–]\s*/, '').trim();
      if (key && rest) found[key] = rest;
      continue;
    }
    if (!key) continue;
    // Addresses can wrap over several lines; everything else is one line.
    if (!found[key]) found[key] = line;
    else if (key === 'address') found[key] += ' ' + line;
  }
  for (const k of Object.keys(found)) if (/^(na|n\/a|-+)$/i.test(found[k])) delete found[k];

  const gstin = (String(text).toUpperCase().match(/\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]\b/g) || []).find(isGSTINValid);
  const state = gstin && Object.keys(STATE_CODES).find(s => STATE_CODES[s] === gstin.slice(0, 2));
  return { ...found, gstin: gstin || '', state: state || '' };
}
