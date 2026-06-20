// ============================================================
//  GOAL·IQ — Predictions API (Vercel Serverless Function)
//  Route: /api/predictions
//  Keys come from Vercel Environment Variables (never in code).
// ============================================================

const GEMINI_MODEL = 'gemini-2.5-flash-lite';
const GPT_MODEL = 'gpt-4o-mini';
const CLAUDE_MODEL = 'claude-sonnet-4-5';
const DATA_URL = 'https://raw.githubusercontent.com/openfootball/worldcup.json/master/2026/worldcup.json';

// in-memory cache (per warm serverless instance) — keyed by date
let MATCH_CACHE = null;
let ANALYSIS_CACHE = {};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const today = new Date().toISOString().slice(0, 10);
  try {
    const all = await getMatches();
    let games = all.filter((m) => m.date === today);
    if (!games.length) games = all.filter((m) => m.date >= today).slice(0, 4);
    if (!games.length) games = all.slice(-4);
    games = games.slice(0, 4);

    const matches = [];
    for (const m of games) {
      const an = await analyzeAI(m.team1, m.team2, m.group || m.round, today);
      matches.push({
        league: 'World Cup 2026 - ' + (m.group || m.round || ''),
        home: m.team1, away: m.team2, time: m.time || '', date: m.date, ...an,
      });
    }
    return res.status(200).json({ date: today, count: matches.length, matches });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
}

async function getMatches() {
  if (!MATCH_CACHE) {
    const r = await fetch(DATA_URL, { headers: { 'User-Agent': 'goaliq' } });
    const data = await r.json();
    MATCH_CACHE = data.matches || [];
  }
  return MATCH_CACHE;
}

function buildPrompt(home, away, stage) {
  return 'You are a world-class football analyst specializing in international tournaments. '
    + 'Analyze this 2026 FIFA World Cup match rigorously and produce a betting-grade prediction.\n\n'
    + 'IMPORTANT: The 2026 World Cup is hosted across the USA, Canada and Mexico. '
    + 'Unless one of the two teams is USA, Canada or Mexico, treat this as a NEUTRAL venue with NO home advantage. '
    + 'Never invent a home-field advantage.\n\n'
    + 'TEAM 1: ' + home + '\nTEAM 2: ' + away + '\nSTAGE: ' + (stage || 'Group stage') + '\n\n'
    + 'Weigh: squad quality & stars, recent form, FIFA ranking gap, head-to-head, tactical match-up, '
    + 'and tournament pressure. Be cautious with lesser-known nations but allow upset potential.\n'
    + 'Calibrate realistically: clear favorite 70-85%, even sides ~40-30-30, draws get fair weight (20-30%).\n\n'
    + 'Reply ONLY valid JSON, no markdown:\n'
    + '{"verdict":"' + home + '" or "' + away + '" or "Draw",'
    + '"home_prob":number,"draw_prob":number,"away_prob":number,'
    + '"confidence":number,"score":"final score like 2-1",'
    + '"angle":"one sharp analytical sentence in Hebrew — no home advantage unless a host nation plays"}\n'
    + '(home_prob = ' + home + ' win, away_prob = ' + away + ' win; sum = 100.)';
}

function parseJSON(text) {
  try { const m = String(text).replace(/```json|```/g, '').match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; } catch { return null; }
}

function mode(arr) { const c = {}; let best = arr[0], n = 0; arr.forEach((v) => { c[v] = (c[v] || 0) + 1; if (c[v] > n) { n = c[v]; best = v; } }); return best; }

function fallbackAnalyze(home, away) {
  const seed = [...((home || '') + (away || ''))].reduce((a, c) => a + c.charCodeAt(0), 0);
  const r = (n) => { const x = Math.sin(seed * n) * 10000; return x - Math.floor(x); };
  let h = 35 + Math.floor(r(1) * 40), d = 15 + Math.floor(r(2) * 20);
  let a = 100 - h - d; if (a < 5) { a = 5; h = 70; d = 25; }
  const top = h >= a && h >= d ? 'home' : a >= d ? 'away' : 'draw';
  return { h, d, a, verdict: top === 'home' ? home : top === 'away' ? away : 'Draw',
    conf: Math.round(Math.max(h, d, a) * 0.9), angle: 'Basic analysis.', models: [], byAI: false, score: '' };
}

async function analyzeAI(home, away, stage, today) {
  const key = today + '__' + home + '__' + away;
  if (ANALYSIS_CACHE[key]) return ANALYSIS_CACHE[key];

  const prompt = buildPrompt(home, away, stage);
  const jobs = [];
  if (process.env.GEMINI_KEY) jobs.push({ name: 'Gemini', col: '#4285f4', fn: () => askGemini(prompt) });
  if (process.env.OPENAI_KEY) jobs.push({ name: 'GPT-4o', col: '#19c37d', fn: () => askGPT(prompt) });
  if (process.env.ANTHROPIC_KEY) jobs.push({ name: 'Claude', col: '#cc785c', fn: () => askClaude(prompt) });
  if (!jobs.length) return fallbackAnalyze(home, away);

  const settled = await Promise.allSettled(jobs.map(async (j) => {
    try { return await j.fn(); }
    catch (e) { await new Promise((r) => setTimeout(r, 2000)); return await j.fn(); }
  }));

  const votes = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') { const p = parseJSON(s.value); if (p) votes.push({ name: jobs[i].name, col: jobs[i].col, data: p }); }
  });
  if (!votes.length) return fallbackAnalyze(home, away);

  const avg = (k) => Math.round(votes.reduce((s, v) => s + (Number(v.data[k]) || 0), 0) / votes.length);
  const h = avg('home_prob'), d = avg('draw_prob'), a = avg('away_prob');
  const verdicts = votes.map((v) => v.data.verdict);
  const top = mode(verdicts);
  const agree = new Set(verdicts).size === 1 && votes.length > 1;
  const angle = (votes.find((v) => v.data.angle) || {}).data?.angle || '';
  const models = votes.map((v) => ({ name: v.name, col: v.col, pick: v.data.verdict, score: v.data.score || '' }));
  const scores = votes.map((v) => v.data.score).filter(Boolean);
  const topScore = scores.length ? mode(scores) : '';

  const result = { h, d, a, verdict: top, conf: Math.min(99, avg('confidence') + (agree ? 6 : 0)),
    angle, models, score: topScore, byAI: true, panelSize: votes.length };
  ANALYSIS_CACHE[key] = result;
  return result;
}

async function askGemini(prompt) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${process.env.GEMINI_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 500, temperature: 0.3 } }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

async function askGPT(prompt) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_KEY },
    body: JSON.stringify({ model: GPT_MODEL, max_tokens: 500, temperature: 0.3, messages: [{ role: 'user', content: prompt }] }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.choices?.[0]?.message?.content || '';
}

async function askClaude(prompt) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 500, messages: [{ role: 'user', content: prompt }] }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.content?.[0]?.text || '';
}
