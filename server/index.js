import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import mongoose from 'mongoose';
import cron from 'node-cron';
import pdf from 'pdf-parse/lib/pdf-parse.js';

// ---------- Settings from .env ----------
const { GEMINI_API_KEY, GEMINI_MODEL = 'gemini-3.5-flash-lite', MONGO_URI, PORT = 3001 } = process.env;
const GOAL = +process.env.DAILY_PAGES_GOAL || 2;          // pages to read per day
const REMINDER_TIME = process.env.REMINDER_TIME || '20:00';
const STEPS = [0, 1, 3, 7, 15, 30];                       // days between revisions

// ---------- Database models ----------
const Book = mongoose.model('Book', new mongoose.Schema({
  title: String, pages: [String], currentPage: { type: Number, default: 1 },
}, { timestamps: true }));
const Vocab = mongoose.model('Vocab', new mongoose.Schema({
  bookId: mongoose.Schema.Types.ObjectId, text: String, category: { type: String, default: 'word' },
  meaning: String, simple: String, hindi: String, examples: [String], context: String,
  reps: { type: Number, default: 0 }, wrong: { type: Number, default: 0 },
  due: { type: Date, default: () => new Date() },
}, { timestamps: true }));
const Progress = mongoose.model('Progress', new mongoose.Schema({
  day: { type: String, unique: true }, pages: { type: Number, default: 0 },
}));

const today = () => new Date().toISOString().slice(0, 10);

/* ============================================================
   AI PROVIDERS
   Order of tries for every AI request:
   1) the key you typed in the app's "AI settings" tab (if any)
   2) Gemini key from .env
   3) Groq key from .env
   ============================================================ */

// Reads the optional AI settings sent by the frontend (never stored or logged)
const ownCfg = req => ({ provider: req.get('x-ai-provider'), key: req.get('x-ai-key'), model: req.get('x-ai-model') });

// Provider 1: Gemini. key/model default to the .env values
async function askGemini(prompt, key = GEMINI_API_KEY, model = GEMINI_MODEL) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.4 } }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'Gemini error');
  return JSON.parse(j.candidates[0].content.parts[0].text);
}

// Provider 2: Groq. key/model default to the .env values
async function askGroq(prompt, key = process.env.GROQ_API_KEY, model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b') {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' }, // Groq JSON mode always returns an object
      temperature: 0.4,
      max_completion_tokens: 2000,              // room for reasoning + the JSON answer
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'Groq error');
  const out = JSON.parse(j.choices[0].message.content);
  // The quiz expects an array. If the model wrapped it like {questions:[...]}, unwrap it.
  const keys = Object.keys(out);
  return keys.length === 1 && Array.isArray(out[keys[0]]) ? out[keys[0]] : out;
}

// Main AI function used by all routes: tries each provider until one works
async function gemini(prompt, own = {}) {
  const tries = [];
  if (own.key) tries.push(() => own.provider === 'groq'
    ? askGroq(prompt, own.key, own.model || undefined)
    : askGemini(prompt, own.key, own.model || undefined));
  if (GEMINI_API_KEY) tries.push(() => askGemini(prompt));
  if (process.env.GROQ_API_KEY) tries.push(() => askGroq(prompt));
  if (!tries.length) throw new Error('No AI key set. Add one in .env or in the AI settings tab.');
  let last;
  for (const t of tries) {
    try { return await t(); } catch (e) { last = e; console.warn('AI provider failed:', e.message); }
  }
  throw last;
}

// ---------- Express setup ----------
const app = express();
app.use(cors(), express.json());
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 60e6 } });
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(500).json({ error: e.message }));

app.get('/health', (_, res) => res.json({ ok: true }));
// ---------- Books ----------
// Upload a PDF and store its text page by page
app.post('/api/books', upload.single('file'), wrap(async (req, res) => {
  const pages = [];
  await pdf(req.file.buffer, {
    pagerender: async p => {
      const t = await p.getTextContent();
      let out = '', y;
      for (const it of t.items) { out += (y === it.transform[5] || y === undefined ? '' : '\n') + it.str; y = it.transform[5]; }
      pages[p.pageIndex] = out;
      return out;
    },
  });
  const book = await Book.create({ title: req.file.originalname.replace(/\.pdf$/i, ''), pages: pages.map(p => p || '') });
  res.json({ _id: book._id });
}));

