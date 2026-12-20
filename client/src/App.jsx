import { useEffect, useRef, useState } from 'react';

/* ============================================================
   API HELPERS
   aiHeaders() -> adds the key from the "AI settings" tab (if saved)
   api()       -> request to the backend, throws on error
   post()      -> JSON POST shortcut
   ============================================================ */
const aiHeaders = () => {
  let s = {};
  try { s = JSON.parse(localStorage.getItem('ai') || '{}'); } catch { /* ignore bad data */ }
  return s.key ? { 'x-ai-provider': s.provider || 'gemini', 'x-ai-key': s.key, 'x-ai-model': s.model || '' } : {};
};
const BASE = "https://reading-companion-2.onrender.com"
// const BASE = import.meta.env.VITE_API_URL || 'https://reading-companion-2.onrender.com';
const api = (url, opts = {}) => fetch(BASE +'/api' + url, { ...opts, headers: { ...aiHeaders(), ...(opts.headers || {}) } })
  .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; });
const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/* ============================================================
   APP (tabs, daily banner, daily reminder notification)
   ============================================================ */
export default function App() {
  const [tab, setTab] = useState('read');   // current tab
  const [stats, setStats] = useState(null); // streak, pages today, due words...
  const refresh = () => api('/stats').then(setStats).catch(() => {});

  // Reload stats on every tab change and ask for notification permission once
  useEffect(() => {
    refresh();
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  }, [tab]);

  // Daily reminder: fires once at the reminder time while the app is open
  useEffect(() => {
    const t = setInterval(() => {
      if (!stats || !('Notification' in window) || Notification.permission !== 'granted') return;
      const now = new Date().toTimeString().slice(0, 5), key = 'reminded-' + new Date().toDateString();
      if (now === stats.reminderTime && !localStorage.getItem(key) && stats.pagesToday < stats.goal) {
        new Notification('📚 Time to read', { body: `Read ${stats.goal} pages today. ${stats.due} words are waiting for revision.` });
        localStorage.setItem(key, '1'); // fire only once per day
      }
    }, 30000);
    return () => clearInterval(t);
  }, [stats]);

  const tabs = [['read', 'Read'], ['revise', `Revise${stats?.due ? ` (${stats.due})` : ''}`], ['words', 'My words'], ['dash', 'Progress'], ['settings', 'AI settings']];
  return (
    <div className="wrap">
      <h1 style={{ margin: '4px 0 12px' }}>Reading Companion</h1>

      {/* Banner shown until today's page goal is reached */}
      {stats && stats.pagesToday < stats.goal && (
        <div className="banner">Today: {stats.pagesToday} of {stats.goal} pages read. {stats.due > 0 && `${stats.due} words due for revision.`}</div>
      )}

      <nav>{tabs.map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</nav>

      {tab === 'read' && <Reader onChange={refresh} />}
      {tab === 'revise' && <Revise onDone={refresh} />}
      {tab === 'words' && <Words />}
      {tab === 'dash' && <Dash s={stats} />}
      {tab === 'settings' && <Settings />}
    </div>
  );
}

/* ============================================================
   REFLOW
   PDFs store a line break at the end of EVERY printed line.
   This joins those lines back into normal paragraphs.
   ============================================================ */
function reflow(raw = '') {
  const text = raw
    .replace(/\u00AD/g, '')                                              // remove invisible soft hyphens
    .replace(/[-\u2010\u2011]{2,}[ \t]*\n[ \t]*/g, '-')                  // real hyphenated word split over 2 lines (Coca-Cola)
    .replace(/([A-Za-z])[-\u2010\u2011][ \t]*\n[ \t]*(?=[a-z])/g, '$1')  // normal word split with hyphen (tight-ly -> tightly)
    .replace(/[-\u2010\u2011][ \t]*\n[ \t]*/g, '-')                      // any other hyphen at line end: keep one hyphen
    .replace(/[\u2010\u2011]/g, '-');                                    // fancy hyphens -> normal hyphen

  // Clean each line (tabs, non-breaking spaces, extra spaces) and drop empty lines
  const lines = text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

  // Longest line ~ full line width. A shorter line ending a sentence = end of paragraph
  const max = Math.max(1, ...lines.map(l => l.length));
  const paras = []; let cur = '';
  for (const l of lines) {
    cur += (cur ? ' ' : '') + l;
    if (/[.!?"”’:]$/.test(l) && l.length < max * 0.7) { paras.push(cur); cur = ''; }
  }
  if (cur) paras.push(cur);
  return paras;
}

/* ============================================================
   READER (upload, read, select text, AI explain, save)
   ============================================================ */
function Reader({ onChange }) {
  const [books, setBooks] = useState([]);   // library list
  const [book, setBook] = useState(null);   // opened book
  const [pg, setPg] = useState(null);       // current page {page,total,text}
  const [sel, setSel] = useState('');       // selected text
  const [res, setRes] = useState(null);     // AI explanation
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  const kind = useRef('word');

  const load = () => api('/books').then(setBooks);
  useEffect(() => { load(); }, []);

  // Open a book at its last read page
  const open = async (b, n) => { setBook(b); setRes(null); setSel(''); setPg(await api(`/books/${b._id}/page/${n || b.currentPage}`)); };

  // Next / previous page. Moving forward to a new page counts toward the daily goal
  const go = async d => {
    const n = pg.page + d; if (n < 1 || n > pg.total) return;
    setPg(await api(`/books/${book._id}/page/${n}`)); setRes(null); setSel('');
    await post(`/books/${book._id}/progress`, { page: n, advanced: d > 0 && n > (book.maxPage || book.currentPage) });
    book.maxPage = Math.max(book.maxPage || 0, n); onChange();
  };

  // Upload a PDF
  const upload = async e => {
    const f = e.target.files[0]; if (!f) return; setBusy(true); setErr('');
    const fd = new FormData(); fd.append('file', f);
    try { await api('/books', { method: 'POST', body: fd }); await load(); } catch (x) { setErr(x.message); }
    setBusy(false);
  };

  // Remember whatever text the user highlighted
  const grab = () => { const t = window.getSelection().toString().trim(); if (t) { setSel(t); setRes(null); setSaved(false); } };

  // Ask the AI to explain the selected text (kind = word | sentence | paragraph)
  const explain = async k => {
    kind.current = k; setBusy(true); setErr(''); setSaved(false);
    try { setRes(await post('/explain', { text: sel, kind: k, context: pg.text })); } catch (x) { setErr(x.message); }
    setBusy(false);
  };

  // Save the selected text to the personal vocabulary (MongoDB)
  const save = async category => {
    await post('/vocab', { bookId: book._id, text: sel, category, meaning: res.meaning, simple: res.simple, hindi: res.hindi, examples: res.examples, context: pg.text.slice(0, 300) });
    setSaved(true);
  };

  // ---------- Library screen (no book opened) ----------
  if (!book) return (
    <div>
      <p>Upload a PDF book with selectable text. Then read it here and select any word to get help.</p>
      <label className="pri" style={{ display: 'inline-block', padding: '9px 14px', borderRadius: 4, cursor: 'pointer', background: 'var(--sea)', color: '#fff' }}>
        {busy ? 'Reading your PDF…' : 'Upload PDF book'}<input type="file" accept=".pdf" hidden onChange={upload} disabled={busy} />
      </label>
      {err && <p style={{ color: 'var(--bad)' }}>{err}</p>}
      {books.map(b => <div className="item" key={b._id}><b>{b.title}</b> <span className="muted">page {b.currentPage} of {b.total}</span>{' '}<button className="sec" onClick={() => open(b)}>Continue reading</button></div>)}
    </div>
  );

  // Paragraphs of the current page (computed once per render)
  const paras = reflow(pg?.text);

  // ---------- Reading screen ----------
  return (
    <div>
      <div className="row"><button className="sec" onClick={() => { setBook(null); load(); }}>Library</button><b>{book.title}</b></div>

      {/* Page text shown as clean paragraphs */}
      <div className="page" onMouseUp={grab} onTouchEnd={() => setTimeout(grab, 300)}>
        {paras.length ? paras.map((p, i) => <p key={i}>{p}</p>) : <p>This page has no text.</p>}
      </div>

      <div className="row">
        <button className="sec" onClick={() => go(-1)}>Previous</button>
        <span className="muted">Page {pg?.page} of {pg?.total}</span>
        <button className="pri" onClick={() => go(1)}>Next page</button>
      </div>

      {/* AI helper panel appears after selecting text */}
      {sel && (
        <div className="panel">
          <div className="muted">Selected: “{sel.length > 120 ? sel.slice(0, 120) + '…' : sel}”</div>
          <div className="row">
            <button className="pri" disabled={busy} onClick={() => explain('word')}>Explain word</button>
            <button className="pri" disabled={busy} onClick={() => explain('sentence')}>Explain sentence</button>
            <button className="pri" disabled={busy} onClick={() => explain('paragraph')}>Explain paragraph</button>
          </div>
          {busy && <p>Thinking…</p>}
          {err && <p style={{ color: 'var(--bad)' }}>{err}</p>}
          {res && <Result r={res} />}
          {res && (saved ? <p style={{ color: 'var(--ok)' }}>Saved to My words.</p> :
            <div className="row">{['word', 'phrase', 'sentence', 'quote'].map(c => <button key={c} className="sec" onClick={() => save(c)}>Save as {c}</button>)}</div>)}
        </div>
      )}
    </div>
  );
}

/* ============================================================
   RESULT (shows the AI explanation)
   ============================================================ */
function Result({ r }) {
  return (
    <div>
      {r.meaning && <p><b>Meaning:</b> {r.meaning}</p>}
      {r.simple && <p><b>In simple words:</b> {r.simple}</p>}
      {r.hindi && <p><b>Hindi:</b> {r.hindi}</p>}
      {r.synonyms?.length > 0 && <p><b>Similar words:</b> {r.synonyms.join(', ')}</p>}
      {r.examples?.length > 0 && <div><b>Examples:</b><ul>{r.examples.map((e, i) => <li key={i}>{e}</li>)}</ul></div>}
      {r.difficult?.length > 0 && <div><b>Hard words here:</b><ul>{r.difficult.map((d, i) => <li key={i}>{d.word}: {d.meaning}</li>)}</ul></div>}
    </div>
  );
}

/* ============================================================
   REVISE (spaced-repetition quiz)
   ============================================================ */
function Revise({ onDone }) {
  const [qs, setQs] = useState(null);       // quiz questions from the AI
  const [i, setI] = useState(0);            // current question
  const [pick, setPick] = useState(null);   // chosen option
  const [score, setScore] = useState(0);
  const [err, setErr] = useState('');
  useEffect(() => { api('/quiz').then(setQs).catch(e => { setErr(e.message); setQs([]); }); }, []);

  if (!qs) return <p>Preparing your quiz…</p>;
  if (err) return <p style={{ color: 'var(--bad)' }}>Could not make the quiz: {err}. Check your key in the AI settings tab.</p>;
  if (!qs.length) return <p>Nothing to revise right now. Save words while reading and they will appear here.</p>;
  if (i >= qs.length) return <div><h2>Done: {score} of {qs.length} correct</h2><p>Wrong answers come back in 10 minutes. Correct ones return after 1, 3, 7, 15 and 30 days.</p></div>;

  const q = qs[i];
  // Save the result; the server schedules the next revision date
  const choose = async k => { if (pick !== null) return; setPick(k); const ok = k === q.answer; if (ok) setScore(s => s + 1); await post(`/revise/${q.id}`, { correct: ok }); onDone(); };
  return (
    <div>
      <p className="muted">Question {i + 1} of {qs.length}</p>
      <h2>{q.q}</h2>
      {q.options.map((o, k) => <button key={k} className={'opt' + (pick !== null ? (k === q.answer ? ' ok' : k === pick ? ' no' : '') : '')} onClick={() => choose(k)}>{o}</button>)}
      {pick !== null && <div className="panel"><b>{q.word}</b>: {q.meaning}<div className="row"><button className="pri" onClick={() => { setI(i + 1); setPick(null); }}>Next question</button></div></div>}
    </div>
  );
}

/* ============================================================
   WORDS (personal dictionary with category filter)
   ============================================================ */
function Words() {
  const [items, setItems] = useState([]);
  const [cat, setCat] = useState('all');
  const load = () => api('/vocab').then(setItems);
  useEffect(() => { load(); }, []);
  const shown = items.filter(v => cat === 'all' || v.category === cat);
  return (
    <div>
      <div className="row">{['all', 'word', 'phrase', 'sentence', 'quote'].map(c => <button key={c} className={c === cat ? 'pri' : 'sec'} onClick={() => setCat(c)}>{c}</button>)}</div>
      {!shown.length && <p>No saved items yet. Select text while reading and choose Save.</p>}
      {shown.map(v => (
        <div className="item" key={v._id}>
          <b>{v.text}</b> <span className="muted">{v.category} · revised {v.reps} times</span>
          <div>{v.meaning || v.simple}</div>{v.hindi && <div className="muted">{v.hindi}</div>}
          {v.examples?.[0] && <div className="muted">e.g. {v.examples[0]}</div>}
          <button className="sec" onClick={async () => { await api('/vocab/' + v._id, { method: 'DELETE' }); load(); }}>Delete</button>
        </div>
      ))}
    </div>
  );
}

/* ============================================================
   DASH (progress dashboard)
   ============================================================ */
function Dash({ s }) {
  if (!s) return <p>Loading…</p>;
  const max = Math.max(1, ...s.week.map(w => w.pages));
  const box = [['Reading streak (days)', s.streak], ['Pages today', `${s.pagesToday}/${s.goal}`], ['Total pages read', s.totalPages], ['Books', s.books],
    ['Words saved', s.words], ['Phrases saved', s.phrases], ['Sentences saved', s.sentences], ['Quotes saved', s.quotes],
    ['Words learned', s.learned], ['Due for revision', s.due], ['Weak words', s.weak]];
  return (
    <div>
      <div className="stats">{box.map(([l, v]) => <div className="stat" key={l}><b>{v}</b>{l}</div>)}</div>
      <h2>Last 7 reading days</h2>
      <div className="bars">{s.week.map(w => <div key={w.day} style={{ height: (w.pages / max) * 100 + '%' }} title={`${w.day}: ${w.pages} pages`} />)}</div>
    </div>
  );
}

/* ============================================================
   SETTINGS (use your own API key when the default one runs out)
   Saved only in this browser (localStorage), sent with each AI request
   ============================================================ */
function Settings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('ai') || '{}'); } catch { /* ignore bad data */ }
  const [provider, setProvider] = useState(saved.provider || 'gemini');
  const [key, setKey] = useState(saved.key || '');
  const [model, setModel] = useState(saved.model || '');
  const [msg, setMsg] = useState('');
  const box = { width: '100%', padding: 9, margin: '4px 0 12px', font: '16px Figtree', border: '1px solid var(--ink)', borderRadius: 4 };

  const save = () => { localStorage.setItem('ai', JSON.stringify({ provider, key: key.trim(), model: model.trim() })); setMsg('Saved. New requests will use this key first.'); };
  const clear = () => { localStorage.removeItem('ai'); setKey(''); setModel(''); setMsg('Removed. The server default is used again.'); };

  return (
    <div style={{ maxWidth: 520 }}>
      <p>Paste your own key if the default AI key runs out. It stays in this browser only.</p>
      <label>Provider
        <select style={box} value={provider} onChange={e => setProvider(e.target.value)}>
          <option value="gemini">Gemini</option>
          <option value="groq">Groq</option>
        </select>
      </label>
      <label>API key
        <input style={box} type="password" value={key} onChange={e => setKey(e.target.value)} placeholder="Paste key" autoComplete="off" />
      </label>
      <label>Model (optional)
        <input style={box} value={model} onChange={e => setModel(e.target.value)} placeholder={provider === 'groq' ? 'openai/gpt-oss-20b' : 'gemini-3.5-flash-lite'} />
      </label>
      <div className="row">
        <button className="pri" onClick={save}>Save settings</button>
        <button className="sec" onClick={clear}>Remove</button>
      </div>
      {msg && <p style={{ color: 'var(--ok)' }}>{msg}</p>}
    </div>
  );
}

























