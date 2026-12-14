#!/usr/bin/env node
/**
 * Telegram ⇄ Agent CLI 中继器
 * 后端: claude (Claude Code) 或 codex，模型走 DeepSeek 兼容端点
 * 特性: 流式增量渲染 / 中文命令 / MCP / skills / 会话续接
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { esc, splitChunks, splitPairs } from "./lib/text.mjs";
import {
  buildClaudeArgs as libClaudeArgs,
  buildCodexArgs as libCodexArgs,
  buildAgentEnv,
  portfolioHint,
  selectModel,
  initAcc,
  applyEvent,
  parseLine,
} from "./lib/agent.mjs";

const DIR = process.env.TG_AGENT_DIR || "/data/home/tg-agent";
const CONFIG_PATH = join(DIR, "config.json");
const STATE_PATH = join(DIR, "state.json");
const CFG = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));

const TOKEN = CFG.token;
const ALLOWED = new Set((CFG.allowed_chat_ids || []).map(String));
const API = `https://api.telegram.org/bot${TOKEN}`;

const DEFAULT_BACKEND = CFG.backend || "claude";
const DEFAULT_MODEL = CFG.model || "deepseek-flash";
const MODELS = CFG.models ?? ["deepseek-flash", "deepseek-v4-pro"];
if (!Array.isArray(MODELS) || MODELS.some(m => typeof m !== "string" || !m.trim())) {
  throw new Error("config.models 必须是由非空模型 ID 组成的数组");
}
const HOME = process.env.HOME || "/data/home";
const WORKDIR = CFG.workdir || HOME;
const EDIT_MS = CFG.edit_interval_ms || 1200;
const MAX_TG = 3900;

// 组合 UUID 从共享配置读（仓库是公开的，不能把真实 UUID 写进源码）
function readPortfolioId() {
  try {
    const p = process.env.CB_CONFIG
      || join(HOME, ".config/coinbase-agent/config.json");
    return JSON.parse(readFileSync(p, "utf8")).portfolio_id || "";
  } catch {
    return "";
  }
}

const SYSTEM_PROMPT = [
  "你是一个通过 Telegram 与用户对话的智能助手，运行在这台 Linux 服务器上。",
  "始终使用简体中文回答。代码、命令、文件路径、专有名词保持原文。",
  "回答要简洁、适合手机屏幕阅读：多用短段落，避免大表格和超长行。",
  "你可以使用已配置的 MCP 工具和 skills 完成任务；需要时直接调用，不要问用户要不要调。",
  "如果任务需要较多步骤，先说一句你要做什么，然后直接做。",
  portfolioHint(readPortfolioId()),
  "本机有 IPv6 出口，而 Coinbase 门户白名单只放行了 IPv4 203.0.113.10；所有 Node 进程需带 NODE_OPTIONS=--dns-result-order=ipv4first。该变量已写入系统环境，若某处仍报 401，先确认它在生效。",
  "下单只走 cb-trade.sh，不要直接调 coinbase orders create —— 前者会先过风控闸门（限额/白名单/kill switch）并记账，后者绕过了这一层。",
  "想演练或看价格影响时加 --paper（模拟盘，不下单）；真要下单必须显式 --commit。被风控拦下（退出码 4）时不要换参数重试，先把原因回报给用户。",
].join("\n");

// ---------- 状态 ----------
mkdirSync(DIR, { recursive: true });
let state = { sessions: {}, chats: {} };
if (existsSync(STATE_PATH)) {
  try { state = JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch { /* 忽略损坏状态 */ }
}
let saveTimer = null;
function saveState() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); } catch (e) { log(`状态写入失败: ${e.message}`); }
  }, 400);
}

function chatState(chatId) {
  const id = String(chatId);
  if (!state.chats[id]) state.chats[id] = { backend: DEFAULT_BACKEND, model: DEFAULT_MODEL };
  const c = state.chats[id];
  if (!c.backend) c.backend = DEFAULT_BACKEND;
  if (!c.model) c.model = DEFAULT_MODEL;
  return c;
}
// Freeze the route at enqueue time, but read its latest completed session at launch.
const generations = new Map();
function routeFor(chatId) {
  const { backend, model } = chatState(chatId);
  const key = `${chatId}:${backend}:${model}`;
  return { backend, model, key, generation: generations.get(key) ?? 0 };
}
function current(route) {
  return (generations.get(route.key) ?? 0) === route.generation;
}
function resetSession(chatId) {
  const route = routeFor(chatId);
  generations.set(route.key, route.generation + 1);
  delete state.sessions[route.key];
  saveState();
}

