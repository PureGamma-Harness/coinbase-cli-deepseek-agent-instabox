// Run the actual relay with in-memory CLI and Telegram doubles.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { selectModel, initAcc, applyEvent } from "../../telegram/lib/agent.mjs";

test("shortcuts honor exact custom model names and the configured list", () => {
  assert.equal(selectModel("flash", ["deepseek-flash"]), "deepseek-flash");
  assert.equal(selectModel("pro", ["deepseek-v4-pro"]), "deepseek-v4-pro");
  assert.equal(selectModel("flash", ["deepseek-flash", "flash"]), "flash");
  assert.equal(selectModel("flash", ["deepseek-v4-pro"]), null);
  assert.equal(selectModel("flash", "deepseek-flash"), null);
  assert.equal(selectModel("1214", ["deepseek-flash"]), null);
});

test("a shorter final Codex answer replaces progress and failed turns remain errors", () => {
  let state = initAcc();
  for (const text of ["a long progress update", "OK"]) {
    state = applyEvent(state, { type: "item.completed", item: { type: "agent_message", text } }).state;
  }
  assert.equal(state.text, "OK");
  assert.equal(state.completed, false);
  assert.equal(applyEvent(state, { type: "turn.completed" }).state.completed, true);
  assert.equal(applyEvent(state, { type: "turn.failed" }).state.resultError, "turn.failed");
  assert.equal(applyEvent(state, { type: "result", subtype: "success", is_error: true }).state.resultError, "result_error");
});

test("queue, /model, /new and interrupted output preserve per-model context", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pg-relay-"));
  process.env.TG_BOT_NO_POLL = "1";
  process.env.TG_AGENT_DIR = dir;
  process.env.CB_CONFIG = join(dir, "unused");
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    token: "fixture", allowed_chat_ids: [17, 18], workdir: dir, max_run_ms: 4000,
  }));
  const replies = [], runs = [];
  const realSpawn = childProcess.spawn, realFetch = globalThis.fetch;
  t.after(() => {
    childProcess.spawn = realSpawn;
    syncBuiltinESMExports();
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  });
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/sendMessage")) replies.push(JSON.parse(options.body).text);
    return { json: async () => ({ ok: true, result: { message_id: 88 } }) };
  };
  childProcess.spawn = (cmd, args) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.emit("close", null, "SIGKILL"); },
    });
    runs.push({ cmd, args, child });
    return child;
  };
  syncBuiltinESMExports();
  const bot = await import("../../telegram/bot.mjs");
  const send = (text, id = 17) => bot.handleUpdate({ message: { chat: { id }, text } });
  async function finish(i, events, code = 0) {
    const { child } = runs[i];
    // Deliberately omit the final newline and split a UTF-8 code point.
    const bytes = Buffer.from(events.map(e => JSON.stringify(e)).join("\n"));
    const cut = Math.max(1, bytes.indexOf(Buffer.from("你")) + 1);
    child.stdout.write(bytes.subarray(0, cut));
    await tick();
    child.stdout.end(bytes.subarray(cut));
    await tick();
    child.emit("close", code, null);
    await tick();
  }
  const result = sid => [{ type: "result", subtype: "success", session_id: sid, result: "你好" }];
  await send("first");
  await send("second");
  await send("/model pro");
  await tick();
  assert.equal(runs.length, 1);
  await send("/status");
  assert.match(replies.at(-1), /下一条.*deepseek-v4-pro/);
  assert.match(replies.at(-1), /执行中.*deepseek-flash/);
  assert.match(replies.at(-1), /待执行.*1/);
  await finish(0, result("flash-session"));
  assert.ok(replies.some(s => s.includes("你好") && s.includes("deepseek-flash")));
  assert.equal(runs[1].args[runs[1].args.indexOf("--model") + 1], "deepseek-flash");
  assert.ok(runs[1].args.includes("flash-session"));
  assert.ok(replies.some(text => text.includes("你好")));
  await finish(1, result("flash-next"));
  await send("third");
  await tick();
  assert.ok(runs[2].args.includes("deepseek-v4-pro"));
  assert.ok(!runs[2].args.includes("--resume"));
  await send("/new");
  await finish(2, result("obsolete"));
  await send("fourth");
  await tick();
  assert.ok(!runs[3].args.includes("--resume"));
  await finish(3, [{ type: "system", subtype: "init", session_id: "interrupted" }]);
  assert.match(replies.at(-1), /未收到完整/);
  await send("/model flash");
  await send("fifth");
  await tick();
  assert.ok(runs[4].args.includes("flash-next"));
  await finish(4, result("bad-exit"), 1);
  assert.match(replies.at(-1), /未收到完整/);
  // Stop queued work for the selected model via /new. Other routes survive.
  await send("old active");
  await tick();
  assert.ok(runs[5].args.includes("flash-next"));
  await send("old waiting");
  await send("/model pro");
  await send("keep pro");
  await send("/model flash");
  await send("/new");
  assert.match(replies.at(-1), /取消.*1/);
  await finish(5, result("obsolete-flash"));
  assert.ok(runs[6].args.includes("deepseek-v4-pro"));
  assert.equal(runs[6].child.stdin.read().toString(), "keep pro");
  await send("also waiting");
  await send("other chat", 18);
  await send("/stop all");
  await tick();
  assert.equal(runs[7].child.stdin.read().toString(), "other chat");
  await finish(7, result("other"));
  await send("start fresh");
  await tick();
  assert.ok(!runs[8].args.includes("--resume"));
  await finish(8, result("fresh"));
  // A stop during the Telegram placeholder request must beat CLI startup.
  let release;
  const normalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith("/sendMessage") && JSON.parse(opts.body).text === "▌") {
      await new Promise(resolve => { release = resolve; });
    }
    return normalFetch(url, opts);
  };
  await send("cancel while starting");
  await tick();
  await send("/stop");
  release();
  await tick();
  assert.equal(runs.length, 9);
  globalThis.fetch = normalFetch;
  await send("broken input");
  await tick();
  runs[9].child.stdin.emit("error", new Error("fixture broken pipe"));
  await finish(9, result("must-not-replace-session"));
  assert.match(replies.at(-1), /未收到完整/);
  await delay(450);
  const saved = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.deepEqual(saved.sessions, {
    "17:claude:deepseek-flash": "fresh", "18:claude:deepseek-flash": "other",
  });
});
