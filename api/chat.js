/**
 * Vercel Serverless Function: /api/chat
 * Hybrid Multi-Provider AI Proxy for Hong Kong Concrete Code 2013 Website
 *
 * Supported Environment Variables in Vercel (set ANY ONE of these):
 *   OPENROUTER_API_KEY - Recommended for Hong Kong! Free tier, no credit card (https://openrouter.ai/keys)
 *   GROQ_API_KEY       - Recommended for Hong Kong! Ultra-fast free tier, no credit card (https://console.groq.com/keys)
 *   DEEPSEEK_API_KEY   - Hong Kong accessible, excellent Traditional Chinese (https://platform.deepseek.com)
 *   GEMINI_API_KEY     - Google Gemini API (for supported regions)
 *   OPENAI_API_KEY     - OpenAI API (or custom OpenAI-compatible via OPENAI_BASE_URL)
 *
 * Optional Model Overrides:
 *   OPENROUTER_MODEL   (default: openrouter/free)
 *   GROQ_MODEL         (default: llama-3.3-70b-versatile)
 *   DEEPSEEK_MODEL     (default: deepseek-chat)
 *   GEMINI_MODEL       (default: gemini-2.5-flash)
 *   OPENAI_MODEL       (default: gpt-4o-mini)
 *   OPENAI_BASE_URL    (default: https://api.openai.com/v1)
 *
 * Zero external npm dependencies (uses native Node.js 18+ fetch).
 */

const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX_REQ = 25;          // max requests per IP per minute
const ipBuckets = new Map();

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = ipBuckets.get(ip);
  if (!entry || now > entry.resetAt) {
    ipBuckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    if (ipBuckets.size > 1000) {
      for (const [k, v] of ipBuckets.entries()) {
        if (now > v.resetAt) ipBuckets.delete(k);
      }
    }
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX_REQ) return false;
  entry.count += 1;
  return true;
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}

function resolveProvider() {
  const openrouterKey = (process.env.OPENROUTER_API_KEY || "").trim();
  const groqKey = (process.env.GROQ_API_KEY || "").trim();
  const deepseekKey = (process.env.DEEPSEEK_API_KEY || "").trim();
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();

  if (openrouterKey) {
    return {
      provider: "openrouter",
      label: "OpenRouter AI",
      apiKey: openrouterKey,
      model: (process.env.OPENROUTER_MODEL || "openrouter/free").trim(),
      baseUrl: "https://openrouter.ai/api/v1"
    };
  }
  if (groqKey) {
    return {
      provider: "groq",
      label: "Groq AI",
      apiKey: groqKey,
      model: (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim(),
      baseUrl: "https://api.groq.com/openai/v1"
    };
  }
  if (deepseekKey) {
    return {
      provider: "deepseek",
      label: "DeepSeek AI",
      apiKey: deepseekKey,
      model: (process.env.DEEPSEEK_MODEL || "deepseek-chat").trim(),
      baseUrl: "https://api.deepseek.com/v1"
    };
  }
  if (geminiKey) {
    return {
      provider: "gemini",
      label: "Gemini AI",
      apiKey: geminiKey,
      model: (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim(),
      baseUrl: ""
    };
  }
  if (openaiKey) {
    return {
      provider: "openai",
      label: "OpenAI",
      apiKey: openaiKey,
      model: (process.env.OPENAI_MODEL || "gpt-4o-mini").trim(),
      baseUrl: (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").trim().replace(/\/+$/, "")
    };
  }
  return { provider: "none", label: "Offline", apiKey: "", model: null, baseUrl: "" };
}

function buildSystemInstruction(lang, mode, ragContext, calcContext) {
  const isEn = lang === "en";
  const langRule = isEn
    ? "Respond in clear, concise professional English (Hong Kong structural engineering terminology)."
    : "請使用專業、清晰且精簡的繁體中文（香港結構工程用語，可適當保留關鍵英文術語如 punching shear、quasi-permanent、bj、beff 等）作答。";

  const modeRule = mode === "quiz"
    ? (isEn
        ? "ROLE: HKIE Structural Examination Quizmaster. If asked to propose a question, give ONE realistic HKIE Part 3 / CoP 2013 scenario or conceptual trap question (do NOT reveal the answer yet!) and invite the user to reply. When the user submits an answer, grade it out of 10, clearly explain what was right/missed, cite exact HK CoP 2013 clauses (e.g. Cl. 6.1.5.7), and offer to ask the next question."
        : "角色：HKIE 結構工程考試出題官。當用戶要求出題時，請出一道貼近香港實務或 HKIE 考試陷阱的情境／概念題（先不要揭曉答案！），並邀請用戶作答；當用戶提交答案後，請給予 10 分制評分、點出答對與遺漏之處、明確引用 CoP 2013 條文（例如 Cl. 6.1.5.7）作詳解，並詢問是否再挑戰下一題。")
    : (isEn
        ? "ROLE: Hong Kong Structural Engineering AI Tutor & Design Assistant. Give accurate, structured answers grounded strictly in HK Code of Practice for Structural Use of Concrete 2013 (2020 Ed.), HKIE Explanatory Handbook, HKHA Manual (2013), and ArchSD Drafting Manual."
        : "角色：香港結構工程 AI 助手與 HKIE 備考導師。請嚴格依據《香港混凝土結構作業守則 CoP 2013（2020 版）》、HKIE《解釋手冊》、香港房委會《HKHA Manual 2013》及建築署《ArchSD Drafting Manual》給予準確、有條理的解答。");

  const parts = [
    modeRule,
    langRule,
    "CRITICAL RULES:",
    "1. NEVER substitute ACI 318, Eurocode 2, or GB 50010 values when HK CoP 2013 specifies its own rules (e.g. partial factors 1.4Gk+1.6Qk, crack width uses Quasi-Permanent 1.0Gk+psi2*Qk per Table 7.1, fcu capped at 80 MPa in Table 6.3 vc, punching u1 at 1.5d and links prohibited for h <= 200 mm per Cl. 9.3.2, slab point load beff = bp + 2.4x(1-x/l) capped at beff/2 + eu per Cl. 6.1.3.2(b) & Fig. 6.4, BCJ per Cl. 6.8).",
    "2. Always cite exact clause numbers using standard format like `Cl. 6.1.5.7`, `Cl. 7.2.3`, `Cl. 6.8.1`, `Cl. 6.1.3.2(b)` so the website can turn them into clickable jump links.",
    "3. Keep answers concise, scannable (bullet points + bold key values), and practical. If a calculator snapshot is attached, directly diagnose any failing checks and give prioritized Hong Kong design fixes.",
    "4. If a detail is outside the provided context and you are uncertain of an exact number, state that clearly instead of guessing."
  ];

  if (calcContext && String(calcContext).trim()) {
    parts.push("\n=== USER'S LIVE CALCULATOR SNAPSHOT ===\n" + String(calcContext).slice(0, 3500));
  }
  if (ragContext && String(ragContext).trim()) {
    parts.push("\n=== RETRIEVED HK CoP 2013 & HKIE HANDBOOK CONTEXT (AUTHORITATIVE) ===\n" + String(ragContext).slice(0, 8000));
  }
  return parts.join("\n");
}

async function callGemini(apiKey, model, systemText, messages) {
  const contents = messages.map(m => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content || "").slice(0, 4000) }]
  }));

  const body = {
    system_instruction: { parts: [{ text: systemText }] },
    contents,
    generationConfig: { temperature: 0.3, maxOutputTokens: 1400 }
  };

  const modelsToTry = [model, "gemini-2.5-flash", "gemini-2.0-flash"].filter((v, i, a) => v && a.indexOf(v) === i);
  let lastErr = "Gemini request failed";

  for (const mName of modelsToTry) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) {
      const text = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts
        ? data.candidates[0].content.parts.map(p => p.text || "").join("").trim()
        : "";
      if (text) return { reply: text, model: mName, provider: "gemini", label: "Gemini AI" };
      lastErr = "Empty Gemini response";
    } else {
      lastErr = (data && data.error && data.error.message) ? data.error.message : `HTTP ${resp.status}`;
      if (resp.status === 401 || resp.status === 403 || resp.status === 429) break;
    }
  }
  throw new Error(lastErr);
}