// ---------- 工具 ----------
function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

async function tg(method, payload, { silent = false } = {}) {
  const r = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({ ok: false, description: "响应不是 JSON" }));
  if (!j.ok) {
    const d = String(j.description || "");
    if (d.includes("message is not modified")) return null;
    if (!silent) throw new Error(`${method} 失败: ${j.error_code} ${d}`);
    return null;
  }
  return j.result;
}

// 切块与转义已抽到 lib/text.mjs（可按转义后长度切，且不切断实体/emoji）

// ---------- 命令定义（中文） ----------
const COMMANDS = [
  { command: "start", description: "开始使用 / 查看介绍" },
  { command: "help", description: "显示全部命令说明" },
  { command: "new", description: "开启新会话（清空上下文）" },
  { command: "status", description: "查看当前后端、模型、会话状态" },
  { command: "stop", description: "停止当前任务，/stop all 同时清空本聊天队列" },
  { command: "model", description: "查看或切换模型（如 /model deepseek-v4-pro）" },
  { command: "backend", description: "切换后端 claude / codex" },
  { command: "skills", description: "列出已安装的 skills" },
  { command: "mcp", description: "查看 MCP 服务器连接状态" },
  { command: "cap", description: "能力面：这把 key 现在能做什么" },
  { command: "risk", description: "风控限额与今日用量" },
  { command: "news", description: "市场事件：官方公告 / 监管 / 主流媒体" },
  { command: "brief", description: "一屏态势：风控 + 余额 + 走势 + 事件" },
  { command: "id", description: "显示当前 chat id" },
];

const HELP_TEXT = () => [
  "<b>🤖 服务器 Agent 中继器</b>",
  "",
  "直接发消息就是跟 agent 对话，回答会流式逐字出现在同一条消息里。",
  "",
  "<b>命令</b>",
  ...COMMANDS.map((c) => `/${c.command} — ${c.description}`),
  "",
  "<b>当前状态</b>",
  `后端 <code>${chatState(currentChatId).backend}</code> · 模型 <code>${esc(chatState(currentChatId).model)}</code>`,
  "",
  "支持 MCP 工具与 skills，可以读写文件、跑命令、查资料。",
].join("\n");

// ---------- Agent 调用 ----------
const running = new Map();
const queue = [];
// One queue worker. A task waiting for Telegram's placeholder has no child yet.
let preparing = null;

function cancelWaiting(chatId, routeKey) {
  let count = 0;
  if (preparing?.chatId === chatId && !preparing.cancelled &&
      (!routeKey || preparing.route.key === routeKey)) {
    preparing.cancelled = true;
    count++;
  }
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].chatId === chatId && (!routeKey || queue[i].route.key === routeKey)) {
      queue.splice(i, 1);
      count++;
    }
  }
  return count;
}

function stopRun(chatId) {
  if (preparing?.chatId === chatId && !preparing.cancelled) {
    preparing.cancelled = true;
    return true;
  }
  const job = running.get(String(chatId));
  if (!job) return false;
  job.stop();
  return true;
}