// import { useEffect, useRef, useState } from 'react';

// const api = (url, opts) => fetch('/api' + url, opts).then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; });
// const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// export default function App() {
//   const [tab, setTab] = useState('read');
//   const [stats, setStats] = useState(null);
//   const refresh = () => api('/stats').then(setStats).catch(() => {});
//   useEffect(() => {
//     refresh();
//     if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
//   }, [tab]);
//   // Daily reminder: fires once at reminder time while the app is open
//   useEffect(() => {
//     const t = setInterval(() => {
//       if (!stats || Notification.permission !== 'granted') return;
//       const now = new Date().toTimeString().slice(0, 5), key = 'reminded-' + new Date().toDateString();
//       if (now === stats.reminderTime && !localStorage.getItem(key) && stats.pagesToday < stats.goal) {
//         new Notification('📚 Time to read', { body: `Read ${stats.goal} pages today. ${stats.due} words are waiting for revision.` });
//         localStorage.setItem(key, '1');
//       }
//     }, 30000);
//     return () => clearInterval(t);
//   }, [stats]);

//   const tabs = [['read', 'Read'], ['revise', `Revise${stats?.due ? ` (${stats.due})` : ''}`], ['words', 'My words'], ['dash', 'Progress']];
//   return (
//     <div className="wrap">
//       <h1 style={{ margin: '4px 0 12px' }}>Reading Companion</h1>
//       {stats && stats.pagesToday < stats.goal && (
//         <div className="banner">Today: {stats.pagesToday} of {stats.goal} pages read. {stats.due > 0 && `${stats.due} words due for revision.`}</div>
//       )}
//       <nav>{tabs.map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</nav>
//       {tab === 'read' && <Reader onChange={refresh} />}
//       {tab === 'revise' && <Revise onDone={refresh} />}
//       {tab === 'words' && <Words />}
//       {tab === 'dash' && <Dash s={stats} />}
//     </div>
//   );
// }

