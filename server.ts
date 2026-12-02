import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { getApp, getApps, initializeApp, type App as FirebaseAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import JSZip from 'jszip';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';
const OWNER_ADMIN_EMAIL = 'yab112emu@gmail.com';

function getFirebaseAdminApp(): FirebaseAdminApp | null {
  try {
    const cfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { projectId?: string };
    if (!cfg.projectId || cfg.projectId === 'remixed-project-id') return null;
    return getApps().length ? getApp() : initializeApp({ projectId: cfg.projectId });
  } catch {
    return null;
  }
}

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', '.git', '.aistudio', '.gmp_cache']);

function addProjectFilesToZip(zip: JSZip, rootDir: string, relDir = ''): void {
  const currentDir = relDir ? path.join(rootDir, relDir) : rootDir;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    // Never include local secret env files or generated zip files
    if (entry.name === '.env' || (entry.name.startsWith('.env.') && entry.name !== '.env.example')) {
      continue;
    }
    if (entry.name.endsWith('.zip') || entry.name.endsWith('.log')) continue;

    const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const fullPath = path.join(rootDir, nextRel);
    if (entry.isDirectory()) {
      addProjectFilesToZip(zip, rootDir, nextRel);
    } else if (entry.isFile()) {
      zip.file(nextRel, fs.readFileSync(fullPath));
    }
  }
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  am: 'Amharic (አማርኛ)',
  om: 'Afaan Oromoo',
  ar: 'Arabic (العربية)',
  ti: 'Tigrinya (ትግርኛ)',
};

interface CatalogContextItem {
  id?: string;
  name?: string;
  category?: string;
  supplierName?: string;
  supplierLocation?: string;
  price?: number;
  unit?: string;
  stock?: number;
}

function formatCatalogSummary(products: unknown): {
  text: string;
  byId: Map<string, CatalogContextItem>;
} {
  const byId = new Map<string, CatalogContextItem>();
  if (!Array.isArray(products)) {
    return { text: '', byId };
  }
  const lines = (products as CatalogContextItem[]).slice(0, 50).map((p) => {
    const id = String(p?.id ?? '').slice(0, 128);
    const name = String(p?.name ?? '').slice(0, 100);
    const cat = String(p?.category ?? '').slice(0, 60);
    const sup = String(p?.supplierName ?? '').slice(0, 100);
    const loc = String(p?.supplierLocation ?? '').slice(0, 100);
    const price = Number(p?.price ?? 0);
    const unit = String(p?.unit ?? '').slice(0, 40);
    const stock = Number(p?.stock ?? 0);
    if (id) {
      byId.set(id, { id, name, category: cat, supplierName: sup, supplierLocation: loc, price, unit, stock });
    }
    return `- [id=${id}] ${name} (${cat}) | Supplier: ${sup} (${loc}) | Price: ETB ${price.toLocaleString()} ${unit} | Stock: ${stock}`;
  });
  return { text: lines.join('\n'), byId };
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientAiError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|ETIMEDOUT|ECONNRESET|fetch failed/i.test(
    msg
  );
}

function formatAiError(error: unknown, fallback: string): { status: number; message: string } {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  if (/GEMINI_API_KEY is not configured/i.test(raw)) {
    return {
      status: 503,
      message: 'Trade Desk advisor is not configured yet. Please check Settings > Secrets.',
    };
  }
  if (/API_KEY_INVALID|PERMISSION_DENIED|API key not valid/i.test(raw)) {
    return {
      status: 503,
      message:
        'Unable to verify the AI service key. Please check your Gemini API key in Settings > Secrets.',
    };
  }
  if (/503|UNAVAILABLE|high demand|overloaded/i.test(raw)) {
    return {
      status: 503,
      message: 'Selam is busy with many requests right now. Please try again in a few seconds.',
    };
  }
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(raw)) {
    return {
      status: 429,
      message: 'Too many requests in a short time. Please wait a moment and try again.',
    };
  }
  if (/413|PayloadTooLarge/i.test(raw)) {
    return {
      status: 413,
      message: 'That photo is too large. Please try a smaller or clearer picture.',
    };
  }
  if (raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        return { status: 502, message: parsed.error.message };
      }
    } catch {
      // fall through
    }
  }
  return { status: 500, message: raw && raw.length < 180 ? raw : fallback };
}

