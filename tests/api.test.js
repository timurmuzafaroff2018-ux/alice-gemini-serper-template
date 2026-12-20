import test from "node:test";
import assert from "node:assert/strict";
import { aliceResponse, fitAliceText, isSearchIntent, safeHistory } from "../api/index.js";

test("Alice response uses required response envelope", () => {
  const result = aliceResponse("Привет", false, [{ role: "user", text: "тест" }]);
  assert.equal(result.version, "1.0");
  assert.equal(result.response.text, "Привет");
  assert.equal(result.response.end_session, false);
  assert.deepEqual(result.session_state.history, [{ role: "user", text: "тест" }]);
});

test("search intent detects Russian and English freshness requests", () => {
  assert.equal(isSearchIntent("Какая погода сегодня?"), true);
  assert.equal(isSearchIntent("What is the latest news?"), true);
  assert.equal(isSearchIntent("Расскажи сказку"), false);
});

test("long responses are cut at a natural boundary and stay within Alice limit", () => {
  const value = fitAliceText(("Это короткое предложение. ").repeat(100));
  assert.ok(value.length <= 1024);
  assert.ok(value.endsWith("."));
});

test("history filters malformed messages and keeps last 8", () => {
  const input = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "model" : "user", text: String(i) }));
  input.push({ role: "hacker", text: "ignore" }, { role: "user", text: 17 });
  const result = safeHistory(input);
  assert.equal(result.length, 8);
  assert.equal(result[0].text, "4");
  assert.equal(result[7].text, "11");
});

test("GET health check returns an ok response", async () => {
  const handler = (await import("../api/index.js")).default;
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return value; },
    setHeader() {}
  };
  await handler({ method: "GET" }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.service, "alice-gemini-serper");
});

test("launch request returns a valid Alice greeting without external API keys", async () => {
  const handler = (await import("../api/index.js")).default;
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return value; },
    setHeader() {}
  };
  await handler({ method: "POST", body: { request: { command: "" }, state: { session: { history: [] } } } }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.version, "1.0");
  assert.match(payload.response.text, /Привет/);
  assert.equal(payload.response.end_session, false);
});

function mockRes() {
  const res = {
    statusCode: 200,
    payload: undefined,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.payload = value; return value; },
    setHeader() {}
  };
  return res;
}

async function withEnv(env, fn) {
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  const originalFetch = globalThis.fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function geminiAnswer(text) {
  return jsonResponse({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
}

test("fetch AbortError maps to the timeout message, not the generic one", async () => {
  const { errorForUser } = await import("../api/index.js");
  const abort = new DOMException("This operation was aborted", "AbortError");
  assert.match(errorForUser(abort), /Не успела подготовить ответ/);
  assert.match(errorForUser(new Error("REQUEST_TIMEOUT")), /Не успела подготовить ответ/);
  assert.match(errorForUser(new Error("TIME_BUDGET_EXHAUSTED")), /Не успела подготовить ответ/);
  assert.match(errorForUser(new Error("SOMETHING_ELSE")), /Не получилось получить ответ/);
});

test("Gemini timeout through the handler returns the timeout message", async () => {
  await withEnv({ GEMINI_API_KEY: "test", SERPER_API_KEY: undefined }, async () => {
    globalThis.fetch = async () => { throw new DOMException("This operation was aborted", "AbortError"); };
    const handler = (await import("../api/index.js")).default;
    const res = mockRes();
    await handler({ method: "POST", body: { request: { command: "расскажи сказку" } } }, res);
    assert.match(res.payload.response.text, /Не успела подготовить ответ/);
  });
});

test("Serper results are passed to Gemini for search intents", async () => {
  await withEnv({ GEMINI_API_KEY: "test", SERPER_API_KEY: "serper-test" }, async () => {
    let geminiBody;
    globalThis.fetch = async (url, options) => {
      if (String(url).includes("serper.dev")) {
        assert.equal(options.headers["X-API-KEY"], "serper-test");
        return jsonResponse({
          answerBox: { title: "Москва", temperature: "-5", weather: "Снег" },
          organic: [{ title: "Погода в Москве", snippet: "Сегодня -5, снег" }]
        });
      }
      geminiBody = JSON.parse(options.body);
      return geminiAnswer("В Москве сейчас минус пять и снег.");
    };
    const handler = (await import("../api/index.js")).default;
    const res = mockRes();
    await handler({ method: "POST", body: { request: { command: "какая сегодня погода в москве" } } }, res);
    const prompt = geminiBody.contents.at(-1).parts[0].text;
    assert.match(prompt, /Результаты поиска/);
    assert.match(prompt, /Снег/);
    assert.match(res.payload.response.text, /минус пять/);
  });
});

test("rejected Serper key is logged and the answer still comes from Gemini", async () => {
  await withEnv({ GEMINI_API_KEY: "test", SERPER_API_KEY: "bad" }, async () => {
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    try {
      let geminiPrompt;
      globalThis.fetch = async (url, options) => {
        if (String(url).includes("serper.dev")) return jsonResponse({ message: "Unauthorized." }, 403);
        geminiPrompt = JSON.parse(options.body).contents.at(-1).parts[0].text;
        return geminiAnswer("Не знаю точно.");
      };
      const handler = (await import("../api/index.js")).default;
      const res = mockRes();
      await handler({ method: "POST", body: { request: { command: "какие последние новости сегодня" } } }, res);
      assert.ok(errors.some(line => /\[serper\] key rejected: HTTP 403/.test(line)));
      assert.doesNotMatch(geminiPrompt, /Результаты поиска/);
      assert.equal(res.payload.response.text, "Не знаю точно.");
    } finally {
      console.error = originalError;
    }
  });
});
