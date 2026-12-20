const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
// Alice drops the webhook after 4.5 s; keep ~300 ms for network and serialization.
const TOTAL_RESPONSE_BUDGET_MS = 4200;
const SERPER_TIMEOUT_MS = 1300;
// Gemini always keeps at least this much of the budget, so search never starves it.
const GEMINI_MIN_BUDGET_MS = 2700;
const GEMINI_TIMEOUT_MS = 3900;
const RESPONSE_SAFETY_MS = 100;

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами или длинные вступления.",
  "Если вопрос требует актуальных данных и переданы результаты поиска, опирайся на них; не выдумывай отсутствующие факты.",
  "Результаты поиска получены только что: когда они есть, не говори, что у тебя нет доступа к актуальной информации, а отвечай по ним.",
  "Если не знаешь ответа, честно скажи об этом."
].join(" ");

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: { history }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();

  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные/i.test(text);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

function isTimeoutError(error) {
  return error?.message === "REQUEST_TIMEOUT"
    || error?.message === "TIME_BUDGET_EXHAUSTED"
    || error?.name === "AbortError"
    || error?.name === "TimeoutError";
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    // Only a malformed body falls back to {}; an abort while reading the body is still a timeout.
    const data = await response.json().catch(error => {
      if (isTimeoutError(error)) throw error;
      return {};
    });
    return { response, data };
  } catch (error) {
    if (isTimeoutError(error)) throw new Error("REQUEST_TIMEOUT", { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function describeAnswerBox(box) {
  if (!box || typeof box !== "object") return "";
  const parts = [box.title, box.answer, box.snippet, box.temperature && `${box.temperature}°`, box.weather, box.precipitation, box.humidity, box.wind]
    .filter(value => typeof value === "string" || typeof value === "number")
    .map(String);
  return [...new Set(parts)].join(", ").slice(0, 400);
}

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key) return "";
  if (timeoutMs < 300) {
    console.warn(`[serper] skipped: only ${timeoutMs} ms left in the budget`);
    return "";
  }

  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const effectiveTimeout = Math.min(SERPER_TIMEOUT_MS, timeoutMs);

  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ q: query, gl: "ru", hl: "ru", num: 5 })
      },
      effectiveTimeout
    );

    if (!response.ok) {
      const status = Number(response.status);
      const reason = String(data?.message || "").slice(0, 120);
      if (status === 401 || status === 403) {
        console.error(`[serper] key rejected: HTTP ${status} after ${elapsed()} ms ${reason} — check SERPER_API_KEY in Vercel`);
      } else if (status === 429 || /credit|quota|limit/i.test(reason)) {
        console.error(`[serper] quota/credits exhausted: HTTP ${status} after ${elapsed()} ms ${reason}`);
      } else {
        console.error(`[serper] HTTP error ${status} after ${elapsed()} ms ${reason}`);
      }
      return "";
    }

    const items = [];
    const answerBox = describeAnswerBox(data.answerBox);
    if (answerBox) items.push(`Краткий ответ поисковика: ${answerBox}`);

    const kg = data.knowledgeGraph;
    if (kg?.description) items.push(`Справка: ${String(kg.title || "")} — ${String(kg.description).slice(0, 300)}`);

    const stories = (Array.isArray(data.topStories) ? data.topStories : [])
      .slice(0, 3)
      .map(story => [story.title, story.source, story.date].filter(Boolean).join(" — ").slice(0, 220));
    if (stories.length) items.push(`Главные новости: ${stories.join("; ")}`);

    (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 4)
      .forEach((item, i) => {
        const title = String(item.title || "").slice(0, 180);
        const snippet = String(item.snippet || "").slice(0, 350);
        const date = item.date ? ` (${String(item.date).slice(0, 40)})` : "";
        items.push(`${i + 1}. ${title}${date}: ${snippet}`.trim());
      });

    console.log(`[serper] ok in ${elapsed()} ms: answerBox=${Boolean(answerBox)} topStories=${stories.length} organic=${data.organic?.length ?? 0}`);
    if (!items.length) console.warn("[serper] response had no usable results");
    return items.join("\n");
  } catch (error) {
    if (isTimeoutError(error)) {
      console.warn(`[serper] timeout: no response within ${effectiveTimeout} ms; continuing without search`);
    } else {
      console.error(`[serper] network error after ${elapsed()} ms: ${error?.cause?.code || error?.name || "Error"} ${error?.message || ""}`);
    }
    return "";
  }
}