function safeJsonParse<T>(rawText: string | undefined, fallback: T): T {
  if (!rawText) return fallback;
  let cleaned = rawText.trim();
  // Remove optional ```json ... ``` markdown fences
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        return fallback;
      }
    }
    return fallback;
  }
}

type GenerateParams = Parameters<GoogleGenAI['models']['generateContent']>[0];

async function generateWithRetry(ai: GoogleGenAI, params: GenerateParams) {
  const backoffs = [500, 1200];
  let lastError: unknown;

  for (let attempt = 0; attempt <= backoffs.length; attempt += 1) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      lastError = err;
      if (!isTransientAiError(err) || attempt === backoffs.length) {
        break;
      }
      await sleep(backoffs[attempt]);
    }
  }

  // If primary model is temporarily unavailable (503/429), retry once with gemini-3.1-flash-lite
  if (isTransientAiError(lastError) && params.model !== 'gemini-3.1-flash-lite') {
    const fallbackConfig = params.config ? { ...params.config } : undefined;
    if (fallbackConfig && 'thinkingConfig' in fallbackConfig) {
      delete (fallbackConfig as { thinkingConfig?: unknown }).thinkingConfig;
    }
    return await ai.models.generateContent({
      ...params,
      model: 'gemini-3.1-flash-lite',
      config: fallbackConfig,
    });
  }

  throw lastError;
}

