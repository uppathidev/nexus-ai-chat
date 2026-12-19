import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

// --- Hardening ---
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', 1);

app.use(cors({
    origin: process.env.ALLOWED_ORIGIN || true,
    methods: ['GET', 'POST'],
    maxAge: 86400
}));
app.use(express.json({ limit: '32kb' }));

// Serve only the static assets we need — never the project root (which contains .env).
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// Block any request attempting to traverse to sensitive files.
app.use((req, res, next) => {
    if (/(^|\/)(\.env|node_modules|server\.js|package(-lock)?\.json|\.git)/i.test(req.path)) {
        return res.status(404).end();
    }
    next();
});

// --- Tunables ---
const SYSTEM_PROMPT = 'You are NexusChat — a concise, friendly assistant. Keep answers short and focused. Use Markdown (code blocks, lists) only when it genuinely helps. No preamble, no sign-off. If asked, admit you are a lightweight chat tool and cannot handle very long documents, multi-file codebases, deep research, or long-running agent tasks.';
const PROBE_PROMPT = 'Reply: ok';
const PROBE_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 45_000;

const MAX_USER_CHARS = 4000;      // single-message hard cap (~1k tokens)
const MAX_TOTAL_CHARS = 12_000;   // whole-history cap (~3k tokens)
const MAX_HISTORY_TURNS = 8;      // most recent 8 turns (4 pairs)
const MAX_OUTPUT_TOKENS = 512;    // keep responses tight → cheap + fast

// Lightweight-tool guardrail. Reject obvious heavy asks before spending tokens.
const HEAVY_PATTERNS = [
    /\b(entire|whole|full)\s+(codebase|repo(sitory)?|project|application|app)\b/i,
    /\bbuild\s+(me\s+)?(a\s+)?(complete|full|production|real[- ]?world)\s+(app|application|system|website|game|platform)\b/i,
    /\bgenerate\s+\d{3,}\s+(lines|pages|words|rows)\b/i,
    /\b(write|create|produce)\s+a\s+(\d{2,}\s*(page|chapter|minute|hour)|novel|book|thesis|dissertation|research paper)\b/i,
    /\bsummari[sz]e\s+this\s+(document|pdf|book|transcript)\b/i,
    /\banalyze\s+this\s+(dataset|csv|spreadsheet|log file)\b/i,
    /\b(autonomous|multi[- ]?step)\s+(agent|crawler|scraper|pipeline)\b/i,
    /\btrain\s+(a|an|my)\s+(model|network|llm)\b/i
];
const HEAVY_REFUSAL = "I'm a lightweight chat tool — great for quick questions, short code snippets, drafting a message, or explaining a concept. That ask is too heavy for me (long documents, full apps, multi-step agent work, model training, large-data analysis aren't supported). Can you break it down into a smaller question?";

function isHeavyAsk(text) {
    if (text.length > MAX_USER_CHARS) return true;
    return HEAVY_PATTERNS.some(p => p.test(text));
}

// --- Provider calls (OpenAI-compatible shape + Gemini) ---

function toOpenAIMessages(convo) {
    return [{ role: 'system', content: SYSTEM_PROMPT }, ...convo];
}

async function callOpenRouter(convo, model, { maxTokens = MAX_OUTPUT_TOKENS } = {}) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
            'HTTP-Referer': process.env.PUBLIC_URL || `http://localhost:${PORT}`,
            'X-Title': 'NexusChat'
        },
        body: JSON.stringify({
            model,
            messages: toOpenAIMessages(convo),
            temperature: 0.6,
            max_tokens: maxTokens
        })
    });
    if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 160)}`);
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('empty');
    return text;
}

async function callGroq(convo, model, { maxTokens = MAX_OUTPUT_TOKENS } = {}) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
        },
        body: JSON.stringify({
            model,
            messages: toOpenAIMessages(convo),
            temperature: 0.6,
            max_tokens: maxTokens
        })
    });
    if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 160)}`);
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('empty');
    return text;
}

function toGeminiContents(convo) {
    return convo.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
    }));
}