// function reflow(raw = '') {
//   const text = raw
//     .replace(/\u00AD\s*\n\s*/g, '')                    // soft hyphen at line end
//     .replace(/[-\u2010\u2011][ \t]*\n[ \t]*/g, '-')    // hyphen at line end
//     .replace(/[\u2010\u2011]/g, '-');
//   const lines = text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
//   const max = Math.max(1, ...lines.map(l => l.length));
//   const paras = []; let cur = '';
//   for (const l of lines) {
//     cur += (cur ? ' ' : '') + l;
//     if (/[.!?"”’:]$/.test(l) && l.length < max * 0.7) { paras.push(cur); cur = ''; }
//   }
//   if (cur) paras.push(cur);
//   return paras;
// }

// function Reader({ onChange }) {
//   const [books, setBooks] = useState([]); const [book, setBook] = useState(null);
//   const [pg, setPg] = useState(null); const [sel, setSel] = useState(''); const [res, setRes] = useState(null);
//   const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [saved, setSaved] = useState(false);
//   const kind = useRef('word');
//   const load = () => api('/books').then(setBooks);
//   useEffect(() => { load(); }, []);
//   const open = async (b, n) => { setBook(b); setRes(null); setSel(''); setPg(await api(`/books/${b._id}/page/${n || b.currentPage}`)); };
//   const go = async d => {
//     const n = pg.page + d; if (n < 1 || n > pg.total) return;
//     setPg(await api(`/books/${book._id}/page/${n}`)); setRes(null); setSel('');
//     await post(`/books/${book._id}/progress`, { page: n, advanced: d > 0 && n > (book.maxPage || book.currentPage) });
//     book.maxPage = Math.max(book.maxPage || 0, n); onChange();
//   };
//   const upload = async e => {
//     const f = e.target.files[0]; if (!f) return; setBusy(true); setErr('');
//     const fd = new FormData(); fd.append('file', f);
//     try { await api('/books', { method: 'POST', body: fd }); await load(); } catch (x) { setErr(x.message); }
//     setBusy(false);
//   };
//   const grab = () => { const t = window.getSelection().toString().trim(); if (t) { setSel(t); setRes(null); setSaved(false); } };
//   const explain = async k => {
//     kind.current = k; setBusy(true); setErr(''); setSaved(false);
//     try { setRes(await post('/explain', { text: sel, kind: k, context: pg.text })); } catch (x) { setErr(x.message); }
//     setBusy(false);
//   };
//   const save = async category => {
//     await post('/vocab', { bookId: book._id, text: sel, category, meaning: res.meaning, simple: res.simple, hindi: res.hindi, examples: res.examples, context: pg.text.slice(0, 300) });
//     setSaved(true);
//   };