function buildAlternatingHistory(
  history: unknown
): Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> {
  if (!Array.isArray(history)) return [];
  const valid = history
    .filter(
      (item): item is { role: 'user' | 'model'; text: string } =>
        Boolean(item) &&
        typeof item === 'object' &&
        ((item as { role?: unknown }).role === 'user' ||
          (item as { role?: unknown }).role === 'model') &&
        typeof (item as { text?: unknown }).text === 'string' &&
        (item as { text: string }).text.trim().length > 0
    )
    .slice(-10);

  // Drop any leading model turn so conversation always starts with a user message
  while (valid.length > 0 && valid[0].role === 'model') {
    valid.shift();
  }

  // Enforce strict user -> model alternation
  const normalized: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  for (const item of valid) {
    const text = item.text.trim().slice(0, 1200);
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === item.role) {
      prev.parts[0].text = `${prev.parts[0].text}\n${text}`.slice(0, 1600);
    } else {
      normalized.push({ role: item.role, parts: [{ text }] });
    }
  }

  // If the last entry is already a user message, drop it because we append the live user message next
  if (normalized.length > 0 && normalized[normalized.length - 1].role === 'user') {
    normalized.pop();
  }

  return normalized;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '6mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'ethio-connect' });
  });

  app.get('/api/config/maps', (_req, res) => {
    const apiKey =
      process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '';
    res.json({ apiKey });
  });

  app.get('/api/admin/export-source', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const adminApp = getFirebaseAdminApp();
      if (!adminApp) {
        res.status(503).json({ error: 'Firebase verification is not configured.' });
        return;
      }

      const decoded = await getAdminAuth(adminApp).verifyIdToken(token);
      if (!decoded.email_verified || decoded.email !== OWNER_ADMIN_EMAIL) {
        res.status(403).json({ error: 'Only the owner admin can export the source archive.' });
        return;
      }

      const zip = new JSZip();
      addProjectFilesToZip(zip, __dirname);
      const buffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="ethio-connect-source.zip"');
      res.send(buffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to export source archive.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/ai/chat', async (req, res) => {
    try {
      const { message, history = [], language = 'en', products = [] } = req.body as {
        message?: unknown;
        history?: unknown;
        language?: unknown;
        products?: unknown;
      };

      if (typeof message !== 'string' || !message.trim()) {
        res.status(400).json({ error: 'Please enter a message.' });
        return;
      }

      const cleanMessage = message.trim().slice(0, 800);
      const langKey = typeof language === 'string' && LANGUAGE_NAMES[language] ? language : 'en';
      const targetLang = LANGUAGE_NAMES[langKey];
      const { text: safeCatalog } = formatCatalogSummary(products);

      const safeHistory = buildAlternatingHistory(history);
      const contents = [
        ...safeHistory,
        { role: 'user' as const, parts: [{ text: cleanMessage }] },
      ];

      const ai = createGeminiClient();
      const systemInstruction = [
        'You are Selam, the friendly, multilingual Ethiopian wholesale trade coordinator at the Ethio Connect Trade Desk.',
        'You are fluent in English, Amharic (አማርኛ), Afaan Oromoo, Tigrinya (ትግርኛ), Arabic (العربية), and other languages spoken by Ethiopian traders.',
        `LANGUAGE RULE: Always reply in the exact language the user writes in or asks for (Amharic, Afaan Oromoo, Tigrinya, Arabic, Somali, etc.), even if the interface setting says ${targetLang}. Only default to ${targetLang} when the message has no clear language (such as numbers or product names alone). Never say you can only speak one language.`,
        'Speak naturally like a helpful Ethiopian wholesale market coordinator—warm, clear, practical, concise, never robotic or full of corporate jargon.',
        'Reference only the products, ETB prices, stock counts, and suppliers listed in the live catalog below. If an item is not listed, say so honestly.',
        'Mention available payment methods when asked: Cash on Delivery, Direct Pay, Telebirr (+251 984 193 405), and CBE Birr (+251 943 107 211 / Acc 1000482919408). Support phones: +251 984 193 405, +251 943 107 211, +251 984 140 735.',
        'If a user wants to supply goods: guide them to the Supplier Partnership Form on the page where they can add their TIN number and mark their warehouse on the map.',
        safeCatalog ? `\nLive Marketplace Catalog:\n${safeCatalog}` : '',
      ].join('\n');

      const response = await generateWithRetry(ai, {
        model: 'gemini-4-hydrogen',
        contents,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });

      const reply = response.text?.trim();
      if (!reply) {
        res.status(502).json({ error: 'Selam could not put together a reply just now. Please try again.' });
        return;
      }

      res.json({ reply });
    } catch (error) {
      const formatted = formatAiError(error, 'Unable to reach Trade Desk right now.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/ai/build-basket', async (req, res) => {
    try {
      const { goal, budgetEtb, language = 'en', products = [] } = req.body as {
        goal?: unknown;
        budgetEtb?: unknown;
        language?: unknown;
        products?: unknown;
      };

      if (typeof goal !== 'string' || !goal.trim()) {
        res.status(400).json({ error: 'Please describe what your shop or project needs.' });
        return;
      }

      const cleanGoal = goal.trim().slice(0, 600);
      const numericBudget = Number(budgetEtb);
      const hasBudget = Number.isFinite(numericBudget) && numericBudget > 0;
      const langKey = typeof language === 'string' && LANGUAGE_NAMES[language] ? language : 'en';
      const targetLang = LANGUAGE_NAMES[langKey];
      const { text: safeCatalog, byId } = formatCatalogSummary(products);

      if (byId.size === 0) {
        res.status(400).json({ error: 'No catalog products available right now.' });
        return;
      }

      const ai = createGeminiClient();
      const prompt = [
        `Retailer Goal: ${cleanGoal}`,
        hasBudget
          ? `Strict Maximum Budget: ETB ${numericBudget.toLocaleString()} (keep total at or below ETB ${numericBudget.toLocaleString()})`
          : 'Budget: Flexible (recommend practical wholesale quantities)',
        `Catalog:\n${safeCatalog}`,
      ].join('\n\n');

      const response = await generateWithRetry(ai, {
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction: [
            'You are Selam, an Ethiopian wholesale sourcing helper building a ready-to-order cart from the catalog.',
            `LANGUAGE RULE: Write summary and item reasons strictly in ${targetLang}, unless the Retailer Goal itself is clearly written in another language (such as Amharic, Afaan Oromoo, Tigrinya, or Arabic), in which case match that language. Do not switch out of English just because a neighborhood or city name like Bole or Merkato is mentioned.`,
            'Only pick productId values that exist in the catalog AND have Stock > 0.',
            'Do not repeat the same productId twice. Respect each item Stock ceiling and keep the combined ETB total within the Strict Maximum Budget when one is given.',
          ].join('\n'),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: {
                type: Type.STRING,
                description: 'Friendly 1-2 sentence human explanation of the wholesale basket plan.',
              },
              items: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    productId: { type: Type.STRING },
                    quantity: { type: Type.INTEGER },
                    reason: { type: Type.STRING },
                  },
                },
              },
            },
          },
        },
      });

      const parsed = safeJsonParse<{
        summary?: string;
        items?: Array<{ productId?: string; quantity?: number; reason?: string }>;
      }>(response.text, {});

      const seenIds = new Set<string>();
      const verifiedItems: Array<{
        productId: string;
        productName: string;
        price: number;
        unit: string;
        quantity: number;
        lineTotal: number;
        reason: string;
      }> = [];

      for (const raw of parsed.items || []) {
        if (!raw.productId || seenIds.has(raw.productId)) continue;
        const match = byId.get(raw.productId);
        if (!match || !match.stock || match.stock <= 0 || !match.price) continue;
        seenIds.add(raw.productId);
        const qty = Math.min(match.stock, Math.max(1, Math.floor(Number(raw.quantity) || 1)));
        verifiedItems.push({
          productId: match.id!,
          productName: match.name || 'Product',
          price: match.price,
          unit: match.unit || 'unit',
          quantity: qty,
          lineTotal: match.price * qty,
          reason: String(raw.reason || '').slice(0, 180),
        });
      }

      // Enforce strict ETB budget ceiling by trimming quantities from highest-cost lines first
      let estimatedTotalEtb = verifiedItems.reduce((sum, item) => sum + item.lineTotal, 0);
      if (hasBudget && estimatedTotalEtb > numericBudget && verifiedItems.length > 0) {
        let guard = 0;
        while (estimatedTotalEtb > numericBudget && verifiedItems.length > 0 && guard < 500) {
          guard += 1;
          // Prefer reducing an item with quantity > 1 first; otherwise drop the priciest item if cheaper items remain
          const multiIdx = verifiedItems.findIndex((i) => i.quantity > 1);
          if (multiIdx >= 0) {
            // Pick the multi-unit item with largest lineTotal
            let bestIdx = multiIdx;
            for (let idx = 0; idx < verifiedItems.length; idx += 1) {
              if (
                verifiedItems[idx].quantity > 1 &&
                verifiedItems[idx].lineTotal > verifiedItems[bestIdx].lineTotal
              ) {
                bestIdx = idx;
              }
            }
            verifiedItems[bestIdx].quantity -= 1;
            verifiedItems[bestIdx].lineTotal =
              verifiedItems[bestIdx].price * verifiedItems[bestIdx].quantity;
          } else if (verifiedItems.length > 1) {
            // Remove the item with highest price so smaller essentials stay inside budget
            let maxIdx = 0;
            for (let idx = 1; idx < verifiedItems.length; idx += 1) {
              if (verifiedItems[idx].price > verifiedItems[maxIdx].price) {
                maxIdx = idx;
              }
            }
            verifiedItems.splice(maxIdx, 1);
          } else {
            // Single item left at qty 1 that exceeds budget
            if (verifiedItems[0].price > numericBudget) {
              verifiedItems.length = 0;
            }
            break;
          }
          estimatedTotalEtb = verifiedItems.reduce((sum, item) => sum + item.lineTotal, 0);
        }
      }

      estimatedTotalEtb = verifiedItems.reduce((sum, item) => sum + item.lineTotal, 0);

      res.json({
        summary:
          parsed.summary?.trim() ||
          (verifiedItems.length > 0
            ? 'Prepared a wholesale basket matched to live supplier stock.'
            : 'No catalog items fit inside that budget—try increasing your budget slightly.'),
        estimatedTotalEtb,
        items: verifiedItems,
      });
    } catch (error) {
      const formatted = formatAiError(error, 'Unable to build your wholesale basket.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/ai/restock-plan', async (req, res) => {
    try {
      const {
        product,
        currentStock,
        dailySales,
        leadDays,
        marketSeasonNote = '',
        language = 'en',
      } = req.body as {
        product?: CatalogContextItem;
        currentStock?: unknown;
        dailySales?: unknown;
        leadDays?: unknown;
        marketSeasonNote?: unknown;
        language?: unknown;
      };

      if (!product || !product.name) {
        res.status(400).json({ error: 'Select a valid product first.' });
        return;
      }

      const stock = Math.max(0, Number(currentStock) || 0);
      const daily = Math.max(0.1, Number(dailySales) || 1);
      const lead = Math.max(0, Number(leadDays) || 3);
      const seasonNote = String(marketSeasonNote ?? '').trim().slice(0, 200);
      const langKey = typeof language === 'string' && LANGUAGE_NAMES[language] ? language : 'en';
      const targetLang = LANGUAGE_NAMES[langKey];

      const exactDaysRemaining = Number((stock / daily).toFixed(1));
      const bufferDays = seasonNote ? 8 : 5;
      const neededBaseline = Math.max(0, Math.ceil(daily * (lead + bufferDays) - stock));

      const ai = createGeminiClient();
      const prompt = [
        `Product: ${product.name} (${product.category || 'Wholesale'})`,
        `Supplier: ${product.supplierName || 'Verified Supplier'} (${product.supplierLocation || 'Ethiopia'})`,
        `Unit Price: ETB ${Number(product.price || 0).toLocaleString()} ${product.unit || ''}`,
        `Supplier Warehouse Available Stock: ${Number(product.stock ?? 0)}`,
        `Retailer's Current On-Hand Stock: ${stock}`,
        `Average Daily Sales Velocity: ${daily} units/day`,
        `Calculated Days Remaining: ${exactDaysRemaining} days`,
        `Supplier Lead Time: ${lead} days`,
        seasonNote ? `Upcoming Local Event / Season Context: ${seasonNote}` : 'Season Context: Normal weekly trade',
      ].join('\n');

      const response = await generateWithRetry(ai, {
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction: [
            'You are Selam, an experienced Ethiopian shop inventory advisor giving practical, plain-spoken restock advice.',
            `Write reasoning and tip naturally in ${targetLang} (or match the language of the season note if written in Amharic, Afaan Oromoo, Tigrinya, Arabic, etc.).`,
            'Factor in delivery lead time, a realistic 5-8 day safety buffer, seasonal rush if mentioned, and supplier available stock.',
            'If the shopkeeper already has plenty of stock (for example > leadDays + 10 days remaining and no holiday surge), recommend 0 units and tell them when to check back.',
          ].join('\n'),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              daysRemaining: { type: Type.NUMBER },
              recommendedOrderQty: { type: Type.INTEGER },
              riskLevel: { type: Type.STRING, description: 'low, medium, or urgent' },
              reasoning: { type: Type.STRING },
              tip: { type: Type.STRING },
            },
          },
        },
      });

      const parsed = safeJsonParse<{
        daysRemaining?: number;
        recommendedOrderQty?: number;
        riskLevel?: string;
        reasoning?: string;
        tip?: string;
      }>(response.text, {});

      const supplierStock = Math.max(0, Number(product.stock ?? 0));
      const rawQty = Number.isFinite(parsed.recommendedOrderQty)
        ? Math.round(Number(parsed.recommendedOrderQty))
        : neededBaseline;
      const safeQty =
        supplierStock === 0
          ? 0
          : Math.min(supplierStock, Math.max(0, rawQty));

      const daysRemaining =
        Number.isFinite(parsed.daysRemaining) && Number(parsed.daysRemaining) >= 0
          ? Number(Number(parsed.daysRemaining).toFixed(1))
          : exactDaysRemaining;

      const computedRisk: 'low' | 'medium' | 'urgent' =
        exactDaysRemaining <= lead + 1
          ? 'urgent'
          : exactDaysRemaining <= lead + 5
            ? 'medium'
            : 'low';
      const riskRaw = String(parsed.riskLevel || '').toLowerCase();
      const riskLevel: 'low' | 'medium' | 'urgent' =
        riskRaw === 'urgent' || riskRaw === 'medium' || riskRaw === 'low'
          ? riskRaw
          : computedRisk;

      res.json({
        daysRemaining,
        recommendedOrderQty: safeQty,
        estimatedCostEtb: safeQty * Number(product.price || 0),
        riskLevel,
        reasoning:
          parsed.reasoning?.trim() ||
          (safeQty === 0
            ? `Your current stock covers about ${daysRemaining} days, so no immediate reorder is needed.`
            : `Ordering ${safeQty} units covers the ${lead}-day delivery window plus a practical safety buffer.`),
        tip:
          parsed.tip?.trim() ||
          'Confirm delivery timing with the supplier and pay via Telebirr, CBE Birr, Direct Pay, or Cash on Delivery.',
      });
    } catch (error) {
      const formatted = formatAiError(error, 'Unable to forecast your restock plan.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/ai/scan-list', async (req, res) => {
    try {
      const { imageBase64, mimeType, listText, language = 'en', products = [] } = req.body as {
        imageBase64?: unknown;
        mimeType?: unknown;
        listText?: unknown;
        language?: unknown;
        products?: unknown;
      };

      const hasImage = typeof imageBase64 === 'string' && imageBase64.length > 20;
      const cleanText = typeof listText === 'string' ? listText.trim().slice(0, 1200) : '';
      if (!hasImage && !cleanText) {
        res.status(400).json({ error: 'Upload a photo of your order list or type/paste your items.' });
        return;
      }

      const langKey = typeof language === 'string' && LANGUAGE_NAMES[language] ? language : 'en';
      const targetLang = LANGUAGE_NAMES[langKey];
      const { text: safeCatalog, byId } = formatCatalogSummary(products);

      if (byId.size === 0) {
        res.status(400).json({ error: 'No catalog products available right now.' });
        return;
      }

      const parts: Array<
        | { inlineData: { mimeType: string; data: string } }
        | { text: string }
      > = [];

      if (hasImage) {
        const cleanMime =
          typeof mimeType === 'string' &&
          /^image\/(jpeg|jpg|png|webp|gif)$/i.test(mimeType)
            ? mimeType.replace('image/jpg', 'image/jpeg')
            : 'image/jpeg';
        const base64Data = (imageBase64 as string).replace(/^data:[^;]+;base64,/, '');
        if (base64Data.length > 5_500_000) {
          res.status(413).json({
            error: 'That image is too large. Please upload a smaller photo under 4MB.',
          });
          return;
        }
        parts.push({
          inlineData: {
            mimeType: cleanMime,
            data: base64Data,
          },
        });
      }

      parts.push({
        text: [
          cleanText
            ? `Retailer note / order text:\n${cleanText}`
            : 'Read the attached photo (handwritten order list, shop shelf, or invoice) and match items to our catalog.',
          `\nLive Marketplace Catalog:\n${safeCatalog}`,
        ].join('\n'),
      });

      const ai = createGeminiClient();
      const response = await generateWithRetry(ai, {
        model: 'gemini-4-hydrogen',
        contents: { parts },
        config: {
          systemInstruction: [
            'You read shop restock lists, handwritten Ethiopian retail notes, invoices, or shelf photos in Amharic, English, Afaan Oromoo, Arabic, or Tigrinya and match each item to the live catalog.',
            'Common local terms to translate accurately: ጤፍ / ዳኩኡ ጻፊ -> Teff Flour, ዘይት / Zayita -> Cooking Oil, ስኳር / Sukkaara / ሽኮር -> Sugar, ውሃ / Bishaan / ማይ -> Bottled Water, ሲሚንቶ / Simeentii -> Cement, ብረት / Sibiila -> Steel Bar / Rebar, ቀለም / Halluu -> Paint, ስልክ / Bilbila -> Smartphone, ቴሌቪዥን -> LED Television, ሶላር -> Solar Panel.',
            `Write detectedNotes and item notes in the language of the retailer's note or photo if clear, otherwise use ${targetLang}.`,
            'Only return productId values present in the catalog with Stock > 0. Merge duplicates if the same item appears twice.',
          ].join('\n'),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              detectedNotes: { type: Type.STRING },
              matchedItems: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    productId: { type: Type.STRING },
                    quantity: { type: Type.INTEGER },
                    note: { type: Type.STRING },
                  },
                },
              },
            },
          },
        },
      });

      const parsed = safeJsonParse<{
        detectedNotes?: string;
        matchedItems?: Array<{ productId?: string; quantity?: number; note?: string }>;
      }>(response.text, {});

      const mergedById = new Map<
        string,
        {
          productId: string;
          productName: string;
          price: number;
          unit: string;
          quantity: number;
          lineTotal: number;
          note: string;
        }
      >();

      for (const raw of parsed.matchedItems || []) {
        const match = raw.productId ? byId.get(raw.productId) : undefined;
        if (!match || !match.stock || match.stock <= 0 || !match.price) continue;
        const addQty = Math.max(1, Math.floor(Number(raw.quantity) || 1));
        const existing = mergedById.get(match.id!);
        if (existing) {
          const nextQty = Math.min(match.stock, existing.quantity + addQty);
          existing.quantity = nextQty;
          existing.lineTotal = match.price * nextQty;
        } else {
          const clampedQty = Math.min(match.stock, addQty);
          mergedById.set(match.id!, {
            productId: match.id!,
            productName: match.name || 'Product',
            price: match.price,
            unit: match.unit || 'unit',
            quantity: clampedQty,
            lineTotal: match.price * clampedQty,
            note: String(raw.note || '').slice(0, 160),
          });
        }
      }

      res.json({
        detectedNotes:
          parsed.detectedNotes?.trim() ||
          'Checked your order list and matched available catalog items.',
        matchedItems: Array.from(mergedById.values()),
      });
    } catch (error) {
      const formatted = formatAiError(error, 'Unable to read that order list right now.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distPath, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Production build not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Ethio Connect server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
