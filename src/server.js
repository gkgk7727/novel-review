// 소설 검수실 - Cloudflare Worker (실시간 동기화 서버)
import { routePartykitRequest } from "partyserver";
import { YServer } from "y-partyserver";
import * as Y from "yjs";

const CHUNK = 100 * 1024; // 저장 조각 크기(100KB)

// 문서 하나(또는 문서 목록) = Durable Object 하나
export class NovelDoc extends YServer {
  static callbackOptions = { debounceWait: 1500, debounceMaxWait: 8000, timeout: 5000 };

  async onLoad() {
    const n = (await this.ctx.storage.get("n")) || 0;
    if (!n) return;
    const keys = Array.from({ length: n }, (_, i) => "c" + i);
    const parts = [];
    for (let i = 0; i < keys.length; i += 100) {
      const got = await this.ctx.storage.get(keys.slice(i, i + 100));
      for (const k of keys.slice(i, i + 100)) parts.push(got.get(k));
    }
    const total = parts.reduce((s, p) => s + p.byteLength, 0);
    const buf = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { buf.set(new Uint8Array(p), off); off += p.byteLength; }
    Y.applyUpdate(this.document, buf);
  }

  async onSave() {
    const update = Y.encodeStateAsUpdate(this.document);
    const oldN = (await this.ctx.storage.get("n")) || 0;
    const n = Math.max(1, Math.ceil(update.byteLength / CHUNK));
    const entries = {};
    for (let i = 0; i < n; i++) entries["c" + i] = update.slice(i * CHUNK, (i + 1) * CHUNK);
    const keys = Object.keys(entries);
    for (let i = 0; i < keys.length; i += 100) {
      const batch = {};
      for (const k of keys.slice(i, i + 100)) batch[k] = entries[k];
      await this.ctx.storage.put(batch);
    }
    await this.ctx.storage.put("n", n);
    const stale = [];
    for (let i = n; i < oldN; i++) stale.push("c" + i);
    for (let i = 0; i < stale.length; i += 100) await this.ctx.storage.delete(stale.slice(i, i + 100));
  }
}

function codeOk(url, env) {
  const want = String(env.ACCESS_CODE || "").trim();
  if (!want) return true; // 입장 코드를 비워 두면 누구나 입장
  return url.searchParams.get("code") === want;
}

// ── AI 추천 문구 (Cloudflare Workers AI 무료 한도) ──
const AI_MODELS = ["@cf/openai/gpt-oss-120b", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"];
const TONES = {
  natural: "의미는 그대로 두고 더 자연스럽고 매끄럽게",
  concise: "의미는 그대로 두고 군더더기를 덜어 더 간결하게",
  emotive: "의미는 그대로 두고 감정과 묘사를 살려 더 감성적으로",
  spell: "표현은 최대한 그대로 두고 맞춤법·띄어쓰기·문법만 바로잡아",
};
function aiText(r) {
  if (!r) return "";
  if (typeof r === "string") return r;
  if (typeof r.response === "string") return r.response;
  if (r.choices?.[0]?.message?.content) return r.choices[0].message.content;
  if (typeof r.output_text === "string") return r.output_text;
  if (Array.isArray(r.output)) {
    return r.output.filter((o) => o.type === "message").flatMap((o) => o.content || []).map((c) => c.text || "").join("");
  }
  return "";
}
function parseSuggestions(text, original) {
  let list = [];
  const m = text.match(/\[[\s\S]*\]/);
  if (m) { try { list = JSON.parse(m[0]); } catch {} }
  if (!Array.isArray(list) || !list.length) {
    let lines = text.split(/\n+/).filter((l) => l.trim());
    const numbered = lines.filter((l) => /^\s*(\d+[.)]|[-*•])\s*/.test(l));
    if (numbered.length) lines = numbered;
    list = lines.filter((l) => !/[:：]\s*$/.test(l)).map((l) => l.replace(/^\s*(\d+[.)]|[-*•])\s*/, "").replace(/^["“'«]|["”'»]$/g, "").trim());
  }
  const seen = new Set();
  return list
    .map((x) => String(x || "").replace(/\s+/g, " ").trim())
    .filter((x) => x && x !== original && x.length <= 1000 && !seen.has(x) && seen.add(x))
    .slice(0, 3);
}
async function suggest(request, env) {
  if (request.method !== "POST") return new Response("POST only", { status: 405 });
  const body = await request.json().catch(() => ({}));
  const want = String(env.ACCESS_CODE || "").trim();
  if (want && body.code !== want) return Response.json({ error: "입장 코드가 맞지 않아요." }, { status: 403 });
  if (!env.AI) return Response.json({ error: "AI 연결 설정이 없어요." }, { status: 500 });
  const text = String(body.text || "").slice(0, 600);
  if (!text.trim()) return Response.json({ error: "고칠 문장이 비어 있어요." }, { status: 400 });
  const tone = TONES[body.tone] || TONES.natural;
  const before = String(body.before || "").slice(-200);
  const after = String(body.after || "").slice(0, 200);
  const messages = [
    { role: "system", content: `당신은 한국어 소설 전문 교정·윤문 편집자입니다. 사용자가 준 '고칠 구간'을 ${tone} 고친 대안을 정확히 3개 만드세요. 인물의 말투, 시점, 시제, 문체를 유지하고 앞뒤 문맥과 자연스럽게 이어지게 하세요. 고칠 구간만 바꿔 쓰고 앞뒤 문맥은 출력하지 마세요. 설명 없이 JSON 문자열 배열 하나만 출력하세요. 예: ["대안1","대안2","대안3"]` },
    { role: "user", content: `앞 문맥: ${before || "(없음)"}\n고칠 구간: ${text}\n뒤 문맥: ${after || "(없음)"}` },
  ];
  let lastErr = "";
  for (const model of AI_MODELS) {
    try {
      const r = await env.AI.run(model, { messages, max_tokens: 1500, temperature: 0.7 });
      const list = parseSuggestions(aiText(r), text);
      if (list.length) return Response.json({ suggestions: list, model });
      lastErr = "추천을 만들지 못했어요.";
    } catch (e) {
      lastErr = String(e?.message || e);
    }
  }
  const limit = /limit|quota|neuron|429|exceed/i.test(lastErr);
  return Response.json({ error: limit ? "오늘 무료 AI 사용량을 다 썼어요. 내일 다시 써 주세요." : "AI 추천을 받지 못했어요. 잠시 뒤 다시 눌러 주세요.", detail: lastErr.slice(0, 200) }, { status: limit ? 429 : 502 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/suggest") return suggest(request, env);
    if (url.pathname === "/api/check") {
      return Response.json({ ok: codeOk(url, env) });
    }
    const res = await routePartykitRequest(request, env, {
      onBeforeConnect: (req) => {
        if (!codeOk(new URL(req.url), env)) return new Response("입장 코드가 틀렸습니다", { status: 403 });
      },
      onBeforeRequest: () => new Response("Forbidden", { status: 403 }),
    });
    return res || env.ASSETS.fetch(request);
  },
};