//   if (!book) return (
//     <div>
//       <p>Upload a PDF book with selectable text. Then read it here and tap any word to get help.</p>
//       <label className="pri" style={{ display: 'inline-block', padding: '9px 14px', borderRadius: 4, cursor: 'pointer', background: 'var(--sea)', color: '#fff' }}>
//         {busy ? 'Reading your PDF…' : 'Upload PDF book'}<input type="file" accept=".pdf" hidden onChange={upload} disabled={busy} />
//       </label>
//       {err && <p style={{ color: 'var(--bad)' }}>{err}</p>}
//       {books.map(b => <div className="item" key={b._id}><b>{b.title}</b> <span className="muted">page {b.currentPage} of {b.total}</span>{' '}<button className="sec" onClick={() => open(b)}>Continue reading</button></div>)}
//     </div>
//   );
//   return (
//     <div>
//       <div className="row"><button className="sec" onClick={() => { setBook(null); load(); }}>Library</button><b>{book.title}</b></div>
//       {/* <div className="page" onMouseUp={grab} onTouchEnd={() => setTimeout(grab, 300)}>{pg?.text || 'This page has no text.'}</div> */}
//       <div className="page" onMouseUp={grab} onTouchEnd={() => setTimeout(grab, 300)}>
//   {reflow(pg?.text).length ? reflow(pg.text).map((p, i) => <p key={i}>{p}</p>) : <p>This page has no text.</p>}
// </div>
//       <div className="row">
//         <button className="sec" onClick={() => go(-1)}>Previous</button>
//         <span className="muted">Page {pg?.page} of {pg?.total}</span>
//         <button className="pri" onClick={() => go(1)}>Next page</button>
//       </div>
//       {sel && (
//         <div className="panel">
//           <div className="muted">Selected: “{sel.length > 120 ? sel.slice(0, 120) + '…' : sel}”</div>
//           <div className="row">
//             <button className="pri" disabled={busy} onClick={() => explain('word')}>Explain word</button>
//             <button className="pri" disabled={busy} onClick={() => explain('sentence')}>Explain sentence</button>
//             <button className="pri" disabled={busy} onClick={() => explain('paragraph')}>Explain paragraph</button>
//           </div>
//           {busy && <p>Thinking…</p>}
//           {err && <p style={{ color: 'var(--bad)' }}>{err}</p>}
//           {res && <Result r={res} />}
//           {res && (saved ? <p style={{ color: 'var(--ok)' }}>Saved to My words.</p> :
//             <div className="row">{['word', 'phrase', 'sentence', 'quote'].map(c => <button key={c} className="sec" onClick={() => save(c)}>Save as {c}</button>)}</div>)}
//         </div>
//       )}
//     </div>
//   );
// }