// 参数拼装与事件折叠在 lib/agent.mjs 里（纯逻辑，可单测）。
// 这里只负责把会话状态喂进去。
function spawnAgent(chatId, prompt, onDelta, onThinking, route = routeFor(chatId)) {
  const spec = route.backend === "codex"
    ? libCodexArgs({ model: route.model, prompt })
    : libClaudeArgs({
        model: route.model, systemPrompt: SYSTEM_PROMPT, prompt,
        sessionId: current(route) ? state.sessions[route.key] : null,
      });

  const env = buildAgentEnv({
    model: route.model,
    deepseekKey: CFG.deepseek_key,
    baseEnv: process.env,
    home: HOME,
  });

  return new Promise((resolve) => {
    const child = spawn(spec.cmd, spec.args, { cwd: WORKDIR, env, stdio: ["pipe", "pipe", "pipe"] });
    let killed = false;
    let timedOut = false;
    let processError = false;
    const maxMs = CFG.max_run_ms || 900000;
    function stop(timeout = false) {
      if (killed || timedOut) return;
      timedOut = timeout;
      killed = !timeout;
      try { child.kill("SIGKILL"); } catch { /* already closed */ }
    }
    running.set(String(chatId), { route, startedAt: Date.now(), stop });
    const hardTimer = setTimeout(() => stop(true), maxMs);
    child.once("close", () => clearTimeout(hardTimer));
    let acc = initAcc();
    let errOut = "";
    let buf = "";
    child.stdin.on("error", () => { processError = true; });
    child.on("error", (e) => {
      processError = true;
      errOut += `spawn 错误: ${e.message}\n`;
    });

    function consume(line) {
      const ev = parseLine(line);
      if (!ev) return;
      const { state, changed } = applyEvent(acc, ev);
      const beforeThink = acc.thinkChars;
      acc = state;
      if (changed) onDelta(acc.text);
      if (acc.thinkChars !== beforeThink && onThinking) onThinking(acc.thinkChars);
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        consume(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
    child.stdout.on("end", () => { if (buf) consume(buf); });

    child.stderr.on("data", (c) => { errOut += c.toString("utf8"); });

    const finish = (code, signal) => {
      running.delete(String(chatId));
      const text = (acc.finalResult || acc.text || "").trim();
      const ok = !processError && !timedOut && !killed && !signal && code === 0 && acc.completed && !acc.resultError && !!text;
      if (ok && chatId !== "selftest" && current(route) && acc.sessionId) {
        state.sessions[route.key] = acc.sessionId;
        saveState();
      }
      resolve({
        ok,
        text: ok ? text : "",
        code,
        signal,
        killed,
        timedOut,
        errOut: errOut.trim(),
        sessionId: acc.sessionId,
        usage: acc.usage,
        resultError: acc.resultError,
      });
    };

    child.on("close", (code, signal) => finish(code, signal));

    if (spec.stdin !== null && spec.stdin !== undefined) child.stdin.write(spec.stdin);
    child.stdin.end();  // 必须关闭：否则 codex 会一直等 stdin EOF
  });
}

// ---------- 单次对话处理 ----------
let currentChatId = null;
let busy = false;

async function handlePrompt(chatId, prompt, messageId, route = routeFor(chatId), job = null) {
  // 占位消息
  let streamingMsg = null;
  try {
    streamingMsg = await tg("sendMessage", {
      chat_id: chatId,
      text: "▌",
      disable_notification: true,
    });
  } catch (e) {
    log(`占位消息失败: ${e.message}`);
  }

  let lastEdit = 0;
  let deltaCount = 0;
  let thinkCount = 0;
  let editCount = 0;
  let lastSent = "";
  let editTimer = null;
  let pendingText = null;
  let inflight = null;

  const renderStreaming = (acc) => {
    let t = acc;
    if (t.length > MAX_TG) t = "…" + t.slice(-MAX_TG + 20);
    return `<pre>${esc(t)}</pre>▌`;
  };

  const renderThinking = (n) => `💭 思考中…（${n} 字）`;

  const dbg = (m) => { if (process.env.TG_DEBUG === "1") log(`dbg ${m}`); };

  const doEdit = async () => {
    if (!streamingMsg) { dbg("早期返回: streamingMsg 为空"); return; }
    const text = pendingText;
    if (text === null) { dbg("早期返回: pendingText 为 null"); return; }
    if (text === lastSent) { dbg("早期返回: 文本未变化"); return; }
    lastSent = text;
    lastEdit = Date.now();
    try {
      inflight = tg("editMessageText", { chat_id: chatId, message_id: streamingMsg.message_id, text, parse_mode: "HTML" }, { silent: true });
      await inflight;
      editCount++;
    } catch (e) { dbg(`编辑抛错: ${e.message}`); } finally { inflight = null; }
  };

  const scheduleEdit = () => {
    const now = Date.now();
    if (now - lastEdit >= EDIT_MS) {
      doEdit();
    } else if (!editTimer) {
      editTimer = setTimeout(() => { editTimer = null; doEdit(); }, EDIT_MS - (now - lastEdit));
    }
  };

  const onDelta = (acc) => {
    deltaCount++;
    pendingText = renderStreaming(acc);
    scheduleEdit();
  };

  const onThinking = (n) => {
    thinkCount = n;
    if (!deltaCount) { pendingText = renderThinking(n); scheduleEdit(); }
  };

  const started = Date.now();
  const typingTimer = setInterval(() => {
    tg("sendChatAction", { chat_id: chatId, action: "typing" }, { silent: true }).catch(() => {});
  }, 4500);
  let res;
  try {
    if (job) preparing = null;
    // No await between the last cancellation check and child registration.
    if (job?.cancelled || !current(route)) return;
    res = await spawnAgent(chatId, prompt, onDelta, onThinking, route);
  } finally {
    clearInterval(typingTimer);
    if (editTimer) clearTimeout(editTimer);
    if (inflight) { try { await inflight; } catch { /* 忽略 */ } }
    if (streamingMsg) {
      try { await tg("deleteMessage", { chat_id: chatId, message_id: streamingMsg.message_id }, { silent: true }); } catch { /* 忽略 */ }
    }
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  log(`完成 chat=${chatId} 用时=${elapsed}s 增量=${deltaCount}次 编辑=${editCount}次 字数=${(res.text || "").length}`);

  if (res.timedOut) {
    await sendText(chatId, "⚠️ 本轮执行超时。请核对外部任务状态，避免重复执行。");
    return;
  }
  if (res.killed) {
    await sendText(chatId, "⏹ 已中断（/stop）");
    return;
  }
  if (!res.ok) {
    await sendText(chatId, "⚠️ 本轮未收到完整的成功回复。请先核对任务状态，避免重复执行。");
    return;
  }

  const label = Array.from(route.model).slice(0, 32).join("");
  const footer = [esc(label)];
  if (job) footer.push(`等候 ${((started - job.queuedAt) / 1000).toFixed(1)}s`);
  if (res.usage) {
    const i = res.usage.input_tokens ?? res.usage.prompt_tokens;
    const o = res.usage.output_tokens ?? res.usage.completion_tokens;
    if (i != null || o != null) footer.push(`↑${Number.isSafeInteger(i) ? i : "?"} ↓${Number.isSafeInteger(o) ? o : "?"}`);
  }
  footer.push(`${elapsed}s`);

  const chunks = splitPairs(res.text);
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const body = `<pre>${chunks[i].html}</pre>` + (isLast ? `\n<i>${footer.join(" · ")}</i>` : "");
    const sent = await trySendHtml(chatId, body);
    if (!sent) {
      // HTML 被拒（极少见）就退回纯文本，内容不能丢
      const text = chunks[i].raw;
      if (text) await sendText(chatId, text);
    }
  }
}

async function trySendHtml(chatId, html) {
  try {
    const r = await fetch(`${API}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: "HTML" }),
    });
    const j = await r.json();
    if (j.ok) return true;
    return false;
  } catch {
    return false;
  }
}

async function sendText(chatId, text, parseMode) {
  const chunks = splitChunks(text);
  for (const c of chunks) {
    const payload = { chat_id: chatId, text: c };
    if (parseMode) payload.parse_mode = parseMode;
    await tg("sendMessage", payload, { silent: true });
  }
}

// ---------- 命令实现 ----------
async function cmdStart(chatId) {
  currentChatId = chatId;
  await sendText(chatId, HELP_TEXT(), "HTML");
}

async function cmdStatus(chatId) {
  const c = chatState(chatId);
  const sid = state.sessions[routeFor(chatId).key];
  const r = running.get(String(chatId));
  const starting = preparing?.chatId === chatId && !preparing.cancelled ? preparing : null;
  const active = r || starting;
  const waiting = queue.filter(job => job.chatId === chatId).length;
  const lines = [
    "<b>📊 当前状态</b>",
    `后端：<code>${c.backend}</code>`,
    `下一条消息：<code>${esc(c.model)}</code>`,
    `工作目录：<code>${esc(WORKDIR)}</code>`,
    `会话：${sid ? `<code>${esc(sid.slice(0, 8))}…</code>（续接中）` : "新会话"}`,
    active ? `${r ? "执行中" : "启动中"}：<code>${esc(active.route.backend)} / ${esc(active.route.model)}</code>` : "当前没有执行中的任务",
    `待执行：${waiting} 条`,
    "",
    "改动用 /new 清空上下文，用 /model 或 /backend 切换。",
  ];
  await sendText(chatId, lines.join("\n"), "HTML");
}

async function cmdModel(chatId, arg) {
  const c = chatState(chatId);
  if (!arg) {
    await sendText(chatId, [
      "<b>🧠 模型</b>",
      ...MODELS.map((m) => `${m === c.model ? "●" : "○"} <code>${esc(m)}</code>`),
      "",
      "用 /model 加上方模型 ID 切换。",
      ...(MODELS.includes("deepseek-flash") && !MODELS.includes("flash")
        ? ["<code>/model flash</code> 使用官方滚动别名 deepseek-flash（2026-12-14 对应 1214）。"] : []),
    ].join("\n"), "HTML");
    return;
  }
  const model = selectModel(arg, MODELS);
  if (!model) {
    await sendText(chatId, `不支持 <code>${esc(arg)}</code>。可选：${MODELS.map((m) => `<code>${esc(m)}</code>`).join("、")}`, "HTML");
    return;
  }
  c.model = model;
  saveState();
  await sendText(chatId, `✅ 后续消息使用 <code>${esc(model)}</code>，已提交的任务保持原模型。`, "HTML");
}

async function cmdBackend(chatId, arg) {
  const c = chatState(chatId);
  if (!arg) {
    await sendText(chatId, `<b>⚙️ 后端</b>\n${["claude", "codex"].map((b) => `${b === c.backend ? "●" : "○"} <code>${b}</code>`).join("\n")}\n\n切换：<code>/backend codex</code>`, "HTML");
    return;
  }
  if (!["claude", "codex"].includes(arg)) {
    await sendText(chatId, "只能选 <code>claude</code> 或 <code>codex</code>", "HTML");
    return;
  }
  c.backend = arg;
  saveState();
  await sendText(chatId, `✅ 后端已切到 <code>${arg}</code>`, "HTML");
}

// 跑仓库里的一个脚本并把输出原样带回 Telegram。
// 为什么不直接让 agent 去跑：这些脚本的输出是给人看的一张表，
// 走 agent 会多一层"总结"，把具体数字和 ✗ 项吃掉。
function runScript(name, args = [], timeoutMs = 120000) {
  const home = process.env.HOME || "/home/user";
  const cands = [
    join(WORKDIR, name),
    join(home, "bin", name),
    join(home, ".local", "bin", name),
  ];
  const script = cands.find((p) => existsSync(p));
  if (!script) return Promise.resolve({ code: 127, out: `找不到 ${name}（找过 ${cands.join("、")}）` });
  return new Promise((resolve) => {
    const ch = spawn("bash", [script, ...args], {
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const keep = (b) => { out += b.toString("utf8"); if (out.length > 20000) out = out.slice(0, 20000); };
    ch.stdout.on("data", keep);
    ch.stderr.on("data", keep);
    const timer = setTimeout(() => { try { ch.kill("SIGKILL"); } catch {} }, timeoutMs);
    ch.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out }); });
    ch.on("error", (e) => { clearTimeout(timer); resolve({ code: 127, out: String(e) }); });
  });
}

// 把脚本输出塞进 <pre>：超长时截断并说明，别静默丢内容
function asPre(text) {
  const body = text.length > 3600 ? text.slice(0, 3600) + "\n…（输出过长，已截断）" : text;
  return `<pre>${esc(body)}</pre>`;
}

async function cmdCap(chatId) {
  await sendText(chatId, "在探测能力面，大概十几秒…");
  const { code, out } = await runScript("cb-capability.sh");
  const tail = code === 0 ? "" : `\n（退出码 ${code}，说明有项不可用）`;
  await sendText(chatId, asPre(out.trim() + tail), "HTML");
}

async function cmdRisk(chatId) {
  const { out } = await runScript("cb-risk.sh", ["show"], 60000);
  await sendText(chatId, asPre(out.trim()), "HTML");
}

async function cmdNews(chatId, arg) {
  // 允许 /news 12 指定条数
  const n = /^\d{1,2}$/.test(arg || "") ? arg : "8";
  const { code, out } = await runScript("cb-news.sh", ["--limit", n], 180000);
  const tail = code === 0 ? "" : `\n（退出码 ${code}：新闻源可能全挂了）`;
  await sendText(chatId, asPre(out.trim() + tail), "HTML");
}

async function cmdBrief(chatId) {
  await sendText(chatId, "在汇总态势（风控 + 余额 + 走势 + 事件），最多几十秒…");
  const { code, out } = await runScript("cb-brief.sh", [], 240000);
  const tail = code === 0 ? "" : "\n（有板块不可用，见上方说明）";
  await sendText(chatId, asPre(out.trim() + tail), "HTML");
}

async function cmdSkills(chatId) {
  const home = process.env.HOME || "/home/user";
  const dirs = [`${home}/.claude/skills`, `${home}/.codex/skills`];
  const found = {};
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const name of readdirSync(d, { withFileTypes: true })) {
      if (name.isDirectory()) found[name.name] = true;
    }
  }
  const list = Object.keys(found).sort();
  if (!list.length) { await sendText(chatId, "没有找到已安装的 skills"); return; }
  await sendText(chatId, [
    `<b>🧩 已安装 skills（${list.length}）</b>`,
    ...list.map((s) => `• <code>${esc(s)}</code>`),
    "",
    "直接说要做什么，agent 会自己选对应的 skill。",
  ].join("\n"), "HTML");
}

async function cmdMcp(chatId) {
  await sendText(chatId, "⏳ 正在检查 MCP …");
  const out = await new Promise((resolve) => {
    const p = spawn("claude", ["mcp", "list"], { cwd: WORKDIR, env: { ...process.env, HOME } });
    let s = "";
    p.stdout.on("data", (d) => { s += d; });
    p.stderr.on("data", (d) => { s += d; });
    p.on("close", () => resolve(s.trim()));
    setTimeout(() => { try { p.kill("SIGKILL"); } catch { /* */ } resolve(s.trim() || "检查超时"); }, 20000);
  });
  await sendText(chatId, `<b>🔌 MCP 服务器</b>\n<pre>${esc(out.slice(0, 3000))}</pre>`, "HTML");
}

// ---------- 文件接收 ----------
async function handleUpload(chatId, msg) {
  let fileId = null, name = null, size = 0;
  if (msg.document) {
    fileId = msg.document.file_id;
    name = msg.document.file_name || "file";
    size = msg.document.file_size || 0;
  } else if (msg.photo) {
    const p = msg.photo[msg.photo.length - 1];
    fileId = p.file_id; name = "photo.jpg"; size = p.file_size || 0;
  } else {
    const o = msg.audio || msg.voice || msg.video;
    fileId = o.file_id; name = o.file_name || "media"; size = o.file_size || 0;
  }
  if (size > 20 * 1024 * 1024) {
    return sendText(chatId, "\u26d4 文件超过 20 MB，Telegram 机器人下载上限。");
  }
  await sendText(chatId, "\ud83d\udce5 正在接收文件\u2026");
  try {
    const r = await tg("getFile", { file_id: fileId });
    const fp = r.result && r.result.file_path;
    if (!fp) throw new Error("getFile 未返回 file_path");
    const resp = await fetch("https://api.telegram.org/file/bot" + TOKEN + "/" + fp);
    if (!resp.ok) throw new Error("下载失败 HTTP " + resp.status);
    const buf = Buffer.from(await resp.arrayBuffer());
    const dir = join(DIR, "uploads");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safe = String(name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "file";
    const dest = join(dir, Date.now() + "-" + safe);
    writeFileSync(dest, buf, { mode: 0o600 });
    log("已接收文件 " + dest + " (" + buf.length + " 字节)");
    await sendText(chatId, "\u2705 已存到盒子\n<code>" + esc(dest) + "</code>\n" + buf.length + " 字节\n\n现在可以直接说：用这个文件配置 Coinbase。", "HTML");
  } catch (e) {
    log("接收文件失败: " + e.message);
    await sendText(chatId, "\u274c 接收失败：" + esc(e.message), "HTML");
  }
}

// ---------- 更新处理 ----------
async function handleUpdate(u) {
  const msg = u.message;
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const fromId = msg.from && msg.from.id;
  currentChatId = chatId;

  if (!ALLOWED.size || !(ALLOWED.has(String(chatId)) || ALLOWED.has(String(fromId)))) {
    log(`拒绝未授权 chat_id=${chatId} from=${fromId}`);
    await sendText(chatId, `⛔ 未授权的对话。\n\n你的 chat id：<code>${chatId}</code>\n把它加进白名单后才能使用。`, "HTML");
    return;
  }

  const text = (msg.text || msg.caption || "").trim();

  if (msg.document || msg.photo || msg.audio || msg.voice || msg.video) {
    return handleUpload(chatId, msg);
  }
  if (!text) return;

  if (text.startsWith("/")) {
    const [rawCmd, ...rest] = text.split(/\s+/);
    const cmd = rawCmd.slice(1).split("@")[0];
    const arg = rest.join(" ").trim();
    switch (cmd) {
      case "start": return cmdStart(chatId);
      case "help": return cmdStart(chatId);
      case "new": {
        const count = cancelWaiting(chatId, routeFor(chatId).key);
        resetSession(chatId);
        return sendText(chatId, `🆕 已开启新会话，取消同一模型与后端尚未启动的 ${count} 条消息。已启动的任务仍会结束。需要中断请用 /stop。`);
      }
      case "status": return cmdStatus(chatId);
      case "stop": {
        if (arg && arg !== "all") return sendText(chatId, "用 /stop 停当前任务，或 /stop all 同时清空本聊天队列。");
        const ok = stopRun(chatId);
        const count = arg === "all" ? cancelWaiting(chatId) : 0;
        const message = ok ? "⏹ 已请求中断当前任务" : "当前没有正在生成的任务";
        return sendText(chatId, arg === "all" ? `${message}，取消排队消息 ${count} 条。` : message);
      }
      case "model": return cmdModel(chatId, arg);
      case "backend": return cmdBackend(chatId, arg);
      case "skills": return cmdSkills(chatId);
      case "mcp": return cmdMcp(chatId);
      case "cap": return cmdCap(chatId);
      case "risk": return cmdRisk(chatId);
      case "news": return cmdNews(chatId, arg);
      case "brief": return cmdBrief(chatId);
      case "id": return sendText(chatId, `chat id：<code>${chatId}</code>`, "HTML");
      default:
        return sendText(chatId, `未知命令 <code>/${esc(cmd)}</code>，发 /help 看全部命令。`, "HTML");
    }
  }

  queue.push({ chatId, prompt: text, messageId: msg.message_id, route: routeFor(chatId), queuedAt: Date.now() });
  pump();
}

async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      preparing = job;
      try {
        await tg("sendChatAction", { chat_id: job.chatId, action: "typing" }, { silent: true });
        if (!job.cancelled) await handlePrompt(job.chatId, job.prompt, job.messageId, job.route, job);
      } catch (e) {
        log(`处理失败: ${e.stack || e.message}`);
        await sendText(job.chatId, "⚠️ 处理失败，请核对任务状态。").catch(() => {});
      } finally {
        preparing = null;
      }
    }
  } finally {
    busy = false;
  }
}

// ---------- 主循环 ----------
let offset = 0;
let stopping = false;

async function main() {
  log("启动中…");
  try {
    await tg("deleteWebhook", { drop_pending_updates: false }, { silent: true });
    await tg("setMyCommands", { commands: COMMANDS }, { silent: true });
    const me = await tg("getMe");
    log(`已连接 bot @${me.username} (${me.first_name})`);
  } catch (e) {
    log(`初始化失败: ${e.message}`);
  }

  process.on("SIGTERM", () => { stopping = true; log("收到 SIGTERM，退出"); process.exit(0); });
  process.on("SIGINT", () => { stopping = true; process.exit(0); });

  while (!stopping) {
    let updates = [];
    try {
      updates = await tg("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] }, { silent: true }) || [];
    } catch (e) {
      log(`轮询异常: ${e.message}，3 秒后重试`);
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      handleUpdate(u).catch((e) => log(`更新处理异常: ${e.message}`));
    }
  }
}

// 自检模式：跑一次真实的 agent 调用，不碰 Telegram、不写会话状态。
// 用途：改完代码部署后确认"agent 这条路还是通的"，不用真发一条消息给用户。
if (process.argv.includes("--selftest")) {
  const i = process.argv.indexOf("--selftest");
  const prompt = process.argv[i + 1] || "用一句话说明你能做什么。";
  let last = "";
  spawnAgent("selftest", prompt, (t) => { last = t; }, () => {})
    .then((r) => {
      log(`自检: ok=${r.ok} code=${r.code} 增量长度=${last.length} 会话=${r.sessionId || "无"}`);
      if (r.resultError) log(`自检: 错误 ${r.resultError}`);
      console.log("--- 回复 ---");
      console.log(r.text || "(空)");
      process.exit(r.ok ? 0 : 1);
    })
    .catch((e) => { log(`自检异常: ${e.message}`); process.exit(1); });
} else if (process.env.TG_BOT_NO_POLL !== "1") {
  main();
}

// 导出给自检/测试用
export { handleUpdate, handlePrompt, COMMANDS, spawnAgent };
