// bankLearn.js — learn from the bank rows you have already named, and suggest a group for rows
// that are still unnamed. Nothing is applied here: the Bank page shows the list and you approve.
//
// What counts as the same payee:
//   1. same UPI ID (e.g. 9871808821@ybl) as rows in exactly one group           → strong
//   2. same name words in the narration (e.g. SHARMA PROPERTIES) as one group  → strong
//   3. one set of name words contains the other (SHARMA PROPERTIES PVT LTD)    → similar (you tick it)
// A row whose UPI ID or name shows up in two different groups is left alone.

const STOP = new Set(`upi pay payment paid sending send sent to from by for the of and neft imps rtgs mmt inft bil onl ach nach ecs
cms chq cheque clg trf transfer txn ref refno via p2a p2m pos atm cash dep wdl int rev reversal charges chrg chg gst
ici icici hdfc sbi axis kotak yes idfc first bank paytm ybl axl ibl apl ptax pty ptyes ptsbi pthdfc okaxis oksbi okicici
okhdfcbank ybl airtel jio fino union canara pnb federal indusind rbl idbi boi bob baroda central state india na upiintent
collect request mandate autopay pvt ltd limited private llp`.split(/\s+/).filter(Boolean));

export function vpaOf(narration) {
  const m = String(narration || '').match(/([a-z0-9][a-z0-9.\-_]{1,}@[a-z][a-z0-9]{1,})/i);
  return m ? m[1].toLowerCase() : '';
}

// The words in a narration that name the payee: no numbers, codes, bank words or UPI IDs.
export function nameWords(narration) {
  const s = String(narration || '').replace(/[a-z0-9.\-_]+@[a-z0-9]+/gi, ' ');
  const out = new Set();
  for (const w of s.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length < 3 || /\d/.test(w) || STOP.has(w)) continue;
    out.add(w);
  }
  return out;
}
const keyOf = words => [...words].sort().join(' ');
const strongWords = words => [...words].some(w => w.length >= 4);
const subset = (a, b) => { for (const x of a) if (!b.has(x)) return false; return true; };

// txns: all bank rows (with group_name / group_category). isPending(t): still waiting to be booked.
// Returns [{ txn, group, category, level: 'strong'|'similar', why }]
export function suggestGroups(txns, { isPending = () => true, normName = s => String(s || '').trim().toLowerCase() } = {}) {
  const groups = new Map();      // norm name -> { name, category, count }
  const byVpa = new Map();       // vpa -> Set(norm name)
  const byKey = new Map();       // words key -> Set(norm name)
  const wordSets = [];           // [{ words, g }]
  for (const t of txns) {
    const g = normName(t.group_name);
    if (!g) continue;
    const e = groups.get(g) || groups.set(g, { name: String(t.group_name).trim(), category: '', count: 0 }).get(g);
    e.count++;
    if (t.group_category && !e.category) e.category = t.group_category;
    const v = vpaOf(t.description);
    if (v) (byVpa.get(v) || byVpa.set(v, new Set()).get(v)).add(g);
    const w = nameWords(t.description);
    if (strongWords(w)) {
      const k = keyOf(w);
      (byKey.get(k) || byKey.set(k, new Set()).get(k)).add(g);
      wordSets.push({ words: w, g });
    }
  }
  const only = set => (set && set.size === 1 ? [...set][0] : null);
  const out = [];
  for (const t of txns) {
    if (normName(t.group_name) || !isPending(t)) continue;
    const v = vpaOf(t.description);
    const w = nameWords(t.description);
    let g = null, level = '', why = '';
    if (v && byVpa.has(v)) {
      g = only(byVpa.get(v));
      if (g) { level = 'strong'; why = `Same UPI ID ${v}`; }
      else continue;                                  // that UPI ID is in two groups: leave it to you
    }
    if (!g && strongWords(w)) {
      const k = keyOf(w);
      if (byKey.has(k)) {
        g = only(byKey.get(k));
        if (g) { level = 'strong'; why = `Same name “${[...w].join(' ').toUpperCase()}”`; }
        else continue;
      } else {
        const hits = new Set(wordSets.filter(x => subset(w, x.words) || subset(x.words, w)).map(x => x.g));
        if (hits.size === 1) { g = [...hits][0]; level = 'similar'; why = `Similar name “${[...w].join(' ').toUpperCase()}”`; }
      }
    }
    if (!g) continue;
    const e = groups.get(g);
    out.push({ txn: t, group: e.name, category: e.category, level, why });
  }
  return out;
}