// function Result({ r }) {
//   return (
//     <div>
//       {r.meaning && <p><b>Meaning:</b> {r.meaning}</p>}
//       {r.simple && <p><b>In simple words:</b> {r.simple}</p>}
//       {r.hindi && <p><b>Hindi:</b> {r.hindi}</p>}
//       {r.synonyms?.length > 0 && <p><b>Similar words:</b> {r.synonyms.join(', ')}</p>}
//       {r.examples?.length > 0 && <div><b>Examples:</b><ul>{r.examples.map((e, i) => <li key={i}>{e}</li>)}</ul></div>}
//       {r.difficult?.length > 0 && <div><b>Hard words here:</b><ul>{r.difficult.map((d, i) => <li key={i}>{d.word}: {d.meaning}</li>)}</ul></div>}
//     </div>
//   );
// }

// function Revise({ onDone }) {
//   const [qs, setQs] = useState(null); const [i, setI] = useState(0); const [pick, setPick] = useState(null); const [score, setScore] = useState(0);
//   useEffect(() => { api('/quiz').then(setQs).catch(() => setQs([])); }, []);
//   if (!qs) return <p>Preparing your quiz…</p>;
//   if (!qs.length) return <p>Nothing to revise right now. Save words while reading and they will appear here.</p>;
//   if (i >= qs.length) { return <div><h2>Done: {score} of {qs.length} correct</h2><p>Wrong answers come back in 10 minutes. Correct ones return after 1, 3, 7, 15 and 30 days.</p></div>; }
//   const q = qs[i];
//   const choose = async k => { if (pick !== null) return; setPick(k); const ok = k === q.answer; if (ok) setScore(s => s + 1); await post(`/revise/${q.id}`, { correct: ok }); onDone(); };
//   return (
//     <div>
//       <p className="muted">Question {i + 1} of {qs.length}</p>
//       <h2>{q.q}</h2>
//       {q.options.map((o, k) => <button key={k} className={'opt' + (pick !== null ? (k === q.answer ? ' ok' : k === pick ? ' no' : '') : '')} onClick={() => choose(k)}>{o}</button>)}
//       {pick !== null && <div className="panel"><b>{q.word}</b>: {q.meaning}<div className="row"><button className="pri" onClick={() => { setI(i + 1); setPick(null); }}>Next question</button></div></div>}
//     </div>
//   );
// }

