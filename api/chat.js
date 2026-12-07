/**
 * Vercel Serverless Function: /api/chat
 * Hybrid AI Proxy for Hong Kong Concrete Code 2013 Website
 *
 * Environment Variables (set in Vercel Dashboard -> Settings -> Environment Variables):
 *   GEMINI_API_KEY   - Recommended (free tier available at https://aistudio.google.com/apikey)
 *   GEMINI_MODEL     - Optional (default: gemini-2.5-flash)
 *   OPENAI_API_KEY   - Optional alternative if you prefer OpenAI
 *   OPENAI_MODEL     - Optional (default: gpt-4o-mini)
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
    // Prevent unbounded memory growth on warm lambdas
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
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: 1400
    }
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
      if (text) return { reply: text, model: mName, provider: "gemini" };
      lastErr = "Empty Gemini response";
    } else {
      lastErr = (data && data.error && data.error.message) ? data.error.message : `HTTP ${resp.status}`;
      // Stop retrying on auth / quota errors
      if (resp.status === 401 || resp.status === 403 || resp.status === 429) break;
    }
  }
  throw new Error(lastErr);
}

async function callOpenAI(apiKey, model, systemText, messages) {
  const payload = {
    model: model || "gpt-4o-mini",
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
  const resp = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error((data && data.error && data.error.message) || `OpenAI HTTP ${resp.status}`);
  }
  const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
    ? data.choices[0].message.content.trim()
    : "";
  if (!text) throw new Error("Empty OpenAI response");
  return { reply: text, model: payload.model, provider: "openai" };
}

module.exports = async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();
  const provider = geminiKey ? "gemini" : (openaiKey ? "openai" : "none");

  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      configured: provider !== "none",
      provider,
      model: provider === "gemini"
        ? (process.env.GEMINI_MODEL || "gemini-2.5-flash")
        : (provider === "openai" ? (process.env.OPENAI_MODEL || "gpt-4o-mini") : null)
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  if (provider === "none") {
    return res.status(503).json({
      ok: false,
      configured: false,
      error: "No GEMINI_API_KEY or OPENAI_API_KEY configured on Vercel."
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
    const result = provider === "gemini"
      ? await callGemini(geminiKey, process.env.GEMINI_MODEL || "gemini-2.5-flash", systemText, messages)
      : await callOpenAI(openaiKey, process.env.OPENAI_MODEL || "gpt-4o-mini", systemText, messages);

    return res.status(200).json({
      ok: true,
      reply: result.reply,
      provider: result.provider,
      model: result.model
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err && err.message ? err.message : "Upstream AI provider error"
    });
  }
};
