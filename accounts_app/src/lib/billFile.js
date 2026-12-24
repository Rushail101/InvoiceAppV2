// billFile.js — turn an uploaded supplier bill (PDF or photo) into text for billReader.js.
//   • PDF made by billing software: its text is read right here in the browser (pdf.js).
//   • Scanned PDF or photo: sent to the bill-reader function, which runs it through OCR.space
//     (the same OCR key the Telegram expense bot uses).
import { supabase } from './db.js';
import { readBill } from './billReader.js';

const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/';
let pdfjsP = null;
function loadPdfjs() {
  if (!pdfjsP) {
    pdfjsP = import(/* @vite-ignore */ PDFJS + 'pdf.min.mjs').then(m => {
      m.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs';
      return m;
    }).catch(e => { pdfjsP = null; throw e; });
  }
  return pdfjsP;
}

// Text of the first pages, one line per printed row (items grouped by height, then left to right).
export async function pdfText(buf, maxPages = 3, lib = null) {
  const pdfjs = lib || await loadPdfjs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), standardFontDataUrl: lib ? undefined : PDFJS.replace('build/', 'standard_fonts/'), verbosity: 0 }).promise;
  const out = [];
  for (let p = 1; p <= Math.min(doc.numPages, maxPages); p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const rows = [];
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const x = it.transform[4], y = it.transform[5], h = Math.abs(it.transform[3]) || 8;
      let row = rows.find(r => Math.abs(r.y - y) <= Math.max(2, h * 0.4));
      if (!row) { row = { y, items: [] }; rows.push(row); }
      row.items.push({ x, w: it.width || 0, s: it.str });
    }
    rows.sort((a, b) => b.y - a.y);
    for (const r of rows) {
      r.items.sort((a, b) => a.x - b.x);
      // A wide gap means another column ("MITTAL HOSIERY      Invoice No.   Dated"): mark it with " | ".
      let line = '', end = null;
      for (const it of r.items) {
        const gap = end == null ? 0 : it.x - end;
        if (end != null) line += gap > 14 ? ' | ' : gap > 1.5 ? ' ' : '';
        line += it.s; end = it.x + it.w;
      }
      out.push(line.replace(/[ \t]+/g, ' ').trim());
    }
    out.push('');
  }
  return { text: out.join('\n'), pages: doc.numPages, doc };
}

async function pdfPageToJpeg(doc, pageNo) {
  const page = await doc.getPage(pageNo);
  const vp = page.getViewport({ scale: 2 });
  const canvas = document.createElement('canvas');
  canvas.width = vp.width; canvas.height = vp.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp, canvas }).promise;
  return shrinkCanvas(canvas);
}

// OCR.space's free plan takes files up to 1 MB: send a JPEG under ~900 KB.
async function shrinkCanvas(canvas) {
  for (const [maxSide, q] of [[2400, 0.85], [2000, 0.8], [1600, 0.75], [1300, 0.7]]) {
    const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
    const c = document.createElement('canvas');
    c.width = Math.round(canvas.width * scale); c.height = Math.round(canvas.height * scale);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(canvas, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
    if (blob && blob.size < 900 * 1024) return blob;
  }
  throw new Error('This picture is too large to read. Try a smaller photo or a PDF.');
}
async function imageToJpeg(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Could not open this picture.')); i.src = url; });
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    return shrinkCanvas(c);
  } finally { URL.revokeObjectURL(url); }
}
const toB64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = rej; r.readAsDataURL(blob); });

export async function ocr(blob, filetype = 'JPG') {
  const { data, error } = await supabase.functions.invoke('bill-reader', { body: { file: await toB64(blob), filetype } });
  if (error) {
    const msg = String(error.message || error);
    if (/not found|404|Failed to send/i.test(msg)) throw new Error('The bill-reader function isn\'t set up yet, so scanned bills and photos can\'t be read. PDFs from billing software still work.');
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data?.text || '';
}

// file → { text, how: 'pdf' | 'ocr', result } ; onStep(text) reports progress.
export async function readBillFile(file, { ourGstin = '', onStep = () => {} } = {}) {
  const isPdf = /pdf$/i.test(file.type) || /\.pdf$/i.test(file.name);
  let text = '', how = 'pdf';
  if (isPdf) {
    let doc = null;
    try {
      onStep('Reading the PDF…');
      const r = await pdfText(await file.arrayBuffer());
      text = r.text; doc = r.doc;
    } catch (e) { console.warn('pdf.js', e); }
    if ((text.match(/[A-Za-z]/g) || []).length < 60) {   // no real text: a scan
      how = 'ocr';
      const parts = [];
      if (doc) {
        for (let p = 1; p <= Math.min(doc.numPages, 2); p++) { onStep(`Reading scanned page ${p}…`); parts.push(await ocr(await pdfPageToJpeg(doc, p))); }
      } else {
        if (file.size > 1024 * 1024) throw new Error('Couldn\'t open this PDF here, and it\'s over 1 MB for the scanner. Try a photo of the bill instead.');
        onStep('Reading the scanned PDF…');
        parts.push(await ocr(file, 'PDF'));
      }
      text = parts.join('\n');
    }
  } else if (/^image\//.test(file.type) || /\.(jpe?g|png|webp|heic)$/i.test(file.name)) {
    how = 'ocr';
    onStep('Reading the photo…');
    text = await ocr(await imageToJpeg(file));
  } else {
    throw new Error('Upload a PDF or a photo (JPG / PNG) of the bill.');
  }
  return { text, how, result: readBill(text, { ourGstin }) };
}

// Phone photos are several MB each; scale them down (still readable) to save storage.
async function compactPhoto(file) {
  if (!/^image\//.test(file.type) || file.size < 600 * 1024) return file;
  try {
    const img = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch (_) { return file; }   // a format the browser can't draw: keep the original
}

// Add or replace the file on a bill that's already saved. Only the attachment changes.
export async function attachToSavedBill(bill, picked) {
  const path = await uploadBillFile(await compactPhoto(picked), bill.business_id);
  const { data, error } = await supabase.from('invoices').update({ attachment_path: path }).eq('id', bill.id).select('id');
  if (error || !data?.length) {
    await supabase.storage.from('expense-attachments').remove([path]);
    throw error || new Error('That bill no longer exists. Refresh the page.');
  }
  if (bill.attachment_path) await supabase.storage.from('expense-attachments').remove([bill.attachment_path]);
}

// Attach the bill file: same private storage as expense receipts, under bills/.
export async function uploadBillFile(file, businessId) {
  const safe = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `bills/${businessId}/${Date.now()}_${safe}`;
  const { error } = await supabase.storage.from('expense-attachments').upload(path, file, { contentType: file.type || undefined });
  if (error) throw error;
  return path;
}
export async function billFileUrl(path) {
  const { data, error } = await supabase.storage.from('expense-attachments').createSignedUrl(path, 3600);
  if (error) throw error;
  return data.signedUrl;
}