// Library list
app.get('/api/books', wrap(async (_, res) => {
  const books = await Book.find({}, 'title currentPage pages').lean();
  res.json(books.map(b => ({ _id: b._id, title: b.title, currentPage: b.currentPage, total: b.pages.length })));
}));

// One page of a book
app.get('/api/books/:id/page/:n', wrap(async (req, res) => {
  const b = await Book.findById(req.params.id).lean();
  const n = Math.min(Math.max(+req.params.n, 1), b.pages.length);
  res.json({ page: n, total: b.pages.length, text: b.pages[n - 1] });
}));

// Save reading position and count new pages toward today's goal
app.post('/api/books/:id/progress', wrap(async (req, res) => {
  const { page, advanced } = req.body;
  await Book.findByIdAndUpdate(req.params.id, { currentPage: page });
  if (advanced) await Progress.findOneAndUpdate({ day: today() }, { $inc: { pages: 1 } }, { upsert: true });
  res.json({ ok: true });
}));

// ---------- AI explanation ----------
app.post('/api/explain', wrap(async (req, res) => {
  const { text, kind, context } = req.body; // kind: word | sentence | paragraph
  const task = {
    word: 'Explain this word as used in the context. Fields: meaning (simple English, max 15 words), hindi (Hindi meaning), examples (array of 3 strings: a simple sentence, a daily-conversation sentence, a professional sentence), synonyms (array), simple (one-line plain restatement of the context sentence).',
    sentence: 'Explain this sentence for an English learner. Fields: simple (rewrite in very simple English), meaning (what it means in 1-2 sentences), hindi (Hindi translation), difficult (array of {word, meaning}), examples (array of 1 similar everyday sentence).',
    paragraph: 'Explain this paragraph for an English learner. Fields: simple (rewrite in very simple English, short), meaning (main idea in 1 sentence), hindi (short Hindi summary), difficult (array of up to 6 {word, meaning}), examples (empty array).',
  }[kind] || '';
  res.json(await gemini(
    `You are a friendly English tutor for a non-native speaker. Reply ONLY with JSON.\n${task}\n\nSelected text: "${text}"\nSurrounding context: "${(context || '').slice(0, 800)}"`,
    ownCfg(req) // uses the key from the AI settings tab if present
  ));
}));

// ---------- Saved vocabulary ----------
app.post('/api/vocab', wrap(async (req, res) => res.json(await Vocab.create(req.body))));
app.get('/api/vocab', wrap(async (_, res) => res.json(await Vocab.find().sort('-createdAt').lean())));
app.delete('/api/vocab/:id', wrap(async (req, res) => res.json(await Vocab.findByIdAndDelete(req.params.id))));

// ---------- Quiz for items that are due ----------
app.get('/api/quiz', wrap(async (req, res) => {
  const items = await Vocab.find({ due: { $lte: new Date() } }).sort('due').limit(8).lean();
  if (!items.length) return res.json([]);
  const list = items.map((v, i) => `${i}: "${v.text}" = ${v.meaning || v.simple}`).join('\n');
  const out = await gemini(
    `Make one multiple-choice question per item to test an English learner. Mix styles: "What does X mean?" or a fill-in-the-blank sentence. 4 options, one correct, simple wording. Reply ONLY with JSON: an array of {i (item index), q, options (4 strings), answer (index 0-3)}.\n${list}`,
    ownCfg(req) // uses the key from the AI settings tab if present
  );
  res.json(out.map(o => ({ ...o, id: items[o.i]?._id, word: items[o.i]?.text, meaning: items[o.i]?.meaning })).filter(o => o.id));
}));

