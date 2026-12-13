import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import OpenAI from 'openai';
import crypto from 'node:crypto';

const app = express();
const port = Number(process.env.PORT || 8080);
const MAX_ROWS = Number(process.env.MAX_ROWS || 1000);
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || 5));
const MAX_RETRIES = Math.max(0, Number(process.env.MAX_RETRIES || 3));
const JOB_TTL_MS = Math.max(60000, Number(process.env.JOB_TTL_MS || 30 * 60 * 1000));
const MODEL = process.env.OPENAI_MODEL || 'gpt-6-luna';
const jobs = new Map();

const client = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
console.log(`OPENAI_API_KEY configured: ${Boolean(client)}`);
if (!client) console.warn('OPENAI_API_KEY is not set. AI requests will fail until it is configured.');

app.use(cors());
app.use(express.json({ limit: '8mb' }));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const transient = err => {
  const status = err?.status ?? err?.statusCode;
  return status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599) || err?.code === 'ETIMEDOUT';
};

function cleanText(v) { return String(v ?? '').trim(); }
function cleanupJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    const timestamp = Date.parse(job.finishedAt || job.createdAt || '') || 0;
    if (timestamp && timestamp < cutoff) jobs.delete(id);
  }
}
setInterval(cleanupJobs, Math.min(JOB_TTL_MS, 5 * 60 * 1000)).unref();

