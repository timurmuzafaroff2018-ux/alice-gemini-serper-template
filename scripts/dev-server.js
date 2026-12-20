import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

for (const file of [".env.development.local", ".env.local", ".env"]) {
  const path = `${root}${file}`;
  if (existsSync(path)) process.loadEnvFile(path);
}

const { default: handler } = await import("../api/index.js");
const testPage = readFileSync(new URL("./dev-page.html", import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY_BYTES = 64 * 1024;

function vercelResponse(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(payload));
    return res;
  };
  return res;
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("Body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");

  if (pathname === "/" && req.method === "GET") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(testPage);
  }

  if (pathname !== "/api" && pathname !== "/api/") {
    res.statusCode = 404;
    return res.end("Not found");
  }

  try {
    req.body = req.method === "POST" ? await readJsonBody(req) : undefined;
  } catch {
    res.statusCode = 400;
    return res.end("Invalid JSON body");
  }

  try {
    await handler(req, vercelResponse(res));
  } catch (error) {
    console.error("[dev] handler crashed:", error);
    if (!res.headersSent) vercelResponse(res).status(500).json({ error: "Internal error" });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[dev] Alice webhook on http://localhost:${PORT}/api (test page at /)`);
  console.log(`[dev] GEMINI_API_KEY=${process.env.GEMINI_API_KEY ? "set" : "missing"}, SERPER_API_KEY=${process.env.SERPER_API_KEY ? "set" : "missing"}`);
});