// ---------- Spaced repetition: correct -> next step, wrong -> restart ----------
app.post('/api/revise/:id', wrap(async (req, res) => {
  const v = await Vocab.findById(req.params.id);
  if (req.body.correct) {
    v.reps = Math.min(v.reps + 1, STEPS.length - 1);
    v.due = new Date(Date.now() + STEPS[v.reps] * 864e5);   // next revision in N days
  } else {
    v.reps = 0; v.wrong += 1;
    v.due = new Date(Date.now() + 10 * 60e3);               // wrong: try again in 10 minutes
  }
  await v.save();
  res.json({ nextInDays: STEPS[v.reps] });
}));

// ---------- Dashboard stats ----------
app.get('/api/stats', wrap(async (_, res) => {
  const [vocab, due, prog, books] = await Promise.all([
    Vocab.find({}, 'category reps wrong').lean(), Vocab.countDocuments({ due: { $lte: new Date() } }),
    Progress.find().sort('-day').lean(), Book.countDocuments(),
  ]);
  const days = new Map(prog.filter(p => p.pages > 0).map(p => [p.day, p.pages]));
  let streak = 0; const d = new Date();
  if (!days.has(today())) d.setDate(d.getDate() - 1);
  while (days.has(d.toISOString().slice(0, 10))) { streak++; d.setDate(d.getDate() - 1); }
  const by = c => vocab.filter(v => v.category === c).length;
  res.json({
    books, goal: GOAL, reminderTime: REMINDER_TIME, pagesToday: days.get(today()) || 0, streak, due,
    totalPages: prog.reduce((s, p) => s + p.pages, 0), week: prog.slice(0, 7).reverse().map(p => ({ day: p.day, pages: p.pages })),
    words: by('word'), phrases: by('phrase'), sentences: by('sentence'), quotes: by('quote'),
    learned: vocab.filter(v => v.reps >= 4).length, weak: vocab.filter(v => v.wrong >= 2).length,
  });
}));

// ---------- Daily reminder (prints in the server terminal) ----------
cron.schedule(`${REMINDER_TIME.split(':')[1]} ${REMINDER_TIME.split(':')[0]} * * *`, async () => {
  const p = await Progress.findOne({ day: today() });
  if ((p?.pages || 0) < GOAL) console.log(`📚 Reminder: read ${GOAL} pages today and revise your words.`);
});

// ---------- Start ----------
await mongoose.connect(MONGO_URI);
app.listen(PORT, () => console.log(`Server on :${PORT}`));




















// import 'dotenv/config';
// import express from 'express';
// import cors from 'cors';
// import multer from 'multer';
// import mongoose from 'mongoose';
// import cron from 'node-cron';
// import pdf from 'pdf-parse/lib/pdf-parse.js';

// const { GEMINI_API_KEY, GEMINI_MODEL = 'gemini-2.5-flash', MONGO_URI, PORT = 3001 } = process.env;
// const GOAL = +process.env.DAILY_PAGES_GOAL || 2;
// const REMINDER_TIME = process.env.REMINDER_TIME || '20:00';
// const STEPS = [0, 1, 3, 7, 15, 30]; // days between revisions

// const Book = mongoose.model('Book', new mongoose.Schema({
//   title: String, pages: [String], currentPage: { type: Number, default: 1 },
// }, { timestamps: true }));
// const Vocab = mongoose.model('Vocab', new mongoose.Schema({
//   bookId: mongoose.Schema.Types.ObjectId, text: String, category: { type: String, default: 'word' },
//   meaning: String, simple: String, hindi: String, examples: [String], context: String,
//   reps: { type: Number, default: 0 }, wrong: { type: Number, default: 0 },
//   due: { type: Date, default: () => new Date() },
// }, { timestamps: true }));
// const Progress = mongoose.model('Progress', new mongoose.Schema({
//   day: { type: String, unique: true }, pages: { type: Number, default: 0 },
// }));

// const today = () => new Date().toISOString().slice(0, 10);

// // async function gemini(prompt) {
// //   const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`, {
// //     method: 'POST', headers: { 'Content-Type': 'application/json' },
// //     body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.4 } }),
// //   });
// //   const j = await r.json();
// //   if (!r.ok) throw new Error(j.error?.message || 'Gemini error');
// //   return JSON.parse(j.candidates[0].content.parts[0].text);
// // }


// // ---------- AI call with automatic backup ----------

// // Provider 1: Gemini (your main API)
// async function askGemini(prompt) {
  