async function generateOne(item, platform, language) {
  if (!client) throw new Error('OPENAI_API_KEY is not configured on the server');
  const name = cleanText(item.name || item.title || item.product_name);
  const details = cleanText(item.details || item.description || item.product_details || JSON.stringify(item));
  if (!name) throw new Error('Missing product name');
  if (!details) throw new Error('Missing product details');

  const response = await client.responses.create({
    model: MODEL,
    input: [
      {
        role: 'system',
        content: 'You are an ecommerce copywriter. Create accurate product listings from supplied facts. Never invent specifications, certifications, measurements, materials, warranties, or claims that are not present in the source data.'
      },
      {
        role: 'user',
        content: `Create a ${platform} product listing in ${language}. Return ONLY valid JSON with keys title, description, bullets, seo_title, seo_description. Product name: ${name}. Product details: ${details}`
      }
    ]
  });
  const text = response.output_text?.trim();
  if (!text) throw new Error('AI returned empty output');
  try {
    const parsed = JSON.parse(text.replace(/^\`\`\`json\s*/i, '').replace(/\s*\`\`\`$/, ''));
    if (!parsed.title || !parsed.description) throw new Error('AI response missing title/description');
    return { ...item, ...parsed, bullets: Array.isArray(parsed.bullets) ? parsed.bullets.join(' | ') : String(parsed.bullets ?? '') };
  } catch {
    return { ...item, title: name, description: text, bullets: '', seo_title: '', seo_description: '' };
  }
}

async function withRetry(fn) {
  let last;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try { return await fn(); }
    catch (err) {
      last = err;
      if (attempt === MAX_RETRIES || !transient(err)) throw err;
      await sleep(Math.min(15000, 750 * 2 ** attempt + Math.floor(Math.random() * 400)));
    }
  }
  throw last;
}

async function processJob(job) {
  job.status = 'running';
  const results = [];
  const failed = [];
  let next = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= job.items.length) return;
      const item = job.items[index];
      try {
        const result = await withRetry(() => generateOne(item, job.platform, job.language));
        results[index] = result;
      } catch (error) {
        failed.push({ index, item, error: error?.message || 'Generation failed' });
      }
      job.completed = results.filter(Boolean).length + failed.length;
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, job.items.length) }, worker));
  job.results = results.filter(Boolean);
  job.failed = failed.sort((a,b) => a.index - b.index);
  job.status = job.failed.length === job.total ? 'failed' : 'completed';
  if (job.status === 'failed') job.error = 'All products failed after retries.';
  job.finishedAt = new Date().toISOString();
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'ListingForge AI', model: MODEL, openaiConfigured: Boolean(client) }));

app.get('/', (_req, res) => res.json({ service: 'ListingForge AI', status: 'online', health: '/health', endpoints: ['/api/generate', '/api/bulk', '/api/jobs/:id', '/api/jobs/:id/results'] }));

app.post('/api/generate', async (req, res) => {
  try {
    const { name, details, platform = 'Shopify', language = 'English' } = req.body || {};
    const result = await withRetry(() => generateOne({ name, details }, platform, language));
    res.json({ ...result, text: result.description });
  } catch (err) {
    res.status(502).json({ error: err?.message || 'AI generation failed' });
  }
});

app.post('/api/bulk', (req, res) => {
  const { items, platform = 'Shopify', language = 'English' } = req.body || {};
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'items must be a non-empty array' });
  if (!items.every(item => item && typeof item === 'object' && !Array.isArray(item))) return res.status(400).json({ error: 'Each item must be an object.' });
  if (items.length > MAX_ROWS) return res.status(400).json({ error: `Maximum ${MAX_ROWS} products per job.` });
  const id = crypto.randomUUID();
  const job = { id, status: 'queued', total: items.length, completed: 0, items, platform, language, results: [], failed: [], createdAt: new Date().toISOString() };
  jobs.set(id, job);
  processJob(job).catch(error => { job.status = 'failed'; job.error = error?.message || 'Job failed'; });
  res.status(202).json({ jobId: id, status: job.status, total: job.total });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ id: job.id, status: job.status, total: job.total, completed: job.completed, failed: job.failed.length, error: job.error || null });
});

app.get('/api/jobs/:id/results', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'completed') return res.status(409).json({ error: 'Job is not completed', status: job.status });
  res.json({ items: job.results, failed: job.failed });
});


const salesRequests = new Map();
app.post('/api/sales/analyze', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (salesRequests.get(ip) || []).filter(t => now - t < 60 * 60 * 1000);
  if (recent.length >= 5) return res.status(429).json({ error: 'Free demo limit reached: 5 analyses per hour per IP. Please try again later.' });
  if (!client) return res.status(503).json({ error: 'AI service is not configured. Please contact the site owner.' });
  const { website = '', businessType = '', country = '', language = 'English', goal = 'Get more customers', details = '' } = req.body || {};
  if (!businessType.trim() || !country.trim()) return res.status(400).json({ error: 'Please enter the business type and target country.' });
  if (website) { let parsed; try { parsed = new URL(website.trim()); } catch { return res.status(400).json({ error: 'Enter a valid website URL.' }); } if (!['http:', 'https:'].includes(parsed.protocol)) return res.status(400).json({ error: 'Website must start with https:// or http://.' }); }
  if ([website, businessType, country, goal, details].some(v => String(v).length > 1500)) return res.status(400).json({ error: 'Each field must be 1,500 characters or fewer.' });
  recent.push(now); salesRequests.set(ip, recent);
  try {
    const prompt = [
      'You are a practical, multilingual international small-business sales and marketing advisor.',
      'Create a useful business growth report for the business described below.',
      'If a public website URL is supplied, use web search to look for publicly available information about that exact business and website. If you cannot verify it, clearly say so and base the report only on user-provided details.',
      'Never invent company facts, traffic, revenue, conversion rates, contacts, customer names, or performance data.',
      'Clearly label verified observations, assumptions, and recommendations separately.',
      'Do not claim to have contacted anyone. Do not send emails or messages.',
      'Provide: (1) short business snapshot, (2) likely customer segments, (3) 5 practical sales opportunities, (4) a 7-day action plan, (5) 3 ethical customer-acquisition channels, (6) one personalized outreach email draft in the requested language with an English translation, (7) 3 measurable KPIs.',
      'Respect privacy, anti-spam rules, and local marketing laws. Do not recommend scraping personal data or mass unsolicited messaging.',
      'Write the entire report in ' + language + ', except the explicitly requested English translation.',
      '\nBusiness type: ' + businessType +
      '\nTarget country/market: ' + country +
      '\nWebsite: ' + (website || 'Not provided') +
      '\nMain goal: ' + goal +
      '\nAdditional business details: ' + (details || 'Not provided')
    ].join('\n');
    const response = await client.responses.create({
      model: MODEL,
      tools: [{ type: 'web_search' }],
      input: prompt
    });
    const report = response.output_text?.trim();
    if (!report) throw new Error('The AI returned an empty report.');
    res.json({ report, model: MODEL, researchedWebsite: Boolean(website) });
  } catch (err) {
    console.error('Sales analysis failed:', err?.message || err);
    res.status(502).json({ error: 'Analysis failed: ' + (err?.message || 'AI request error') });
  }
});


const emailSendRequests = new Map();
app.post('/api/sales/send', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (emailSendRequests.get(ip) || []).filter(t => now - t < 60 * 60 * 1000);
  if (recent.length >= 10) return res.status(429).json({ error: 'Sending limit reached. Try again later.' });
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.SALES_FROM_EMAIL;
  if (!apiKey || !from) return res.status(503).json({ error: 'Email sending is not configured yet. The owner must add a Resend API key and a verified sender address.' });
  const { to = '', subject = '', text = '', confirmed = false } = req.body || {};
  const recipient = String(to).trim(), title = String(subject).trim(), body = String(text).trim();
  if (confirmed !== true) return res.status(400).json({ error: 'Please review the email and confirm before sending.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) return res.status(400).json({ error: 'Enter a valid recipient email address.' });
  if (!title || title.length > 200) return res.status(400).json({ error: 'Subject is required and must be 200 characters or fewer.' });
  if (!body || body.length > 10000) return res.status(400).json({ error: 'Email text is required and must be 10,000 characters or fewer.' });
  recent.push(now); emailSendRequests.set(ip, recent);
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [recipient], subject: title, text: body })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Email provider rejected send:', response.status, data?.message || data?.name || 'unknown error');
      return res.status(502).json({ error: 'Email provider could not send this message. Check the sender verification and provider settings.' });
    }
    res.json({ ok: true, id: data.id || null, message: 'Email accepted by the email provider.' });
  } catch (error) {
    console.error('Email sending failed:', error?.message || error);
    res.status(502).json({ error: 'Could not connect to the email provider.' });
  }
});

app.listen(port, '0.0.0.0', () => console.log(`ListingForge AI backend listening on port ${port}`));