async function callGemini(convo, model, { maxTokens = MAX_OUTPUT_TOKENS } = {}) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents: toGeminiContents(convo),
            generationConfig: { temperature: 0.6, maxOutputTokens: maxTokens, topP: 0.95 }
        })
    });
    if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 160)}`);
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text).filter(Boolean).join('\n')?.trim();
    if (!text) {
        const reason = data?.promptFeedback?.blockReason;
        throw new Error(reason ? `blocked (${reason})` : 'empty');
    }
    return text;
}

// --- Candidate discovery ---

async function discoverOpenRouterCandidates() {
    if (!process.env.OPENROUTER_API_KEY) return [];
    try {
        const res = await fetch('https://openrouter.ai/api/v1/models');
        if (!res.ok) return [];
        const { data } = await res.json();
        const free = data.filter(m => {
            const p = m.pricing || {};
            return parseFloat(p.prompt || '0') === 0 && parseFloat(p.completion || '0') === 0;
        });
        const score = (m) => {
            const id = m.id.toLowerCase();
            let s = 0;
            if (/deepseek-chat|deepseek-v3|llama-3\.3|llama-4|qwen2\.5-72b|qwen3|glm-4/.test(id)) s += 100;
            if (/70b|72b|405b|235b/.test(id)) s += 50;
            if (/instruct|chat|-it\b/.test(id)) s += 20;
            if (/vision|image|preview|exp\b/.test(id)) s -= 20;
            return s;
        };
        return free.sort((a, b) => score(b) - score(a)).map(m => m.id);
    } catch { return []; }
}

async function discoverGeminiCandidates() {
    if (!process.env.GEMINI_API_KEY) return [];
    try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${process.env.GEMINI_API_KEY}`);
        if (!res.ok) return [];
        const { models } = await res.json();
        const usable = models.filter(m =>
            (m.supportedGenerationMethods || []).includes('generateContent') &&
            /flash|lite/i.test(m.name) &&
            !/embedding|aqa|image|vision/i.test(m.name)
        );
        const score = (m) => {
            const id = m.name.toLowerCase();
            let s = 0;
            if (/latest$/.test(id)) s += 100;
            if (/flash-lite/.test(id)) s += 30;
            if (/flash/.test(id)) s += 20;
            const v = id.match(/gemini-(\d+(?:\.\d+)?)/);
            if (v) s += parseFloat(v[1]) * 5;
            if (/exp|preview/.test(id)) s -= 50;
            return s;
        };
        return usable.sort((a, b) => score(b) - score(a)).map(m => m.name.replace(/^models\//, ''));
    } catch { return []; }
}

function discoverGroqCandidates() {
    if (!process.env.GROQ_API_KEY) return [];
    return ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
}

// --- Probe + chain build ---

function withTimeout(promise, ms) {
    let t;
    return Promise.race([
        promise.finally(() => clearTimeout(t)),
        new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms); })
    ]);
}

async function probe(_name, call) {
    try {
        const t0 = Date.now();
        // Minimum tokens — just verify liveness. Keep probe cost tiny.
        const text = await withTimeout(call([{ role: 'user', content: PROBE_PROMPT }], { maxTokens: 8 }), PROBE_TIMEOUT_MS);
        return { ok: true, latency: Date.now() - t0, sample: text.slice(0, 20) };
    } catch (err) {
        return { ok: false, error: (err.message || String(err)).slice(0, 120) };
    }
}

let verifiedChain = [];
let lastProbeAt = 0;

async function buildVerifiedChain() {
    lastProbeAt = Date.now();
    const [orList, geminiList] = await Promise.all([discoverOpenRouterCandidates(), discoverGeminiCandidates()]);
    const groqList = discoverGroqCandidates();

    const orProbes = orList.slice(0, 6).map(m => ({ name: `openrouter:${m}`, call: (c, o) => callOpenRouter(c, m, o) }));
    const geminiProbes = geminiList.slice(0, 4).map(m => ({ name: `gemini:${m}`, call: (c, o) => callGemini(c, m, o) }));
    const groqProbes = groqList.map(m => ({ name: `groq:${m}`, call: (c, o) => callGroq(c, m, o) }));

    const candidates = [...orProbes, ...groqProbes, ...geminiProbes];
    console.log(`[probe] ${candidates.length} candidates (or:${orProbes.length} groq:${groqProbes.length} gemini:${geminiProbes.length})`);

    const results = [];
    for (let i = 0; i < candidates.length; i += 5) {
        const batch = candidates.slice(i, i + 5);
        const out = await Promise.all(batch.map(async c => ({ ...c, result: await probe(c.name, c.call) })));
        results.push(...out);
    }

    const working = results.filter(r => r.result.ok);
    const rank = (name) => name.startsWith('openrouter:') ? 0 : name.startsWith('groq:') ? 1 : 2;
    working.sort((a, b) => (rank(a.name) - rank(b.name)) || (a.result.latency - b.result.latency));

    verifiedChain = working.map(w => ({ name: w.name, call: w.call }));

    console.log(`[probe] verified ${verifiedChain.length}/${candidates.length}:`);
    verifiedChain.forEach((p, i) => console.log(`  ${i + 1}. ${p.name}`));
    if (!verifiedChain.length) console.error('[probe] no providers working — check keys');
}