async function askGemini(text, history, searchContext, timeoutMs) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("MISSING_GEMINI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");

  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));

  const today = new Date().toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long", year: "numeric" });
  const prompt = searchContext
    ? `${text}\n\nСегодня ${today}. Результаты поиска в интернете, полученные только что:\n${searchContext}\nОтветь по этим результатам, если они относятся к вопросу.`
    : text;
  contents.push({ role: "user", parts: [{ text: prompt }] });

  const { response, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: {
          temperature: 0.5,
          maxOutputTokens: 240
        }
      })
    },
    Math.min(GEMINI_TIMEOUT_MS, timeoutMs)
  );

  if (!response.ok) {
    const status = Number(response.status);
    console.error("Gemini request failed with HTTP", status);
    if (status === 401 || status === 403) throw new Error("GEMINI_KEY_REJECTED");
    if (status === 429) throw new Error("GEMINI_QUOTA");
    throw new Error("GEMINI_REQUEST_FAILED");
  }

  const candidate = data?.candidates?.[0];
  const answer = (candidate?.content?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();

  if (!answer) {
    if (data?.promptFeedback?.blockReason) throw new Error("GEMINI_BLOCKED");
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }
  if (candidate?.finishReason === "MAX_TOKENS") {
    console.warn("Gemini reached the output token limit.");
  }
  return answer;
}

function errorForUser(error) {
  if (isTimeoutError(error)) {
    return "Не успела подготовить ответ. Попробуйте задать вопрос ещё раз, чуть короче.";
  }
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Сервер пока не настроен. Проверьте переменную GEMINI_API_KEY в настройках Vercel.";
    case "GEMINI_KEY_REJECTED":
      return "Не удалось подключиться к Gemini. Проверьте API-ключ в настройках Vercel.";
    case "GEMINI_QUOTA":
      return "Сейчас превышен лимит запросов к Gemini. Попробуйте немного позже.";
    case "GEMINI_BLOCKED":
      return "Я не смогла обработать этот запрос. Попробуйте спросить иначе.";
    default:
      return "Не получилось получить ответ от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);

  if (!text) {
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ответить на вопрос или найти актуальную информацию. Что хочешь узнать?",
      false,
      oldHistory
    ));
  }

  try {
    let searchContext = "";
    if (isSearchIntent(text)) {
      if (process.env.SERPER_API_KEY) {
        searchContext = await searchWeb(text, Math.min(SERPER_TIMEOUT_MS, Math.max(0, remainingMs() - GEMINI_MIN_BUDGET_MS)));
      } else {
        console.warn("[serper] search intent detected but SERPER_API_KEY is not set");
      }
    }

    const geminiStartedAt = Date.now();
    const answer = await askGemini(
      text,
      oldHistory,
      searchContext,
      Math.max(0, Math.min(GEMINI_TIMEOUT_MS, remainingMs() - RESPONSE_SAFETY_MS))
    );
    console.log(`[gemini] ok in ${Date.now() - geminiStartedAt} ms (search=${Boolean(searchContext)}, total=${Date.now() - startedAt} ms)`);

    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(aliceResponse(answer, false, history));
  } catch (error) {
    const reason = isTimeoutError(error) ? "TIMEOUT" : error?.message || "unknown error";
    console.warn(`Alice webhook returned a fallback response after ${Date.now() - startedAt} ms:`, reason);
    return res.status(200).json(aliceResponse(errorForUser(error), false, oldHistory));
  }
}

export { aliceResponse, errorForUser, fitAliceText, isSearchIntent, safeHistory };