// function Words() {
//   const [items, setItems] = useState([]); const [cat, setCat] = useState('all');
//   const load = () => api('/vocab').then(setItems); useEffect(() => { load(); }, []);
//   const shown = items.filter(v => cat === 'all' || v.category === cat);
//   return (
//     <div>
//       <div className="row">{['all', 'word', 'phrase', 'sentence', 'quote'].map(c => <button key={c} className={c === cat ? 'pri' : 'sec'} onClick={() => setCat(c)}>{c}</button>)}</div>
//       {!shown.length && <p>No saved items yet. Select text while reading and choose Save.</p>}
//       {shown.map(v => (
//         <div className="item" key={v._id}>
//           <b>{v.text}</b> <span className="muted">{v.category} · revised {v.reps} times</span>
//           <div>{v.meaning || v.simple}</div>{v.hindi && <div className="muted">{v.hindi}</div>}
//           {v.examples?.[0] && <div className="muted">e.g. {v.examples[0]}</div>}
//           <button className="sec" onClick={async () => { await api('/vocab/' + v._id, { method: 'DELETE' }); load(); }}>Delete</button>
//         </div>
//       ))}
//     </div>
//   );
// }

// function Dash({ s }) {
//   if (!s) return <p>Loading…</p>;
//   const max = Math.max(1, ...s.week.map(w => w.pages));
//   const box = [['Reading streak (days)', s.streak], ['Pages today', `${s.pagesToday}/${s.goal}`], ['Total pages read', s.totalPages], ['Books', s.books],
//     ['Words saved', s.words], ['Phrases saved', s.phrases], ['Sentences saved', s.sentences], ['Quotes saved', s.quotes],
//     ['Words learned', s.learned], ['Due for revision', s.due], ['Weak words', s.weak]];
//   return (
//     <div>
//       <div className="stats">{box.map(([l, v]) => <div className="stat" key={l}><b>{v}</b>{l}</div>)}</div>
//       <h2>Last 7 reading days</h2>
//       <div className="bars">{s.week.map(w => <div key={w.day} style={{ height: (w.pages / max) * 100 + '%' }} title={`${w.day}: ${w.pages} pages`} />)}</div>
//     </div>
//   );
// }
