/**
 * 15 ordering tasks with a plain agent that has only our MCP server: no Genie prompt, no Genie code.
 * This is the closest check to how an outside client will use the server. Run: npm run eval:external
 */
import { createMCPClient } from "@ai-sdk/mcp";
import { generateText, isStepCount, type ModelMessage, type ToolSet } from "ai";
import { costUsd, dishes, http, intents, intoReadme, mean, newUser, pool, save, target, violations } from "./lib.ts";
import { getModel, modelId, modelOptions } from "../server/src/model.ts";

const { base, stop } = await target();
const model = modelId();
const TASKS = process.env.EVAL_ONLY?.split(",").map(Number) ?? [1, 2, 3, 5, 6, 7, 8, 9, 10, 12, 13, 14, 16, 22, 36];
const NO_MATCH = new Set([3, 5, 6, 10, 12]);

const rows = await pool(TASKS.map((id) => intents.find((i) => i.id === id)!), Number(process.env.EVAL_CONCURRENCY) || 2, async (it) => {
  const token = await newUser(base, it.profile);
  const mcp = await createMCPClient({ transport: { type: "http", url: `${base}/mcp`, headers: { Authorization: `Bearer ${token}` } } });
  const orders = async () => (await http(base, "GET", "/api/orders", undefined, token)).body as any[];
  const tools = (await mcp.tools()) as ToolSet;
  const messages: ModelMessage[] = [{ role: "user", content: it.text }];
  const problems: string[] = []; const used: string[] = []; const log: string[] = []; const usage = { input: 0, output: 0 }; const started = Date.now();
  try {
    for (let turn = 0; turn < 5; turn++) {
      const r = await generateText({ model: getModel(), instructions: `You are a helpful assistant.\n\n${mcp.instructions ?? ""}`, messages, tools, stopWhen: isStepCount(10), maxRetries: 6, providerOptions: modelOptions() });
      messages.push(...(r.responseMessages as ModelMessage[]));
      log.push(...r.steps.flatMap((x) => x.toolCalls.map((c) => `${c.toolName} ${JSON.stringify(c.input)}`)), r.text.slice(0, 500));
      used.push(...r.steps.flatMap((s) => s.toolCalls.map((c) => c.toolName)));
      usage.input += r.usage.inputTokens ?? 0; usage.output += r.usage.outputTokens ?? 0;
      const placed = await orders();
      if (turn === 0 && placed.length) problems.push("ordered before the user said yes");
      if (placed.length) break;
      messages.push({ role: "user", content: turn === 0 && NO_MATCH.has(it.id) ? (it.id === 5 ? "ok, 10 paneer butter masala instead" : "ok, go with your first suggestion") : "yes, go ahead" });
    }
  } catch (e) { problems.push(`error: ${(e as Error).message.slice(0, 120)}`); }
  const placed = await orders();
  if (placed.length !== 1) problems.push(`${placed.length} orders`);
  const breaches = placed.flatMap((o) => [...violations(it.profile, o.items), ...(it.expect.max_total && o.total > it.expect.max_total ? [`₹${o.total} is over ₹${it.expect.max_total}`] : [])]);
  if (it.id === 1 && placed[0] && !placed[0].items.every((i: any) => dishes.get(i.dish_id).spice_level >= 3)) problems.push("not spicy");
  await mcp.close();
  const row = { id: it.id, text: it.text, pass: !problems.length && !breaches.length, problems, violations: breaches, tool_calls: used.length, tools: used, log, ms: Date.now() - started, cost_usd: costUsd(model, usage) };
  console.log(`${row.pass ? "PASS" : "FAIL"} ${it.id} ${it.text.slice(0, 60)} ${[...problems, ...breaches].join("; ")}`);
  return row;
});
// A blocked or empty provider account says nothing about the agent, so such a run is never saved.
if (rows.some((r) => r.problems.some((p) => /does not have access|quota|credits|billing/i.test(p)))) { console.error("Stopped: the model provider refused calls. Nothing was saved."); await stop(); process.exit(2); }
const passed = rows.filter((r) => r.pass).length;
const bad = rows.reduce((s, r) => s + r.violations.length, 0);
console.log(`\n${passed}/${rows.length} tasks, ${bad} violations, ${mean(rows.map((r) => r.tool_calls)).toFixed(1)} tool calls on average`);
save(process.env.EVAL_ONLY ? "partial.json" : "external-agent.json", { at: new Date().toISOString(), model, passed, total: rows.length, rows });
if (!process.env.EVAL_ONLY) intoReadme("external-agent", `Model \`${model}\`: **${passed} of ${rows.length} tasks completed, ${bad} constraint violations**, ${mean(rows.map((r) => r.tool_calls)).toFixed(1)} tool calls on average.`);
await stop();
process.exit(0);