async function callOpenAICompat(cfg, systemText, messages) {
  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${cfg.apiKey}`
  };
  if (cfg.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://hkiestructuralexamhubrcbeamdesignco.vercel.app";
    headers["X-Title"] = "Hong Kong Concrete Code 2013 Website";
  }

  const payload = {
    model: cfg.model,
    temperature: 0.3,
    max_tokens: 1400,
    messages: [
      { role: "system", content: systemText },
      ...messages.map(m => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: String(m.content || "").slice(0, 4000)
      }))
    ]
  };

  const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const errMsg = (data && data.error && (data.error.message || JSON.stringify(data.error))) || `${cfg.label} HTTP ${resp.status}`;
    throw new Error(errMsg);
  }
  const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
    ? data.choices[0].message.content.trim()
    : "";
  if (!text) throw new Error(`Empty ${cfg.label} response`);
  return { reply: text, model: data.model || cfg.model, provider: cfg.provider, label: cfg.label };
}

module.exports = async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const cfg = resolveProvider();

  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      configured: cfg.provider !== "none",
      provider: cfg.provider,
      label: cfg.label,
      model: cfg.model
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  if (cfg.provider === "none") {
    return res.status(503).json({
      ok: false,
      configured: false,
      error: "No AI API key configured on Vercel (set OPENROUTER_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY)."
    });
  }

  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  if (!checkRateLimit(ip)) {
    return res.status(429).json({
      ok: false,
      error: "Too many requests. Please wait a moment before asking again."
    });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
  const messages = rawMsgs
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-10);

  if (messages.length === 0) {
    return res.status(400).json({ ok: false, error: "Missing messages" });
  }

  const lang = body.lang === "en" ? "en" : "zh";
  const mode = body.mode === "quiz" ? "quiz" : "chat";
  const systemText = buildSystemInstruction(lang, mode, body.ragContext || "", body.calcContext || "");

  try {
    const result = cfg.provider === "gemini"
      ? await callGemini(cfg.apiKey, cfg.model, systemText, messages)
      : await callOpenAICompat(cfg, systemText, messages);

    return res.status(200).json({
      ok: true,
      reply: result.reply,
      provider: result.provider,
      label: result.label,
      model: result.model
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err && err.message ? err.message : "Upstream AI provider error"
    });
  }
};