//   const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`, {
//     method: 'POST', headers: { 'Content-Type': 'application/json' },
//     body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.4 } }),
//   });
//   console.log("ask gemniapi")
//   const j = await r.json();
//   if (!r.ok) throw new Error(j.error?.message || 'Gemini error');
//   return JSON.parse(j.candidates[0].content.parts[0].text);
// }

// // Provider 2: Groq (backup, used only if Gemini fails)
// async function askGroq(prompt) {
//   const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
//     method: 'POST',
//     headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
//     body: JSON.stringify({
//       model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
//       messages: [{ role: 'user', content: prompt }],
//       response_format: { type: 'json_object' }, // Groq JSON mode always returns an object
//       temperature: 0.4,
//     }),
//   });
//   console.log("askGrop api")
//   const j = await r.json();
//   if (!r.ok) throw new Error(j.error?.message || 'Groq error');
//   const out = JSON.parse(j.choices[0].message.content);
//   // The quiz expects an array. If the model wrapped it like {questions:[...]}, unwrap it.
//   const keys = Object.keys(out);
//   return keys.length === 1 && Array.isArray(out[keys[0]]) ? out[keys[0]] : out;
// }

// // Same name as before, so the rest of your code does not change
// async function gemini(prompt) {
//   try {
//     return await askGemini(prompt);
//   } catch (e) {
//     console.warn('Gemini failed:', e.message);
//     if (!process.env.GROQ_API_KEY) throw e;   // no backup key set: show the Gemini error
//     return await askGroq(prompt);             // otherwise try Groq
//   }
// }

// const app = express();
// app.use(cors(), express.json());
// const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 60e6 } });
// const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(500).json({ error: e.message }));

// app.post('/api/books', upload.single('file'), wrap(async (req, res) => {
//   const pages = [];
//   await pdf(req.file.buffer, {
//     pagerender: async p => {
//       const t = await p.getTextContent();
//       let out = '', y;
//       for (const it of t.items) { out += (y === it.transform[5] || y === undefined ? '' : '\n') + it.str; y = it.transform[5]; }
//       pages[p.pageIndex] = out;
//       return out;
//     },
//   });
//   const book = await Book.create({ title: req.file.originalname.replace(/\.pdf$/i, ''), pages: pages.map(p => p || '') });
//   res.json({ _id: book._id });
// }));

// app.get('/api/books', wrap(async (_, res) => {
//   const books = await Book.find({}, 'title currentPage pages').lean();
//   res.json(books.map(b => ({ _id: b._id, title: b.title, currentPage: b.currentPage, total: b.pages.length })));
// }));

// app.get('/api/books/:id/page/:n', wrap(async (req, res) => {
//   const b = await Book.findById(req.params.id).lean();
//   const n = Math.min(Math.max(+req.params.n, 1), b.pages.length);
//   res.json({ page: n, total: b.pages.length, text: b.pages[n - 1] });
// }));

// // Save reading position and count new pages toward today's goal
// app.post('/api/books/:id/progress', wrap(async (req, res) => {
//   const { page, advanced } = req.body;
//   await Book.findByIdAndUpdate(req.params.id, { currentPage: page });
//   if (advanced) await Progress.findOneAndUpdate({ day: today() }, { $inc: { pages: 1 } }, { upsert: true });
//   res.json({ ok: true });
// }));

// app.post('/api/explain', wrap(async (req, res) => {
//   const { text, kind, context } = req.body; // kind: word | sentence | paragraph
//   const task = {
//     word: 'Explain this word as used in the context. Fields: meaning (simple English, max 15 words), hindi (Hindi meaning), examples (array of 3 strings: a simple sentence, a daily-conversation sentence, a professional sentence), synonyms (array), simple (one-line plain restatement of the context sentence).',
//     sentence: 'Explain this sentence for an English learner. Fields: simple (rewrite in very simple English), meaning (what it means in 1-2 sentences), hindi (Hindi translation), difficult (array of {word, meaning}), examples (array of 1 similar everyday sentence).',
//     paragraph: 'Explain this paragraph for an English learner. Fields: simple (rewrite in very simple English, short), meaning (main idea in 1 sentence), hindi (short Hindi summary), difficult (array of up to 6 {word, meaning}), examples (empty array).',
//   }[kind] || '';
//   res.json(await gemini(`You are a friendly English tutor for a non-native speaker. Reply ONLY with JSON.\n${task}\n\nSelected text: "${text}"\nSurrounding context: "${(context || '').slice(0, 800)}"`));
// }));