// --- Rate limit (per-IP, in-memory token bucket) ---

const buckets = new Map();
const BUCKET_CAPACITY = 20;        // burst
const BUCKET_REFILL_PER_SEC = 0.2; // ~12/min
setInterval(() => {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, v] of buckets) if (v.updated < cutoff) buckets.delete(k);
}, 60_000).unref?.();

function rateLimit(req, res, next) {
    const ip = req.ip || req.socket.remoteAddress || 'anon';
    const now = Date.now();
    let b = buckets.get(ip);
    if (!b) { b = { tokens: BUCKET_CAPACITY, updated: now }; buckets.set(ip, b); }
    const elapsed = (now - b.updated) / 1000;
    b.tokens = Math.min(BUCKET_CAPACITY, b.tokens + elapsed * BUCKET_REFILL_PER_SEC);
    b.updated = now;
    if (b.tokens < 1) {
        res.set('Retry-After', '10');
        return res.status(429).json({ error: 'Too many requests — slow down a bit.' });
    }
    b.tokens -= 1;
    next();
}

// --- Routes ---

function normalizeConvo(body) {
    const { message, messages } = body || {};
    let convo;
    if (Array.isArray(messages) && messages.length) {
        convo = messages
            .filter(m => m && typeof m.content === 'string' && m.content.trim() && (m.role === 'user' || m.role === 'assistant'))
            .map(m => ({ role: m.role, content: m.content.trim() }));
    } else if (typeof message === 'string' && message.trim()) {
        convo = [{ role: 'user', content: message.trim() }];
    } else {
        return { error: 'Message is required' };
    }
    if (!convo.length || convo[convo.length - 1].role !== 'user') {
        return { error: 'Last message must be from user' };
    }

    // Trim to last N turns.
    if (convo.length > MAX_HISTORY_TURNS) convo = convo.slice(-MAX_HISTORY_TURNS);

    // Truncate overly long messages (keep head + tail so the gist survives).
    for (const m of convo) {
        if (m.content.length > MAX_USER_CHARS) {
            m.content = m.content.slice(0, MAX_USER_CHARS - 200) + '\n…[truncated]…\n' + m.content.slice(-150);
        }
    }

    // Total budget: drop oldest turns until under MAX_TOTAL_CHARS.
    let total = convo.reduce((s, m) => s + m.content.length, 0);
    while (convo.length > 2 && total > MAX_TOTAL_CHARS) {
        total -= convo.shift().content.length;
    }

    return { convo };
}

app.post('/api/chat', rateLimit, async (req, res) => {
    const parsed = normalizeConvo(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { convo } = parsed;

    const lastUser = convo[convo.length - 1].content;
    if (isHeavyAsk(lastUser)) {
        return res.json({
            model: 'nexus:guard',
            choices: [{ message: { role: 'assistant', content: HEAVY_REFUSAL } }]
        });
    }

    if (!verifiedChain.length) {
        return res.status(503).json({ error: 'Providers unavailable. Please try again shortly.' });
    }

    const failures = [];
    for (const provider of verifiedChain) {
        try {
            const text = await withTimeout(provider.call(convo), REQUEST_TIMEOUT_MS);
            return res.json({
                model: provider.name,
                choices: [{ message: { role: 'assistant', content: text } }]
            });
        } catch (err) {
            failures.push(`${provider.name}: ${(err.message || '').slice(0, 80)}`);
        }
    }

    console.warn('[chat] all providers failed:', failures.join(' | '));
    res.status(502).json({ error: 'All providers failed. Please try again.' });
});

app.get('/api/health', (_req, res) => {
    res.json({
        status: verifiedChain.length ? 'ok' : 'degraded',
        providers: verifiedChain.length,
        lastProbeAt: new Date(lastProbeAt).toISOString()
    });
});

// Catch-all 404 for anything we don't serve.
app.use((_req, res) => res.status(404).end());

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));
process.on('uncaughtException', (err) => console.error('[uncaughtException]', err));

app.listen(PORT, async () => {
    console.log(`NexusChat listening on :${PORT}`);
    await buildVerifiedChain();
    setInterval(buildVerifiedChain, 2 * 60 * 60 * 1000).unref?.();
});
