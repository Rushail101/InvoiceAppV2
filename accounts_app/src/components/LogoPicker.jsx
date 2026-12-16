// Business logo: upload a picture (it's shrunk and kept inside the business profile, so it always
// shows on screen and on printed invoices, with no link that can break), or paste a direct image link.
import { useState } from 'react';

// Shrink to at most 400 px wide / 200 px tall. PNG keeps a transparent background; photos go to JPEG.
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('That file isn\'t a picture the browser can open. Try a PNG or JPG.')); i.src = url; });
    const scale = Math.min(1, 400 / img.naturalWidth, 200 / img.naturalHeight);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale)); c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = c.getContext('2d');
    const png = /png|svg|webp|gif/i.test(file.type);
    if (!png) { g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); }
    g.drawImage(img, 0, 0, c.width, c.height);
    const out = png ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.9);
    if (out.length > 400 * 1024) return c.toDataURL('image/jpeg', 0.8);   // keep the profile small
    return out;
  } finally { URL.revokeObjectURL(url); }
}

export function LogoPicker({ value, onChange }) {
  const [err, setErr] = useState('');
  const [broken, setBroken] = useState(false);
  const isData = String(value || '').startsWith('data:');
  async function pick(file) {
    if (!file) return;
    setErr(''); setBroken(false);
    try { onChange(await shrink(file)); } catch (e) { setErr(e.message || String(e)); }
  }
  return (
    <div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        <div style={{ width: 96, height: 56, borderRadius: 8, background: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', border: '1px solid var(--border)' }}>
          {value && !broken
            ? <img src={value} alt="Logo preview" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} onError={() => setBroken(true)} onLoad={() => setBroken(false)} />
            : <span style={{ fontSize: 11, color: '#888' }}>{value ? 'can\'t load' : 'no logo'}</span>}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label className="btn btn-ghost btn-sm" style={{ cursor: 'pointer' }}>
            ⬆ Upload logo
            <input type="file" aria-label="Upload logo" accept="image/png,image/jpeg,image/webp,image/svg+xml,image/gif" style={{ display: 'none' }}
              onChange={e => { pick(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
          {value && <button type="button" className="btn btn-ghost btn-sm" onClick={() => { onChange(''); setBroken(false); }}>Remove</button>}
        </div>
      </div>
      {!isData && (
        <input aria-label="Logo link" value={value || ''} onChange={e => { setBroken(false); onChange(e.target.value.trim()); }}
          placeholder="…or paste a direct image link (https://…/logo.png)" style={{ marginTop: 8 }} />
      )}
      {broken && <p className="err-msg" style={{ marginTop: 6 }}>That link doesn't open as a picture (Google Drive / WhatsApp / Instagram links are pages, not images). Use Upload logo instead.</p>}
      {err && <p className="err-msg" style={{ marginTop: 6 }}>{err}</p>}
      <div className="hint" style={{ marginTop: 4 }}>A PNG with a clear background looks best. It prints at the top of invoices, proformas and challans.</div>
    </div>
  );
}