// app.post('/api/vocab', wrap(async (req, res) => res.json(await Vocab.create(req.body))));
// app.get('/api/vocab', wrap(async (_, res) => res.json(await Vocab.find().sort('-createdAt').lean())));
// app.delete('/api/vocab/:id', wrap(async (req, res) => res.json(await Vocab.findByIdAndDelete(req.params.id))));

// // Quiz for items that are due (Gemini writes multiple-choice questions)
// app.get('/api/quiz', wrap(async (_, res) => {
//   const items = await Vocab.find({ due: { $lte: new Date() } }).sort('due').limit(8).lean();
//   if (!items.length) return res.json([]);
//   const list = items.map((v, i) => `${i}: "${v.text}" = ${v.meaning || v.simple}`).join('\n');
//   const out = await gemini(`Make one multiple-choice question per item to test an English learner. Mix styles: "What does X mean?" or a fill-in-the-blank sentence. 4 options, one correct, simple wording. Reply ONLY with JSON: an array of {i (item index), q, options (4 strings), answer (index 0-3)}.\n${list}`);
//   res.json(out.map(o => ({ ...o, id: items[o.i]?._id, word: items[o.i]?.text, meaning: items[o.i]?.meaning })).filter(o => o.id));
// }));

// // Spaced repetition: correct → next step, wrong → restart
// app.post('/api/revise/:id', wrap(async (req, res) => {
//   const v = await Vocab.findById(req.params.id);
//   if (req.body.correct) v.reps = Math.min(v.reps + 1, STEPS.length - 1);
//   else { v.reps = 0; v.wrong += 1; }
//   v.due = new Date(Date.now() + STEPS[v.reps] * 864e5 - (STEPS[v.reps] === 0 ? 0 : 0));
//   if (!req.body.correct) v.due = new Date(Date.now() + 10 * 60e3);
//   await v.save();
//   res.json({ nextInDays: STEPS[v.reps] });
// }));

// app.get('/api/stats', wrap(async (_, res) => {
//   const [vocab, due, prog, books] = await Promise.all([
//     Vocab.find({}, 'category reps wrong').lean(), Vocab.countDocuments({ due: { $lte: new Date() } }),
//     Progress.find().sort('-day').lean(), Book.countDocuments(),
//   ]);
//   const days = new Map(prog.filter(p => p.pages > 0).map(p => [p.day, p.pages]));
//   let streak = 0; const d = new Date();
//   if (!days.has(today())) d.setDate(d.getDate() - 1);
//   while (days.has(d.toISOString().slice(0, 10))) { streak++; d.setDate(d.getDate() - 1); }
//   const by = c => vocab.filter(v => v.category === c).length;
//   res.json({
//     books, goal: GOAL, reminderTime: REMINDER_TIME, pagesToday: days.get(today()) || 0, streak, due,
//     totalPages: prog.reduce((s, p) => s + p.pages, 0), week: prog.slice(0, 7).reverse().map(p => ({ day: p.day, pages: p.pages })),
//     words: by('word'), phrases: by('phrase'), sentences: by('sentence'), quotes: by('quote'),
//     learned: vocab.filter(v => v.reps >= 4).length, weak: vocab.filter(v => v.wrong >= 2).length,
//   });
// }));

// cron.schedule(`${REMINDER_TIME.split(':')[1]} ${REMINDER_TIME.split(':')[0]} * * *`, async () => {
//   const p = await Progress.findOne({ day: today() });
//   if ((p?.pages || 0) < GOAL) console.log(`📚 Reminder: read ${GOAL} pages today and revise your words.`);
// });

// await mongoose.connect(MONGO_URI);
// app.listen(PORT, () => console.log(`Server on :${PORT}`));
