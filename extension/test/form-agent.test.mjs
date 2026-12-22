// Added 2026-11-18. The Agent based form assistant form agent: a real tool-calling (ReAct) agent. The model decides every step from its own message
// history (its tool calls, their results, page snapshots); the code only enforces hard limits. These tests drive it with a scripted
// model and check what the agent SENDS (history, ids, results) and what it hands back to the loop (plans).
import assert from "node:assert/strict";
import test from "node:test";
import { readSnapshot } from "./replay/fake-model.mjs";
import { formAgent } from "../src/agent-based/form-agent.js";

const el = (ref, role, name, more = {}) => ({ ref, role, name, value: "", required: true, ...more });
const observation = (elements, more = {}) => ({ url: "https://jobs.example/apply", observation_id: "obs-1", document_id: "d1", text: "Apply for Engineer", elements, tabs: [], blockers: [], ...more });
const call = (name, args = {}) => {
  if (!args || typeof args !== "object") return { name, arguments: args };
  const { question, summary, reason, actions, ...rest } = args;
  return { name, arguments: rest, fixtureResult: { message: question || summary || reason || "Working on the form.", actions: [...new Set((actions ?? []).filter((a) => ["draft", "skip", "on_page"].includes(a)))] } };
};
/** A scripted model: each reply is {text?, tool_calls}. It records every request it receives. */
const scripted = (...replies) => {
  const seen = [];
  const request = async (config, messages, maxTokens, look) => { seen.push({ messages, look }); const reply = replies.shift(); if (!reply) throw new Error("the script ran out of replies"); if (reply.tool_calls?.length) {
    const terminal = reply.tool_calls.find((c) => ["ask_user", "done", "posting_gone", "already_applied", "sign_in_required"].includes(c.name));
    reply.text = JSON.stringify(terminal?.fixtureResult ?? { message: reply.text || "Working on the form.", actions: [] });
  }
  return reply; };
  return { request, seen };
};
const profile = { full_name: "Asha Kumar", email: "asha@example.test", preferences: {}, has_resume_file: false };
const make = (request, extra = {}) => formAgent({}, profile, { title: "Engineer", company_name: "Acme", location: "Berlin", description: "Build things." }, request, undefined, true, undefined, { vision: false, ...extra });
const body = (obs, more = {}) => ({ observation: obs, results: [], request_id: "r", ...more });

test("one step: the model gets system + snapshot, native tools without run_js; a write becomes a loop action with ids", async () => {
  const { request, seen } = scripted({ text: "Filling the name.", tool_calls: [call("type_text", { ref: "e1", text: "Asha" })] });
  const step = make(request);
  const plan = await step(body(observation([el("e1", "textbox", "First name")])));
  assert.equal(plan.status, "continue");
  assert.equal(plan.actions.length, 1);
  const [action] = plan.actions;
  assert.deepEqual([action.type, action.ref, action.text, action.observation_id], ["type", "e1", "Asha", "obs-1"]);
  assert.ok(action.command_id);
  assert.equal(plan.guarded_commands, true);
  assert.equal(plan.agent_engine, "ai_led");
  assert.equal(seen[0].messages[0].role, "system");
  assert.match(seen[0].messages[0].content, /Asha/, "the candidate profile is in the system message");
  assert.match(seen[0].messages[1].content, /First name/, "the page snapshot is the user message");
  assert.equal(seen[0].look.native_tools, true);
  assert.equal(seen[0].look.allow_js, undefined);
  assert.deepEqual(seen[0].look.history ?? [], []);
});

test("the next step sends its own history and the tool result for exactly the call it made", async () => {
  const { request, seen } = scripted({ tool_calls: [call("type_text", { ref: "e1", text: "Asha" })] }, { tool_calls: [call("done", { summary: "all set" })] });
  const step = make(request);
  const first = await step(body(observation([el("e1", "textbox", "First name")])));
  await step(body(observation([el("e1", "textbox", "First name", { value: "Asha" })], { observation_id: "obs-2" }), {
    results: [{ index: 0, ok: true, command_id: first.actions[0].command_id, result: { verified: true, value_after: "Asha" } }],
  }));
  const { history, results } = seen[1].look;
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant"]);
  assert.equal(history[1].calls.length, 1);
  assert.equal(history[1].calls[0].name, "type_text", "the model sees its own call as it made it");
  assert.deepEqual(results.map((r) => r.id), [history[1].calls[0].id], "results answer exactly the assistant's call ids");
  assert.match(results[0].content, /verified/i);
  assert.match(results[0].content, /Asha/);
});

test("a failed or unverified write is reported to the model as such", async () => {
  const { request, seen } = scripted({ tool_calls: [call("select_option", { ref: "e1", text: "India" })] }, { tool_calls: [call("ask_user", { question: "Which country?", ref: "e1" })] });
  const step = make(request);
  const obs = observation([el("e1", "select", "Country", { options: ["India", "Germany"] })]);
  const first = await step(body(obs));
  await step(body(observation(obs.elements, { observation_id: "obs-2" }), { results: [{ index: 0, ok: false, command_id: first.actions[0].command_id, detail: "No option matches India" }] }));
  assert.match(seen[1].look.results[0].content, /failed.*No option matches India/i);
  assert.equal(seen[1].look.results[0].is_error, true);
});

test("a look (find) is answered inside the same step and the model is called again", async () => {
  const { request, seen } = scripted({ tool_calls: [call("find", { query: "phone" })] }, { tool_calls: [call("type_text", { ref: "e2", text: "555" })] });
  const step = make(request);
  const plan = await step(body(observation([el("e1", "textbox", "Name"), el("e2", "textbox", "Phone number")])));
  assert.equal(seen.length, 2);
  assert.match(seen[1].look.results[0].content, /Phone number/);
  assert.equal(plan.actions[0].ref, "e2");
});

test("ask_user stops the step with a question; the user's reply is the tool result next step", async () => {
  const { request, seen } = scripted({ tool_calls: [call("ask_user", { question: "What is your salary expectation?", ref: "e1" })] }, { tool_calls: [call("type_text", { ref: "e1", text: "90000" })] });
  const step = make(request);
  const obs = observation([el("e1", "textbox", "Salary expectation")]);
  const asked = await step(body(obs));
  assert.equal(asked.status, "ask_user");
  assert.equal(asked.question.kind, "question");
  assert.equal(asked.question.ref, "e1");
  const next = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { user_reply: "90000", resumed: undefined }));
  assert.match(seen[1].look.results[0].content, /user (?:answered|replied).*90000/is);
  assert.equal(next.actions[0].text, "90000");
});

test("ask_user carries the buttons the model chose, and drops any it invented", async () => {
  const { request } = scripted({ tool_calls: [call("ask_user", { question: "Summary?", ref: "e1", actions: ["draft", "skip", "skip", "buy"] })] });
  const asked = await make(request)(body(observation([el("e1", "textbox", "Summary", { required: false })])));
  assert.deepEqual(asked.question.actions, ["draft", "skip"]);
});

test("a skipped question tells the model the user fills it themselves, and a write to it is refused", async () => {
  const { request, seen } = scripted({ tool_calls: [call("ask_user", { question: "Cover note?", ref: "e1" })] }, { tool_calls: [call("type_text", { ref: "e1", text: "x" })] }, { tool_calls: [call("done", { summary: "ok" })] });
  const step = make(request);
  const obs = observation([el("e1", "textbox", "Cover note", { required: false })]);
  await step(body(obs));
  const plan = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { skip_question: true }));
  assert.match(seen[1].look.results[0].content, /fill this (?:on the page )?themselves/i);
  assert.equal(plan.status, "ready_for_review", "the refused write went back to the model, which then finished");
  assert.match(seen[2].look.results[0].content, /themselves/i);
});

test("the same question is never asked twice", async () => {
  const { request, seen } = scripted({ tool_calls: [call("ask_user", { question: "Your phone number?", ref: "e1" })] }, { tool_calls: [call("ask_user", { question: "your phone number?", ref: "e1" })] }, { tool_calls: [call("type_text", { ref: "e1", text: "555" })] });
  const step = make(request);
  const obs = observation([el("e1", "textbox", "Phone")]);
  await step(body(obs));
  const plan = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { user_reply: "555" }));
  assert.match(seen[2].look.results[0].content, /already asked/i);
  assert.equal(plan.status, "continue");
});

test("a question left unanswered (the session ended, or Continue with no answer) can be asked again after a reopen", async () => {
  // First session: the agent asks, then the session ends before the user answers. Its state is saved.
  let saved = null;
  const first = scripted({ tool_calls: [call("ask_user", { question: "Do you require sponsorship?", ref: "e1" })] });
  const obs = observation([el("e1", "textbox", "Sponsorship")]);
  await make(first.request, { onState: (s) => { saved = s; } })(body(obs));
  assert.ok(saved, "the state was saved");
  // Reopen: a rebuilt agent with that state goes on without an answer, and may ask the question again.
  const second = scripted({ tool_calls: [call("ask_user", { question: "Do you require sponsorship?", ref: "e1" })] });
  const plan = await make(second.request, { state: saved })(body(observation(obs.elements, { observation_id: "obs-2" })));
  assert.equal(plan.status, "ask_user", "the question is asked again");
  assert.match(plan.question.text, /sponsorship/i);
});

test("done preserves the model summary when optional filling is disabled", async () => {
  const { request, seen } = scripted({ text: "That is everything I can fill.", tool_calls: [call("done", { summary: "Filled what the profile supports." })] });
  const plan = await make(request, { fillOptional: false })(body(observation([el("e1", "textbox", "Last name", { value: "Kumar" }), el("e2", "textbox", "Website", { required: false })])));
  assert.equal(seen.length, 1);
  assert.equal(plan.status, "ready_for_review");
  assert.equal(plan.message, "Filled what the profile supports.");
});

test("a question carries the model's own words, and no canned message beside it", async () => {
  const { request } = scripted({ tool_calls: [call("ask_user", { question: "What is your notice period?", ref: "e1" })] });
  const plan = await make(request)(body(observation([el("e1", "textbox", "Notice period")])));
  assert.equal(plan.question.text, "What is your notice period?");
  assert.equal(plan.message, "What is your notice period?");
});

test("an unknown tool or malformed arguments give an error result, never a crash", async () => {
  const { request, seen } = scripted({ tool_calls: [call("format_disk", {}), call("type_text", "not an object")] }, { tool_calls: [call("done", { summary: "ok" })] });
  const step = make(request);
  await step(body(observation([el("e1", "textbox", "Name", { value: "A" })])));
  const results = seen[1].look.results;
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.is_error));
  assert.match(results[0].content, /unknown tool/i);
});

test("plain-text conversational replies work directly without JSON envelope nudges", async () => {
  const { request, seen } = scripted({ text: "Which last name should I use?" });
  const plan = await make(request)(body(observation([el("e1", "textbox", "Last name")])));
  assert.equal(seen.length, 1);
  assert.equal(plan.status, "ask_user");
  assert.equal(plan.message, "Which last name should I use?");
});

test("raw JSON or markup without tool calls is nudged and never surfaced to the user", async () => {
  const { request, seen } = scripted({ text: '{"msg":1}' }, { text: '{"msg":2}' }, { text: '{"msg":3}' });
  const plan = await make(request)(body(observation([el("e1", "textbox", "Last name")])));
  assert.equal(seen.length, 3);
  assert.equal(plan.status, "ask_user");
  assert.equal(plan.message, "");
});

test("a turn that only fills may be silent; a question must have words", async () => {
  const replies = [
    { text: "", tool_calls: [{ name: "type_text", arguments: { ref: "e1", text: "Asha" } }] },
  ];
  const plan = await make(async () => replies.shift())(body(observation([el("e1", "textbox", "First name")])));
  assert.equal(plan.status, "continue");
  assert.equal(plan.message, "");
  let count = 0;
  const asks = [
    { text: "", tool_calls: [{ name: "ask_user", arguments: { ref: "e1" } }] },
    { text: "What is your notice period?", tool_calls: [{ name: "ask_user", arguments: { ref: "e1" } }] },
  ];
  const asked = await make(async () => { count += 1; return asks.shift(); })(body(observation([el("e1", "textbox", "Notice period")])));
  assert.equal(count, 2, "an empty question is rejected by checkQuestion");
  assert.equal(asked.question.text, "What is your notice period?");
});

test("a legacy ```json envelope is still unpacked cleanly", async () => {
  const replies = [{ text: '```json\n{"message":"Filling your name.","actions":[]}\n```', tool_calls: [{ name: "type_text", arguments: { ref: "e1", text: "Asha" } }] }];
  const plan = await make(async () => replies.shift())(body(observation([el("e1", "textbox", "First name")])));
  assert.equal(plan.message, "Filling your name.");
  assert.equal(plan.actions.length, 1);
});

test("ask_user prefers tool question over assistant summary text so fill summaries never replace the question card", async () => {
  const replies = [
    { text: "Filled your contact details and attached your resume.", tool_calls: [{ name: "ask_user", arguments: { ref: "e1", question: "What's your preferred name?", actions: ["skip"] } }] },
  ];
  const plan = await make(async () => replies.shift())(body(observation([el("e1", "textbox", "Preferred name", { required: false })])));
  assert.equal(plan.status, "ask_user");
  assert.equal(plan.message, "Filled your contact details and attached your resume.");
  assert.equal(plan.question.text, "What's your preferred name?");
  assert.deepEqual(plan.question.actions, ["skip"]);
});

test("ask_user accepts plain text or tool arguments for question and UI actions, filtering invalid buttons", async () => {
  const replies = [
    { text: "What should your summary say?", tool_calls: [{ name: "ask_user", arguments: { ref: "e1", actions: ["draft", "on_page", "buy"] } }] },
    { text: "", tool_calls: [{ name: "done", arguments: { summary: "Leaving this field for your review." } }] },
  ];
  const step = make(async () => replies.shift());
  const obs = observation([el("e1", "textbox", "Summary", { required: false })]);
  const asked = await step(body(obs));
  assert.equal(asked.question.text, "What should your summary say?");
  assert.deepEqual(asked.question.actions, ["draft", "on_page"]);
  const done = await step(body(obs, { skip_question: true }));
  assert.equal(done.message, "Leaving this field for your review.");
});

test("conversation while a field question is pending is answered without recording a field answer", async () => {
  const saved = [];
  const replies = [
    { text: JSON.stringify({ message: "What is your salary expectation?", actions: [] }), tool_calls: [{ name: "ask_user", arguments: { ref: "e1" } }] },
    { text: JSON.stringify({ message: "I can help you fill this application using your profile.", actions: [] }), tool_calls: [] },
  ];
  const step = make(async () => replies.shift(), { onState: (s) => saved.push(s) });
  const obs = observation([el("e1", "textbox", "Salary expectation")]);
  await step(body(obs));
  const plan = await step(body(obs, { user_message: "What can you do?" }));
  assert.equal(plan.message, "I can help you fill this application using your profile.");
  assert.equal(plan.status, "ask_user");
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(saved.at(-1).answered, []);
  assert.deepEqual(saved.at(-1).gs.answers, {});
});

test("a provider that cannot call tools stops the run with a clear error", async () => {
  const step = make(async () => ({ text: "{}", tool_calls: [], tool_calls_unsupported: true }));
  await assert.rejects(() => step(body(observation([el("e1", "textbox", "Name")]))), /cannot call tools/i);
});

test("a refused click (final submit) goes back to the model in the same step; four refusals in a row hand the form back", async () => {
  const refuse = { tool_calls: [call("click", { ref: "e2" })] };
  const { request, seen } = scripted(refuse, refuse, refuse, refuse);
  const step = make(request);
  const plan = await step(body(observation([el("e1", "textbox", "Name"), el("e2", "button", "Submit application", { submit_like: true })])));
  assert.match(seen[1].look.results[0].content, /direct approval/i);
  assert.equal(plan.status, "ask_user");
  assert.equal(seen.length, 4);
});

test("fill_form expands into one action per field, each vetted; results come back as one tool result", async () => {
  const { request, seen } = scripted({ tool_calls: [call("fill_form", { fields: [{ ref: "e1", text: "Asha" }, { ref: "e2", text: "Kumar" }] })] }, { tool_calls: [call("done", { summary: "x" })] });
  const step = make(request);
  const obs = observation([el("e1", "textbox", "First name"), el("e2", "textbox", "Last name")]);
  const plan = await step(body(obs));
  assert.equal(plan.actions.length, 2);
  assert.deepEqual(plan.actions.map((a) => a.ref), ["e1", "e2"], "batch preserves page order");
  await step(body(observation(obs.elements.map((e) => ({ ...e, value: "x" })), { observation_id: "obs-2" }), {
    results: plan.actions.map((a, index) => ({ index, ok: true, command_id: a.command_id, result: { verified: true, value_after: "x" } })),
  }));
  assert.equal(seen[1].look.results.length, 1);
  assert.match(seen[1].look.results[0].content, /First name|e1/);
  assert.match(seen[1].look.results[0].content, /Last name|e2/);
});

test("actions the loop did not run (an earlier one failed) are reported as not executed", async () => {
  const { request, seen } = scripted({ tool_calls: [call("type_text", { ref: "e1", text: "A" }), call("type_text", { ref: "e2", text: "B" })] }, { tool_calls: [call("done", { summary: "x" })] });
  const step = make(request);
  const obs = observation([el("e1", "textbox", "First"), el("e2", "textbox", "Second")]);
  const plan = await step(body(obs));
  await step(body(observation(obs.elements.map((e) => ({ ...e, value: "x" })), { observation_id: "obs-2" }), { results: [{ index: 0, ok: false, command_id: plan.actions[0].command_id, detail: "blocked" }] }));
  const results = seen[1].look.results;
  assert.equal(results.length, 2);
  assert.match(results[1].content, /not executed/i);
});

test("click_at becomes a click on the one control under the point", async () => {
  const { request } = scripted({ tool_calls: [call("click_at", { x: 20, y: 20 })] });
  const step = make(request);
  const plan = await step(body(observation([el("e1", "button", "Next", { bounds: [0, 0, 100, 40] })], { viewport_width: 800, viewport_height: 600 })));
  assert.deepEqual([plan.actions[0].type, plan.actions[0].ref], ["click", "e1"]);
});

test("older snapshots stay immutable for prefix caching until compaction, then shrink to a stub", async () => {
  const replies = [...Array.from({ length: 10 }, () => ({ tool_calls: [call("scroll", { direction: "down" })] })), { tool_calls: [call("done", { summary: "x" })] }];
  const { request, seen } = scripted(...replies);
  const step = make(request);
  const obs = (id) => observation([el("e1", "textbox", "Name", { value: "A" })], { observation_id: id, text: "A very long page text ".repeat(50) });
  let plan = await step(body(obs("o1")));
  const firstUserText = seen[0].messages[1].content;
  plan = await step(body(obs("o2"), { results: [{ index: 0, ok: true, command_id: plan.actions[0].command_id }] }));
  await step(body(obs("o3"), { results: [{ index: 0, ok: true, command_id: plan.actions[0].command_id }] }));
  // Within the cache window, turn 1's user message stays byte-identical for prefix caching.
  assert.equal(seen[1].look.history[0].text, firstUserText);
  assert.equal(seen[2].look.history[0].text, firstUserText);
  assert.match(seen[2].messages[1].content, /Page text unchanged; get_page_text retrieves it/, "the current snapshot explains the omitted text");
  // Once history exceeds MAX_HISTORY, older snapshots shrink to stubs.
  for (let i = 4; i <= 10; i++) plan = await step(body(obs(`o${i}`), { results: [{ index: 0, ok: true, command_id: plan.actions[0].command_id }] }));
  const users = seen.at(-1).look.history.filter((m) => m.role === "user");
  assert.ok(users.length >= 2);
  assert.ok(users[0].text.length < 200, `older snapshot not shrunk after compaction: ${users[0].text.length}`);
});

test("past 16 messages the oldest pair is dropped and the new first message loses its orphan results", async () => {
  const replies = Array.from({ length: 45 }, () => ({ tool_calls: [call("scroll", { direction: "down" })] }));
  const { request, seen } = scripted(...replies);
  const step = make(request);
  let plan = await step(body(observation([el("e1", "textbox", "Name")], { observation_id: "o0" })));
  for (let i = 1; i < 44; i++) plan = await step(body(observation([el("e1", "textbox", "Name")], { observation_id: `o${i}` }), { results: [{ index: 0, ok: true, command_id: plan.actions[0].command_id }] }));
  const { history } = seen.at(-1).look;
  assert.ok(history.length <= 16, `history grew to ${history.length}`);
  assert.equal(history[0].role, "user");
  assert.deepEqual(history[0].results ?? [], [], "the first message answers nothing that was dropped");
  const roles = history.map((m) => m.role);
  assert.ok(roles.every((role, i) => i === 0 || role !== roles[i - 1]), "roles alternate");
});

test("state is saved after every step and a fresh agent built from it carries on with the same history", async () => {
  const saved = [];
  const first = scripted({ tool_calls: [call("ask_user", { question: "Salary expectation?", ref: "e1" })] });
  const stepA = make(first.request, { onState: (state) => saved.push(state) });
  const obs = observation([el("e1", "textbox", "Salary")]);
  await stepA(body(obs));
  assert.ok(saved.length >= 1);
  const restored = JSON.parse(JSON.stringify(saved.at(-1)));
  const second = scripted({ tool_calls: [call("type_text", { ref: "e1", text: "90000" })] }, { tool_calls: [call("ask_user", { question: "salary expectation?", ref: "e1" })] });
  const stepB = make(second.request, { state: restored });
  await stepB(body(observation(obs.elements, { observation_id: "obs-2" }), { user_reply: "90000" }));
  const { history, results } = second.seen[0].look;
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant"]);
  assert.equal(results[0].id, history[1].calls[0].id);
  assert.match(results[0].content, /90000/);
});

test("fillOptional is read fresh in the snapshot every turn", async () => {
  let fill = true;
  const { request, seen } = scripted({ tool_calls: [call("done", { summary: "x" })] });
  const step = formAgent({}, profile, {}, request, undefined, true, undefined, { vision: false, get fillOptional() { return fill; } });
  fill = false;
  const plan = await step(body(observation([el("e1", "textbox", "Website", { required: false })])));
  assert.match(seen[0].messages[1].content, /Fill optional fields: OFF/);
  assert.equal(plan.status, "ready_for_review");
});

test("user_message keeps full write tools so the user can ask questions or request edits", async () => {
  const { request, seen } = scripted(
    { text: "The form asks for your name." },
    { text: "Updating your name.", tool_calls: [call("type_text", { ref: "e1", text: "Asha K" })] },
  );
  const step = make(request);
  const obs = observation([el("e1", "textbox", "Name", { value: "A" })]);
  const chat = await step(body(obs, { user_message: "What does this form ask?" }));
  assert.equal(seen[0].look.tool_names, undefined);
  assert.equal(chat.status, "ask_user");
  assert.equal(chat.question.kind, "click");
  assert.match(chat.message, /asks for your name/);
  const edit = await step(body(observation([el("e1", "textbox", "Name", { value: "" })]), { user_message: "Change my name to Asha K" }));
  assert.equal(seen[1].look.tool_names, undefined);
  assert.equal(edit.status, "continue");
  assert.equal(edit.actions[0].text, "Asha K");
});

test("command ids are unique across steps", async () => {
  const { request } = scripted({ tool_calls: [call("scroll", { direction: "down" })] }, { tool_calls: [call("scroll", { direction: "down" })] });
  const step = make(request);
  const a = await step(body(observation([el("e1", "textbox", "Name")])));
  const b = await step(body(observation([el("e1", "textbox", "Name")], { observation_id: "obs-2" }), { results: [{ index: 0, ok: true, command_id: a.actions[0].command_id }] }));
  assert.notEqual(a.actions[0].command_id, b.actions[0].command_id);
});

test("the system message tells the model to quote the field's own label when it asks", async () => {
  const { request, seen } = scripted({ tool_calls: [call("done", { summary: "x" })] });
  await make(request)(body(observation([el("e1", "textbox", "Name", { value: "A" })])));
  assert.match(seen[0].messages[0].content, /field's own label/i);
});

test("the system message asks for one question about each optional field the facts cannot fill, in page order", async () => {
  // Added 2026-11-18, found live: without this rule optional fields went unasked (Greenhouse optional 8 -> 3 of 10 against the old planner).
  // Changed 2026-11-18: optional questions keep their place in the page order instead of waiting until the required ones are done.
  const { request, seen } = scripted({ tool_calls: [call("done", { summary: "x" })] });
  await make(request)(body(observation([el("e1", "textbox", "Name", { value: "A" })])));
  const system = seen[0].messages[0].content;
  assert.match(system, /optional field[^.]*(?:ask|question)[^.]*once/i);
  assert.match(system, /top to bottom, in page order/i);
  assert.match(system, /separate tool calls in page order, including uploads/i);
  assert.doesNotMatch(system, /after the required/i);
  assert.doesNotMatch(system, /two plain sentences/i);
});

test("the completion prompt reports verified fields missing from the earlier chat summary", async () => {
  const completion = "I also filled the self-identification fields. Please review and submit.";
  const { request, seen } = scripted({ tool_calls: [call("done", { summary: completion })] });
  const result = await make(request)(body(observation([el("e1", "textbox", "Name", { value: "A" })])));
  const system = seen[0].messages[0].content;
  assert.match(system, /additional fields you verified you filled.*optional fields filled after an Auto mode rules pass/);
  assert.match(system, /Use field labels only.*Omit fields already reported, fields the user answered or edited, and unverified writes/);
  assert.equal(result.message, completion);
});

test("every snapshot shows the user's three switches as they are now", async () => {
  const switches = { fillOptional: true, allowDrafts: true, autoApply: false };
  const { request, seen } = scripted({ tool_calls: [call("scroll", { direction: "down" })] }, { tool_calls: [call("scroll", { direction: "down" })] });
  const step = formAgent({}, profile, {}, request, undefined, true, undefined, {
    vision: false, get fillOptional() { return switches.fillOptional; }, get allowDrafts() { return switches.allowDrafts; }, get autoApply() { return switches.autoApply; },
  });
  const first = await step(body(observation([el("e1", "textbox", "Name")])));
  assert.match(seen[0].messages[1].content, /Fill optional fields: ON.*Auto-draft open-ended answers: ON.*Auto submit: OFF/);
  Object.assign(switches, { fillOptional: false, allowDrafts: false, autoApply: true });
  await step(body(observation([el("e1", "textbox", "Name")], { observation_id: "obs-2" }), { results: [{ index: 0, ok: true, command_id: first.actions[0].command_id }] }));
  assert.match(seen[1].messages[1].content, /Fill optional fields: OFF.*Auto-draft open-ended answers: OFF.*Auto submit: ON/);
});

test("Auto-draft open-ended answers is read fresh in the snapshot and does not hard-block factual textarea writes", async () => {
  let drafts = true;
  const { request, seen } = scripted({ tool_calls: [call("type_text", { ref: "e1", text: "https://github.com/example" })] });
  const step = formAgent({}, profile, {}, request, undefined, true, undefined, { vision: false, get allowDrafts() { return drafts; } });
  drafts = false;
  const plan = await step(body(observation([el("e1", "textarea", "Github profile")])));
  assert.match(seen[0].messages[1].content, /Auto-draft open-ended answers: OFF/);
  assert.equal(plan.status, "continue");
  assert.equal(plan.actions[0].type, "type");
});

test("Draft it for me lets the agent write that one field with the switch off", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { question: "Why do you want this job?", ref: "e1", actions: ["draft"] })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "I like the product. I have built similar tools." })] });
  const step = make(request, { allowDrafts: false });
  const obs = observation([el("e1", "textarea", "Why do you want this job?")]);
  await step(body(obs));
  const plan = await step(body(obs, { user_reply: "Draft it for me" }));
  assert.equal(plan.status, "continue");
  assert.equal(plan.actions[0].type, "type");
  assert.match(seen[1].messages[1].content, /Draft it for me/);
});


test("optional dropdowns remain in the model attention checklist and are asked before completion", async () => {
  const { request, seen } = scripted({ tool_calls: [call("ask_user", { question: "How did you hear about us?", ref: "e1" })] });
  const plan = await make(request)(body(observation([el("e1", "combobox", "How did you hear about us?", { required: false })])));
  assert.equal(plan.status, "ask_user");
  assert.match(seen[0].messages.at(-1).content, /How did you hear about us/);
  assert.match(seen[0].messages[0].content, /every applicable enabled optional field must be answered or offered once/);
});

test("an available optional cover letter is offered to the model and can be uploaded", async () => {
  const { request, seen } = scripted({ tool_calls: [call("upload", { ref: "e1", file: "cover_letter" })] });
  const step = formAgent({}, profile, { cover_letter: "Synthetic test cover letter" }, request, undefined, true, undefined, { vision: false });
  const plan = await step(body(observation([el("e1", "file", "Cover letter", { required: false })])));
  assert.match(seen[0].messages.at(-1).content, /Cover letter/);
  assert.equal(plan.actions[0].type, "upload");
  assert.equal(plan.actions[0].file, "cover_letter");
});

test("done is refused until the missing required field has been addressed", async () => {
  const { request, seen } = scripted({ tool_calls: [call("done", { summary: "Done" })] }, { tool_calls: [call("ask_user", { question: "What is your country of residence?", ref: "e1" })] });
  const plan = await make(request)(body(observation([el("e1", "combobox", "Country of residence")])));
  assert.equal(plan.status, "ask_user");
  assert.match(seen[1].look.results[0].content, /Required fields are still unanswered/);
});

test("an application that used its token limit is handed to the user with a clear message, and the model is not called again", async () => {
  const { request, seen } = scripted();
  const step = make(request, { state: { tokens: 1_000_000 } });
  const plan = await step(body(observation([el("e1", "textbox", "First name")])));
  assert.equal(plan.status, "failed");
  assert.match(plan.message, /limit of about 1,000,000 input tokens/);
  assert.equal(seen.length, 0, "no model call is made past the limit");
});

test("every model call adds its input to the application's token count, history included", async () => {
  const saved = [];
  const { request } = scripted({ tool_calls: [call("type_text", { ref: "e1", text: "Asha" })] });
  const step = make(request, { onState: (state) => saved.push(state) });
  await step(body(observation([el("e1", "textbox", "First name")])));
  assert.ok(saved.at(-1).tokens > 100, "the system message and snapshot are counted");
});

test("an old tool result is shortened in the history when history crosses the compaction budget", async () => {
  const big = "x".repeat(28000);
  const { request, seen } = scripted(
    { tool_calls: [call("get_page_text")] },
    { tool_calls: [call("get_page_text")] },
    { tool_calls: [call("type_text", { ref: "e1", text: "Asha" })] },
    { tool_calls: [call("get_page_text")] },
    { tool_calls: [call("get_page_text")] },
    { tool_calls: [call("done", { summary: "all set" })] },
  );
  const step = make(request, { readPage: async () => big });
  const obs1 = observation([el("e1", "textbox", "First name")], { text: big });
  const first = await step(body(obs1));
  const obs2 = observation([el("e1", "textbox", "First name", { value: "Asha" })], { observation_id: "obs-2", url: "https://example.test/apply/2", text: "y".repeat(28000) });
  await step(body(obs2, { results: [{ index: 0, ok: true, command_id: first.actions?.[0]?.command_id, result: { verified: true, value_after: "Asha" } }] }));
  const sizes = seen.at(-1).look.history.flatMap((m) => (m.results ?? []).map((r) => r.content.length));
  assert.ok(sizes.length > 0 && sizes.every((n) => n < 1700), `older results are short, got ${sizes}`);
});

test("page messages that follow each other without a model answer in between do not stack whole snapshots", async () => {
  const old = observation([el("e1", "textbox", "OLD-SNAPSHOT-MARKER")]);
  const state = { messages: [{ role: "user", text: `Page: ${old.url}\nOLD-SNAPSHOT-MARKER ${"y".repeat(5000)}`, stub: "[Earlier snapshot: 1 elements; superseded by a later one.]", results: [] }] };
  const { request, seen } = scripted({ tool_calls: [call("type_text", { ref: "e2", text: "Asha" })] });
  const step = make(request, { state });
  await step(body(observation([el("e2", "textbox", "First name")], { observation_id: "obs-2" })));
  const sent = seen[0].messages[1].content;
  assert.ok(!sent.includes("OLD-SNAPSHOT-MARKER"), "the old snapshot is shrunk to its stub");
  assert.match(sent, /First name/);
});

test("fill_form selects popup textboxes and exposes their dropdown capability", async () => {
  const { request, seen } = scripted({ tool_calls: [call("fill_form", { fields: [{ ref: "e1", text: "India" }] })] });
  const plan = await make(request)(body(observation([el("e1", "textbox", "Country", { popup: true })])));
  assert.equal(plan.actions[0].type, "select");
  assert.match(seen[0].messages[1].content, /"popup":true/);
});

test("only unchanged verified filled controls disappear; changed and empty controls return", async () => {
  const { request, seen } = scripted(...Array.from({ length: 4 }, (_, i) => ({ tool_calls: [call(i ? "scroll" : "type_text", i ? { direction: "down" } : { ref: "e1", text: "Asha" })] })));
  const step = make(request);
  await step(body(observation([el("e1", "textbox", "First name")])));
  const filled = el("e1", "textbox", "First name", { value: "Asha" });
  await step(body(observation([filled]), { results: [{ index: 0, ok: true, result: { verified: true } }] }));
  assert.doesNotMatch(seen[1].messages[1].content, /"ref":"e1"/);
  await step(body(observation([{ ...filled, invalid: true }])));
  assert.match(seen[2].messages[1].content, /"ref":"e1"/);
  await step(body(observation([{ ...filled, value: "" }])));
  assert.match(seen[3].messages[1].content, /"ref":"e1"/);
});

test("trimmed history retains user answers and instructions in current context", async () => {
  const { request, seen } = scripted(...Array.from({ length: 12 }, () => ({ tool_calls: [call("scroll", { direction: "down" })] })));
  const step = make(request, { state: { answered: [{ key: "salary", answer: "120000" }], instructions: ["Keep the salary annual."] } });
  for (let i = 0; i < 12; i++) await step(body(observation([el("e1", "textbox", "Name")])));
  assert.ok(seen.at(-1).look.history.length <= 16);
  assert.match(seen.at(-1).messages[1].content, /120000/);
  assert.match(seen.at(-1).messages[1].content, /Keep the salary annual/);
});

test("field questions require a current ref; a bound skip settles the optional field", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { question: "Other details?" })] },
    { tool_calls: [call("ask_user", { question: "Other details?", ref: "e1" })] },
    { tool_calls: [call("done", { summary: "Ready for review." })] });
  const step = make(request);
  const obs = observation([el("e1", "textbox", "If other, specify", { required: false })]);
  assert.equal((await step(body(obs))).question.ref, "e1");
  assert.match(seen[1].look.results[0].content, /current field ref/);
  assert.equal((await step(body(obs, { skip_question: true }))).status, "ready_for_review");
});

test("completion attention disambiguates duplicate labels by ref", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("done", { summary: "Ready." })] },
    { tool_calls: [call("ask_user", { question: "Other details?", ref: "e2" })] });
  await make(request)(body(observation([el("e1", "textbox", "Other", { required: false }), el("e2", "textbox", "Other", { required: false })])));
  const result = seen[0].messages.at(-1).content;
  assert.match(result, /"ref":"e1"/); assert.match(result, /"ref":"e2"/);
});

test("delta omits unchanged settled choice siblings, but a cleared group returns with every option", async () => {
  const { request, seen } = scripted(...Array.from({ length: 3 }, () => ({ tool_calls: [call("scroll", { direction: "down" })] })));
  const step = make(request);
  const elements = [el("yes", "radio", "Yes", { group: "Available", checked: true }), el("no", "radio", "No", { group: "Available", checked: false }), el("open", "textbox", "Salary")];
  await step(body(observation(elements)));
  await step(body(observation(elements)));
  assert.doesNotMatch(seen[1].messages[1].content, /"ref":"(?:yes|no)"/);
  assert.match(seen[1].messages[1].content, /"ref":"open"/);
  await step(body(observation(elements.map((e) => e.ref === "yes" ? { ...e, checked: false } : e))));
  assert.match(seen[2].messages[1].content, /"ref":"yes"/);
  assert.match(seen[2].messages[1].content, /"ref":"no"/);
});

test("page text deltas survive restoration and reset on document changes", async () => {
  let state;
  const first = scripted({ tool_calls: [call("scroll", { direction: "down" })] });
  const obs = observation([el("e1", "textbox", "Name")], { text: "Unique application instructions" });
  await make(first.request, { onState: (s) => { state = s; } })(body(obs));
  const next = scripted(...Array.from({ length: 3 }, () => ({ tool_calls: [call("scroll", { direction: "down" })] })));
  const step = make(next.request, { state });
  await step(body(obs));
  assert.doesNotMatch(next.seen[0].messages[1].content, /Unique application instructions/);
  assert.match(next.seen[0].messages[1].content, /get_page_text/);
  await step(body({ ...obs, text: "Updated instructions" }));
  assert.match(next.seen[1].messages[1].content, /Updated instructions/);
  await step(body({ ...obs, document_id: "new-document" }));
  assert.match(next.seen[2].messages[1].content, /Unique application instructions/);
});

test("review returns unresolved tail fields first without truncating them behind filled fields", async () => {
  const { request, seen } = scripted({ tool_calls: [call("review")] }, { tool_calls: [call("ask_user", { ref: "tail", question: "Other details?" })] });
  const step = make(request);
  const elements = [...Array.from({ length: 40 }, (_, i) => el(`filled${i}`, "textbox", `Existing field ${i}`, { value: "Existing answer" })), el("tail", "textbox", "Other details", { required: false })];
  const obs = observation(elements);
  const plan = await step(body(obs));
  await step(body(obs, { results: [{ index: 0, ok: true, result: { field_count: 41, fields: elements } }] }));
  const result = seen[1].look.results[0].content;
  assert.match(result, /needs_attention/); assert.match(result, /"ref":"tail"/);
  assert.ok(result.length < 1000);
  assert.equal(plan.actions[0].type, "review");
});

test("snapshot dictionaries retain labels once and shrink repeated choice groups", async () => {
  const { request, seen } = scripted({ tool_calls: [call("scroll", { direction: "down" })] });
  const group = "A detailed question about this application ".repeat(7);
  await make(request)(body(observation(Array.from({ length: 10 }, (_, i) => el(`choice${i}`, "checkbox", `Option ${i}`, { group, section: group, checked: false })))));
  const snapshot = seen[0].messages[1].content;
  assert.equal(snapshot.split(group).length - 1, 1, "full group appears once; section is clipped independently");
  assert.match(snapshot, /Groups \(g\)/); assert.match(snapshot, /"g":"1"/);
  assert.equal(readSnapshot(snapshot).elements[0].group, group);
  assert.ok(snapshot.length < 2500);
});

test("unverified nonempty writes remain visible across unchanged observations", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("type_text", { ref: "e1", text: "Asha" })] },
    ...Array.from({ length: 2 }, () => ({ tool_calls: [call("scroll", { direction: "down" })] })));
  const step = make(request);
  await step(body(observation([el("e1", "textbox", "Name")])));
  const obs = observation([el("e1", "textbox", "Name", { value: "Unexpected partial answer" })]);
  await step(body(obs, { results: [{ index: 0, ok: true, result: { verified: false } }] }));
  await step(body(obs));
  assert.match(seen[2].messages[1].content, /"ref":"e1"/);
});

test("popup dropdown roles are stable without inventing missing selected values", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("select_option", { ref: "e1", text: "India" })] },
    ...Array.from({ length: 3 }, () => ({ tool_calls: [call("scroll", { direction: "down" })] })));
  const step = make(request);
  await step(body(observation([el("e1", "textbox", "Country", { popup: true })])));
  assert.match(seen[0].messages[1].content, /"role":"combobox"/);
  await step(body(observation([el("e1", "textbox", "Country", { popup: true, value: "India" })]), { results: [{ index: 0, ok: true, result: { verified: true } }] }));
  await step(body(observation([el("e1", "combobox", "Country", { value: "India" })])));
  assert.doesNotMatch(seen[2].messages[1].content, /"ref":"e1"/, "role flicker alone does not resend a settled dropdown");
  await step(body(observation([el("e1", "textbox", "Country", { popup: true })])));
  assert.match(seen[3].messages[1].content, /"ref":"e1"/);
  assert.doesNotMatch(seen[3].messages[1].content, /"value":"India"/);
});

test("delta keeps navigation discoverable and unanswered button-choice groups fully visible", async () => {
  const { request, seen } = scripted(...Array.from({ length: 2 }, () => ({ tool_calls: [call("scroll", { direction: "down" })] })));
  const step = make(request);
  const obs = observation([el("next", "button", "Continue"), el("yes", "button", "Yes", { group: "Relocate?", pressed: false }), el("no", "button", "No", { group: "Relocate?", pressed: false })]);
  await step(body(obs)); await step(body(obs));
  const snap = readSnapshot(seen[1].messages[1].content);
  assert.ok(snap.elements.some((e) => e.ref === "next" && e.name === "Continue"));
  assert.ok(snap.elements.some((e) => e.ref === "yes" && e.group === "Relocate?" && e.pressed === false));
  assert.ok(snap.elements.some((e) => e.ref === "no" && e.group === "Relocate?" && e.pressed === false));
});

test("model completion can leave optional follow-ups blank but cannot exclude required fields", async () => {
  const optional = scripted({ tool_calls: [call("done", { summary: "Review and submit." })] });
  assert.equal((await make(optional.request)(body(observation([el("e1", "textbox", "If yes, details", { required: false })])))).status, "ready_for_review");
  const required = scripted({ tool_calls: [call("done", { summary: "Review." })] }, { tool_calls: [call("ask_user", { ref: "e1", question: "What details are required?" })] });
  assert.equal((await make(required.request)(body(observation([el("e1", "textbox", "Details")])))).status, "ask_user");
  assert.match(required.seen[1].look.results[0].content, /Required fields/);
});

test("required conditional follow-ups must be resolved before later questions", async () => {
  const { request, seen } = scripted({ tool_calls: [call("ask_user", { ref: "e1", question: "What details should be entered?" })] });
  await make(request)(body(observation([el("e1", "textbox", "If yes, details")])));
  assert.match(seen[0].messages[0].content, /resolve it NOW before any later question/);
  assert.match(seen[0].messages[0].content, /Never defer a required conditional field until done/);
});

test("model-driven formatted writes report ok without is_error while staying visible for the model to check", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("type_text", { ref: "e1", text: "5550100199" })] },
    { tool_calls: [call("done", { summary: "Done." })] });
  const step = make(request);
  await step(body(observation([el("e1", "textbox", "Phone")])));
  const obs = observation([el("e1", "textbox", "Phone", { value: "(555) 010-0199" })]);
  await step(body(obs, { results: [{ index: 0, ok: true, result: { verified: false, changed: true } }] }));
  const result = seen[1].look.results[0];
  assert.equal(result.is_error, false);
  assert.match(result.content, /page formatted value; check/);
  assert.match(result.content, /\(555\) 010-0199/);
  assert.match(seen[1].messages[1].content, /"ref":"e1"/);
});

test("user_reply after a failed action (stuck blocker handoff) is delivered to the model with full write tools", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("type_text", { ref: "e1", text: "Trichy" })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "Tiruchirapalli" })] });
  const step = make(request);
  const obs = observation([el("e1", "textbox", "Current Location")]);
  await step(body(obs));
  const plan = await step(body(obs, {
    results: [{ index: 0, ok: false, detail: "The page did not show the requested value." }],
    user_reply: "why dont you try tiruchirapalli?",
  }));
  assert.equal(seen[1].look.tool_names, undefined);
  assert.match(seen[1].messages[1].content, /why dont you try tiruchirapalli\?/);
  assert.equal(plan.status, "continue");
  assert.equal(plan.actions[0].text, "Tiruchirapalli");
});

test("ask_user strips the skip (Leave it blank) button on required fields", async () => {
  const { request } = scripted({
    tool_calls: [call("ask_user", { question: "What should I enter for Current Company?", ref: "e1", actions: ["skip", "on_page"] })],
  });
  const plan = await make(request)(body(observation([el("e1", "textbox", "Current Company", { required: true })])));
  assert.equal(plan.status, "ask_user");
  assert.deepEqual(plan.question.actions, ["on_page"]);
});

test("model-driven type with picker_open or search_pending reports ok without is_error", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("type_text", { ref: "e1", text: "Trichy" })] },
    { tool_calls: [call("select_option", { ref: "e1", text: "Trichy, Tamil Nadu, India" })] },
    { message: "Done", tool_calls: [call("done", {})] });
  const step = make(request);
  const obs1 = observation([el("e1", "textbox", "Current Location")]);
  await step(body(obs1));
  const obs2 = observation([
    el("e1", "textbox", "Current Location", { popup: true, expanded: true, value: "Trichy" }),
    el("e2", "option", "Trichy, Tamil Nadu, India", { group: "Current Location" }),
  ]);
  const plan2 = await step(body(obs2, {
    results: [{ index: 0, ok: true, result: { ref: "e1", type: "type", requested: "Trichy", matched: "Trichy", verified: false, picker_open: true } }],
  }));
  const result = seen[1].look.results[0];
  assert.equal(result.is_error, false);
  assert.match(result.content, /suggestions list opened; pick an option/);
  assert.equal(plan2.status, "continue");
  assert.equal(plan2.actions[0].type, "select");
});

test("bare phone dial-code prefix (+91) is treated as empty for type_text, ask_user, and done", async () => {
  const tel = () => el("e1", "textbox", "Phone", { input_type: "tel", value: "+91", required: true });

  // 1. type_text is allowed instead of being refused as overwriting an existing answer
  const typed = scripted({ tool_calls: [call("type_text", { ref: "e1", text: "+91 6381868258" })] });
  const typePlan = await make(typed.request)(body(observation([tel()])));
  assert.equal(typePlan.status, "continue");
  assert.equal(typePlan.actions[0].type, "type");
  assert.equal(typePlan.actions[0].ref, "e1");

  // 2. done is refused while a required phone field only has "+91", and ask_user is allowed on it
  const blockedDone = scripted(
    { tool_calls: [call("done", { summary: "Done." })] },
    { tool_calls: [call("ask_user", { ref: "e1", question: "Please enter your phone number.", actions: ["on_page"] })] },
  );
  const askPlan = await make(blockedDone.request)(body(observation([tel()])));
  assert.equal(askPlan.status, "ask_user");
  assert.match(blockedDone.seen[1].look.results[0].content, /Required fields are still unanswered/);
});

test("ready_for_review unresolved entries preserve each field's required flag", async () => {
  const { request } = scripted({ tool_calls: [call("done", { summary: "Review and submit." })] });
  const obs = observation([
    el("e1", "textbox", "Name", { value: "Guna P", required: true }),
    el("e2", "textbox", "Referral", { value: "", required: false }),
    el("e3", "textbox", "Photograph", { value: "", required: false }),
  ]);
  const plan = await make(request)(body(obs));
  assert.equal(plan.status, "ready_for_review");
  assert.deepEqual(plan.unresolved, [
    { label: "Referral", required: false },
    { label: "Photograph", required: false },
  ]);
});

test("a hand-back lists the fields still open, so the person and the Applications page see what is left", async () => {
  const { request } = scripted({ text: "" }, { text: "" }, { text: "" });
  const obs = observation([
    el("e1", "textbox", "Name", { value: "Asha Kumar", required: true }),
    el("e2", "textbox", "Current employer", { value: "", required: true }),
    el("e3", "textbox", "Referral", { value: "", required: false }),
  ]);
  const plan = await make(request)(body(obs));
  assert.equal(plan.status, "ask_user");
  assert.equal(plan.question.kind, "blocker");
  assert.deepEqual(plan.unresolved, [
    { label: "Current employer", required: true },
    { label: "Referral", required: false },
  ]);
});

test("a field question lists every field still open, with its options, so a run can ask them together", async () => {
  const { request } = scripted({ tool_calls: [call("ask_user", { question: "Are you at least 18 years of age?", ref: "e2" })] });
  const obs = observation([
    el("e1", "textbox", "Name", { value: "Asha Kumar" }),
    el("e2", "radio", "Yes", { group: "Are you at least 18 years of age?" }),
    el("e3", "radio", "No", { group: "Are you at least 18 years of age?" }),
    el("e4", "combobox", "Country", { options: ["India", "Germany"] }),
    el("e5", "textbox", "Referral", { required: false }),
  ]);
  const plan = await make(request)(body(obs));
  assert.equal(plan.status, "ask_user");
  assert.equal(plan.question.ref, "e2");
  assert.deepEqual(plan.unresolved.map(({ label, required, options }) => ({ label, required, options })), [
    { label: "Are you at least 18 years of age?", required: true, options: ["Yes", "No"] },
    { label: "Country", required: true, options: ["India", "Germany"] },
    { label: "Referral", required: false, options: undefined },
  ]);
  assert.ok(plan.unresolved.every((f) => f.ref));
});

test("posting instructions passed in ask_user.notes go with the other open fields", async () => {
  const { request } = scripted({ tool_calls: [call("ask_user", {
    question: "What is your notice period?", ref: "e1",
    notes: [{ ref: "e2", note: 'Start with "I build for crypto"' }, { ref: "zz", note: "unknown ref" }, { ref: "e3", note: "" }],
  })] });
  const obs = observation([
    el("e1", "textbox", "Notice period"),
    el("e2", "textarea", "Why Coinbase?"),
    el("e3", "textbox", "City"),
  ]);
  const plan = await make(request)(body(obs));
  assert.equal(plan.status, "ask_user");
  assert.deepEqual(plan.unresolved.filter((f) => f.ref !== "e1").map(({ label, note }) => ({ label, note })), [
    { label: "Why Coinbase?", note: 'Start with "I build for crypto"' },
    { label: "City", note: undefined },
  ]);
  assert.equal(plan.question.notes, undefined); // kept off the question the panel shows
});

test("with Fill optional fields off, a field question lists only the required fields still open", async () => {
  const { request } = scripted({ tool_calls: [call("ask_user", { question: "Are you at least 18 years of age?", ref: "e2" })] });
  const obs = observation([
    el("e1", "textbox", "Name", { value: "Asha Kumar" }),
    el("e2", "radio", "Yes", { group: "Are you at least 18 years of age?" }),
    el("e3", "radio", "No", { group: "Are you at least 18 years of age?" }),
    el("e4", "textbox", "Notice period"),
    el("e5", "textbox", "Referral", { required: false }),
  ]);
  const plan = await make(request, { fillOptional: false })(body(obs));
  assert.equal(plan.status, "ask_user");
  assert.deepEqual(plan.unresolved.map(({ label, required }) => ({ label, required })), [
    { label: "Are you at least 18 years of age?", required: true },
    { label: "Notice period", required: true },
  ]);
});

test("done may leave a required field the user declined after being asked", async () => {
  const { request } = scripted(
    { tool_calls: [call("ask_user", { question: "Who is your current employer?", ref: "e1" })] },
    { tool_calls: [call("done", { summary: "Please answer the current employer question on the page.", declined: ["e1"] })] },
  );
  const step = make(request);
  const obs = observation([el("e1", "textbox", "Current employer")]);
  await step(body(obs));
  const plan = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { user_reply: "Please skip this question and move on." }));
  assert.equal(plan.status, "ready_for_review");
  assert.deepEqual(plan.unresolved, [{ label: "Current employer", required: true }]);
});

test("a required checkbox group the user declined is settled as one question, whichever option the question was asked on", async () => {
  const q = "Have you ever been previously employed by Example Co?";
  const { request } = scripted(
    { tool_calls: [call("ask_user", { question: q, ref: "e1" })] },
    { tool_calls: [call("done", { summary: "Please answer the previous employment question on the page.", declined: ["e1"] })] },
  );
  const step = make(request);
  const obs = observation([el("e1", "checkbox", "No", { group: q, checked: false }), el("e2", "checkbox", "Yes - Intern", { group: q, checked: false }), el("e3", "checkbox", "Yes - Full Time Employment", { group: q, checked: false })]);
  await step(body(obs));
  const plan = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { user_reply: "Please skip this question and move on." }));
  assert.equal(plan.status, "ready_for_review");
});

test("after a select that matched no suggestion leaves its search text, picking the shown suggestion is not refused as an overwrite", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("select_option", { ref: "e1", text: "Austin, Texas, United States" })] },
    { tool_calls: [call("select_option", { ref: "e1", text: "Austin, TX, USA" })] },
    { tool_calls: [call("done", { summary: "Ready for review." })] },
  );
  const step = make(request);
  const first = await step(body(observation([el("e1", "textbox", "Current location")])));
  const id = first.actions[0].command_id ?? first.actions[0].id;
  const left = observation([el("e1", "textbox", "Current location", { value: "Austin, Texas, United States" })], { observation_id: "obs-2" });
  const second = await step(body(left, { results: [{ index: 0, command_id: id, ok: false, detail: 'No option matches "Austin, Texas, United States". Options shown: Austin, TX, USA' }] }));
  assert.equal(second.status, "continue", JSON.stringify(seen.at(-1)?.look?.results));
  assert.equal(second.actions[0].type, "select");
  assert.equal(second.actions[0].text, "Austin, TX, USA");
});

test("after one skip, done refused for a second unasked field says to ask for it with ask_user, not in text", async () => {
  // An in-app batch skips two required questions; the agent only hears about the one it asked. The other is
  // delivered when it asks, so the refusal has to send it to ask_user: a text-only reply pauses the run.
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { question: "Do you consent to AI evaluation?", ref: "e1" })] },
    { tool_calls: [call("done", { summary: "Please answer both questions on the page.", declined: ["e1", "e2"] })] },
    { tool_calls: [call("ask_user", { question: "Do you require sponsorship?", ref: "e2" })] },
    { tool_calls: [call("done", { summary: "Please answer both questions on the page." })] },
  );
  const step = make(request);
  const obs = observation([el("e1", "textbox", "AI consent"), el("e2", "textbox", "Sponsorship")]);
  await step(body(obs));
  const second = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { skip_question: true }));
  const refusal = seen[2].look.results.at(-1).content;
  assert.match(refusal, /Required fields are still unanswered.*Sponsorship/);
  assert.doesNotMatch(refusal, /AI consent/, "the skipped field is settled");
  assert.match(refusal, /not been asked about.*Sponsorship.*call ask_user now/s);
  assert.match(refusal, /text-only reply pauses the run/);
  assert.equal(second.status, "ask_user");
  assert.equal(second.question.ref, "e2");
  const last = await step(body(observation(obs.elements, { observation_id: "obs-3" }), { skip_question: true }));
  assert.equal(last.status, "ready_for_review");
  assert.deepEqual(last.unresolved.map((u) => u.label), ["AI consent", "Sponsorship"]);
});

test("done cannot leave a required field the user was never asked about", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("done", { summary: "Please answer it on the page.", declined: ["e1"] })] },
    { tool_calls: [call("ask_user", { question: "Who is your current employer?", ref: "e1" })] },
  );
  const plan = await make(request)(body(observation([el("e1", "textbox", "Current employer")])));
  assert.match(seen[1].look.results[0].content, /Required fields are still unanswered.*Current employer/);
  assert.equal(plan.status, "ask_user");
});

test("a declined required field still counts as asked when the page renumbered its ref before the reply", async () => {
  const { request } = scripted(
    { tool_calls: [call("ask_user", { question: "Who is your current employer?", ref: "e1" })] },
    { tool_calls: [call("done", { summary: "Please answer the current employer question on the page.", declined: ["e7"] })] },
  );
  const step = make(request);
  await step(body(observation([el("e1", "textbox", "Current employer")])));
  const moved = observation([el("e6", "textbox", "Notice period", { required: false }), el("e7", "textbox", "Current employer")], { observation_id: "obs-2" });
  const plan = await step(body(moved, { user_reply: "Please skip this question and move on." }));
  assert.equal(plan.status, "ready_for_review");
  assert.deepEqual(plan.unresolved.filter((f) => f.required), [{ label: "Current employer", required: true }]);
});

test("the user can be asked again when the page rejects the answer they gave, and the field can be handed over", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { question: "What mobile number should I use?", ref: "e1" })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "12345" })] },
    { tool_calls: [call("ask_user", { question: "The page rejected 12345. What other number can I use?", ref: "e1" })] },
    { tool_calls: [call("done", { summary: "Please correct Mobile on the page." })] },
    { tool_calls: [call("done", { summary: "Please correct Mobile on the page.", declined: ["e1"] })] },
  );
  const step = make(request);
  await step(body(observation([el("e1", "textbox", "Mobile")])));
  const write = await step(body(observation([el("e1", "textbox", "Mobile")], { observation_id: "obs-2" }), { user_reply: "12345" }));
  assert.equal(write.status, "continue");
  const rejected = (id) => observation([el("e1", "textbox", "Mobile", { value: "12345", invalid: true, error: "Please enter a valid Mobile." })], { observation_id: id });
  const again = await step(body(rejected("obs-3")));
  assert.equal(again.status, "ask_user");
  assert.match(again.question.text, /other number/);
  const plan = await step(body(rejected("obs-4"), { user_reply: "That is my only number." }));
  assert.equal(plan.status, "ready_for_review");
  assert.match(seen.at(-1).look.results[0].content, /page still rejects the user's answer.*declined/);
  assert.deepEqual(plan.unresolved.filter((f) => f.required).map((f) => f.label), ["Mobile"]);
});

test("a replacement for a rejected value is asked for once: if that is rejected too, the field goes to the user", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { question: "The page rejected your saved number. What number should I use?", ref: "e1" })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "12345" })] },
    { tool_calls: [call("ask_user", { question: "Still rejected. Any other number?", ref: "e1" })] },
    { tool_calls: [call("done", { summary: "Please correct Mobile on the page.", declined: ["e1"] })] },
  );
  const step = make(request);
  const rejected = (id, value) => observation([el("e1", "textbox", "Mobile", { value, invalid: true, error: "Please enter a valid Mobile." })], { observation_id: id });
  await step(body(rejected("obs-1", "555")));
  await step(body(rejected("obs-2", "555"), { user_reply: "12345" }));
  const plan = await step(body(rejected("obs-3", "12345")));
  assert.match(seen.at(-1).look.results[0].content, /rejects the replacement the user gave.*declined/);
  assert.equal(plan.status, "ready_for_review");
  assert.deepEqual(plan.unresolved.filter((f) => f.required).map((f) => f.label), ["Mobile"]);
});

test("a required field the user left blank on the page can be asked about, and their answer typed", async () => {
  const { request } = scripted(
    { tool_calls: [call("ask_user", { question: "Which skills should I add?", ref: "e1" })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "Python" })] },
  );
  const step = make(request);
  const blank = (id) => observation([el("e1", "textbox", "Skill Set", { user_edited: true })], { observation_id: id });
  assert.equal((await step(body(blank("obs-1")))).status, "ask_user");
  const plan = await step(body(blank("obs-2"), { user_reply: "Python" }));
  assert.equal(plan.status, "continue");
  assert.equal(plan.actions[0].text, "Python");
});

test("an answer the page does not take leaves the field blank: the agent may ask once for another, then the field is the user's", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { question: "What is your earliest start date?", ref: "e1" })] },
    { tool_calls: [call("ask_user", { question: "Which calendar date?", ref: "e1" })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "30 days" })] },
    { tool_calls: [call("ask_user", { question: "The field needs a calendar date. Which one?", ref: "e1" })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "in a month" })] },
    { tool_calls: [call("ask_user", { question: "Any other date?", ref: "e1" })] },
    { tool_calls: [call("done", { summary: "Please set the start date on the page.", declined: ["e1"] })] },
  );
  const step = make(request);
  const blank = (id) => observation([el("e1", "textbox", "Earliest start date")], { observation_id: id });
  const failed = (plan) => ({ results: [{ index: 0, ok: false, command_id: plan.actions[0].command_id, detail: "That isn't a valid date.", result: { value_after: "" } }] });
  await step(body(blank("obs-1")));
  const first = await step(body(blank("obs-2"), { user_reply: "30 days" }));
  assert.match(seen[2].look.results[0].content, /already answered this: "30 days".*may ask once/, "the answer is tried on the page before another is asked for");
  assert.equal(first.actions[0].text, "30 days");
  const again = await step(body(blank("obs-3"), failed(first)));
  assert.equal(again.status, "ask_user");
  assert.match(again.question.text, /calendar date/);
  const second = await step(body(blank("obs-4"), { user_reply: "in a month" }));
  assert.equal(second.actions[0].text, "in a month");
  const plan = await step(body(blank("obs-5"), failed(second)));
  assert.match(seen.at(-1).look.results[0].content, /rejects the replacement the user gave.*declined/);
  assert.equal(plan.status, "ready_for_review");
  assert.deepEqual(plan.unresolved.filter((f) => f.required).map((f) => f.label), ["Earliest start date"]);
});

test("text the page accepted and later dropped is reported once, with how to add several items", async () => {
  const wait = { tool_calls: [call("wait", { ms: 0 })] };
  const { request, seen } = scripted({ tool_calls: [call("type_text", { ref: "e1", text: "Python, Docker" })] }, wait, wait, wait);
  const step = make(request);
  const obs = (id, value = "") => observation([el("e1", "textbox", "Skill Set", { value })], { observation_id: id });
  const latest = () => seen.at(-1).messages.at(-1).content;
  const first = await step(body(obs("obs-1")));
  await step(body(obs("obs-2", "Python, Docker"), { results: [{ index: 0, ok: true, command_id: first.actions[0].command_id, result: { verified: true, value_after: "Python, Docker" } }] }));
  assert.doesNotMatch(latest(), /did not keep the text/);
  await step(body(obs("obs-3")));
  assert.match(latest(), /did not keep the text.*Skill Set.*select_option.*one item per call/s);
  await step(body(obs("obs-4")));
  assert.doesNotMatch(latest(), /did not keep the text/);
});

test("a picked option that the page loses is not reported as typed text", async () => {
  const wait = { tool_calls: [call("wait", { ms: 0 })] };
  const { request, seen } = scripted({ tool_calls: [call("select_option", { ref: "e1", text: "Austin, Texas" })] }, wait, wait);
  const step = make(request);
  const obs = (id, value = "") => observation([el("e1", "combobox", "Your Location", { value, popup: true })], { observation_id: id });
  const first = await step(body(obs("obs-1")));
  await step(body(obs("obs-2", "Austin, Texas"), { results: [{ index: 0, ok: true, command_id: first.actions[0].command_id, result: { verified: true, value_after: "Austin, Texas" } }] }));
  await step(body(obs("obs-3")));
  const latest = seen.at(-1).messages.at(-1).content;
  assert.doesNotMatch(latest, /did not keep the text/);
  assert.match(latest, /Your Location/, "it is open again, so the agent can pick it again");
});

test("a value the agent already filled and the page lost is put back, not asked for; asked only when it is lost again", async () => {
  const pick = { tool_calls: [call("select_option", { ref: "e1", text: "Austin, Texas" })] };
  const ask = (question) => ({ tool_calls: [call("ask_user", { question, ref: "e1" })] });
  const { request, seen } = scripted(pick, { tool_calls: [call("done", { summary: "ready" })] }, ask("What should I select for Your Location?"), pick, ask("Your Location was lost again. Which one?"));
  const step = make(request);
  // Reopened: a new document at the same address, so the earlier pick is gone.
  const obs = (id, doc) => observation([el("e1", "combobox", "Your Location", { popup: true })], { observation_id: id, document_id: doc });
  const kept = (id, doc) => observation([el("e1", "combobox", "Your Location", { popup: true, value: "Austin, Texas" })], { observation_id: id, document_id: doc });
  const ok = (plan) => ({ results: [{ index: 0, ok: true, command_id: plan.actions[0].command_id, result: { verified: true, value_after: "Austin, Texas" } }] });
  const first = await step(body(obs("obs-1", "d1")));
  await step(body(kept("obs-2", "d1"), ok(first))); // done is accepted here: the form shows the pick
  const again = await step(body(obs("obs-3", "d2")));
  assert.match(seen.at(-1).look.results[0].content, /You filled this earlier with "Austin, Texas".*Fill it again/);
  assert.equal(again.actions[0].text, "Austin, Texas");
  const plan = await step(body(obs("obs-4", "d3"), ok(again)));
  assert.equal(plan.status, "ask_user", "lost a second time: now the person is asked");
});

test("done names the value of a field that was filled earlier and is blank again", async () => {
  const pick = { tool_calls: [call("select_option", { ref: "e1", text: "Austin, Texas" })] };
  const { request, seen } = scripted(pick, { tool_calls: [call("done", { summary: "ready" })] }, pick);
  const step = make(request);
  const obs = (id, doc) => observation([el("e1", "combobox", "Your Location", { popup: true })], { observation_id: id, document_id: doc });
  const first = await step(body(obs("obs-1", "d1")));
  await step(body(obs("obs-2", "d2"), { results: [{ index: 0, ok: true, command_id: first.actions[0].command_id, result: { verified: true, value_after: "Austin, Texas" } }] }));
  assert.match(seen.at(-1).look.results[0].content, /filled earlier.*Your Location.*Austin, Texas.*Fill them again/s);
});

test("text lost because the page was loaded again is not reported as a box that keeps only picks", async () => {
  const wait = { tool_calls: [call("wait", { ms: 0 })] };
  const { request, seen } = scripted({ tool_calls: [call("type_text", { ref: "e1", text: "Asha" })] }, wait, wait);
  const step = make(request);
  const obs = (id, doc, value = "") => observation([el("e1", "textbox", "First name", { value })], { observation_id: id, document_id: doc });
  const first = await step(body(obs("obs-1", "d1")));
  await step(body(obs("obs-2", "d1", "Asha"), { results: [{ index: 0, ok: true, command_id: first.actions[0].command_id, result: { verified: true, value_after: "Asha" } }] }));
  await step(body(obs("obs-3", "d2")));
  assert.doesNotMatch(seen.at(-1).messages.at(-1).content, /did not keep the text/);
});

test("a reply that is one of the field's own options is presented as an answer, even when it reads like declining", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { question: "Veteran status?", ref: "e1" })] },
    { tool_calls: [call("select_option", { ref: "e1", text: "I don't wish to answer" })] },
  );
  const step = make(request);
  const obs = (id) => observation([el("e1", "select", "Veteran Status", { required: false, options: ["I am a veteran", "I don't wish to answer"] })], { observation_id: id });
  await step(body(obs("obs-1")));
  const plan = await step(body(obs("obs-2"), { user_reply: "I don't wish to answer" }));
  assert.match(seen.at(-1).look.results[0].content, /one of the field's own options is an answer/);
  assert.equal(plan.actions[0].text, "I don't wish to answer");
});

test("an answer the page accepts is not asked for again", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { question: "What mobile number should I use?", ref: "e1" })] },
    { tool_calls: [call("ask_user", { question: "Which number, again?", ref: "e1" })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "12345" })] },
  );
  const step = make(request);
  await step(body(observation([el("e1", "textbox", "Mobile")])));
  await step(body(observation([el("e1", "textbox", "Mobile")], { observation_id: "obs-2" }), { user_reply: "12345" }));
  assert.match(seen.at(-1).look.results[0].content, /already answered this/);
});

test("a declined required radio group counts as asked whichever option the question pointed at", async () => {
  const { request } = scripted(
    { tool_calls: [call("ask_user", { question: "Do you require sponsorship?", ref: "e2" })] },
    { tool_calls: [call("done", { summary: "Please answer the sponsorship question on the page.", declined: ["e1"] })] },
  );
  const step = make(request);
  const obs = observation([el("e1", "radio", "Yes", { group: "Do you require sponsorship?" }), el("e2", "radio", "No", { group: "Do you require sponsorship?" })]);
  await step(body(obs));
  const plan = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { user_reply: "Please skip this question and move on." }));
  assert.equal(plan.status, "ready_for_review");
});

test("the agent is told to finish only on the form's last step", async () => {
  const { request, seen } = scripted({ tool_calls: [call("done", { summary: "ready" })] });
  await make(request)(body(observation([el("e1", "textbox", "Name", { value: "Asha" })])));
  assert.match(seen[0].messages[0].content, /done belongs on the last one/);
  assert.match(seen[0].messages[0].content, /Call done earlier only when a required field left for the user keeps the form from moving on/);
});

test("system prompt tells the agent to include all earlier silent first-pass writes in its fill summary", async () => {
  const { request, seen } = scripted({ tool_calls: [call("done", { summary: "Done." })] });
  await make(request)(body(observation([el("e1", "textbox", "First name", { value: "Guna" })])));
  const system = seen[0].messages[0].content;
  assert.match(system, /across ALL first-pass write turns on this step/);
  assert.match(system, /including every field from earlier silent turns, not just the final turn's write/);
});

test("ask_user strips field action buttons (on_page/draft/skip) when ref is a navigation button, not a form field", async () => {
  const { request } = scripted({
    tool_calls: [call("ask_user", { ref: "e1", question: 'Please open the application form using "Apply now," then continue here.', actions: ["on_page", "draft", "skip"] })],
  });
  const plan = await make(request)(body(observation([el("e1", "button", "Apply now")])));
  assert.equal(plan.status, "ask_user");
  assert.deepEqual(plan.question.actions, []);
});

// Added 2026-11-30. A login/OTP popup with one email box is not the application: the agent hands it to the user instead of done.
test("sign_in_required hands the page to the user as a sign-in blocker, never ready for review", async () => {
  const { request, seen } = scripted({ tool_calls: [call("sign_in_required", { reason: "This page asks you to log in with a one-time code first." })] }, { tool_calls: [call("type_text", { ref: "e1", text: "Asha" })] });
  const step = make(request);
  const plan = await step(body(observation([el("e1", "textbox", "Email or Mobile Number"), el("b1", "button", "Get OTP", { required: undefined })], { text: "Login here" })));
  assert.equal(plan.status, "ask_user");
  assert.equal(plan.question.kind, "blocker");
  assert.match(plan.question.text, /^Sign-in required/, "the runner reads this wording as needs_login");
  assert.match(plan.message, /one-time code/);
  await step(body(observation([el("e1", "textbox", "First name")], { observation_id: "obs-2" })));
  assert.match(seen[1].look.results[0].content, /Continue without answering|Look at the page again/i, "after Continue the model looks at the page again");
});

test("conversational user_reply while a question is pending does not lock the field so it can be asked again", async () => {
  const { request } = scripted(
    { tool_calls: [call("ask_user", { ref: "e1", question: "Where can we see your work? Share a GitHub or demo link." })] },
    { text: "The employer is asking for a link to a project or GitHub repo you built." },
    { tool_calls: [call("ask_user", { ref: "e1", question: "Where can we see your work? Share a GitHub or demo link." })] },
  );
  const step = make(request);
  const obs = observation([el("e1", "textbox", "Where can we see your work?")]);
  const first = await step(body(obs));
  assert.equal(first.status, "ask_user");
  const clarified = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { user_reply: "sorry what?" }));
  assert.equal(clarified.status, "ask_user");
  assert.equal(clarified.question.kind, "click");
  const reasked = await step(body(observation(obs.elements, { observation_id: "obs-3" }), { user_message: "okay ask me again" }));
  assert.equal(reasked.status, "ask_user");
  assert.equal(reasked.question.kind, "question");
  assert.equal(reasked.question.ref, "e1");
});

test("user_reply asking to edit a different field does not record an answer on the pending field", async () => {
  const { request } = scripted(
    { tool_calls: [call("ask_user", { ref: "e1", question: "Would you like to add a Cover Letter?", actions: ["skip", "on_page"] })] },
    { tool_calls: [call("type_text", { ref: "e2", text: "26000" })] },
    { tool_calls: [call("ask_user", { ref: "e1", question: "Would you like to add a Cover Letter?", actions: ["skip", "on_page"] })] },
  );
  const step = make(request);
  const obs = observation([
    el("e1", "file", "Cover Letter (File Upload)", { required: false }),
    el("e2", "textbox", "Desired Annual Pay (in USD)", { value: "" }),
  ]);
  await step(body(obs));
  const edited = await step(body(observation(obs.elements, { observation_id: "obs-2" }), { user_reply: "set desired annual pay to 26000" }));
  assert.equal(edited.status, "continue");
  assert.deepEqual(edited.actions.map((a) => [a.type, a.ref, a.text]), [["type", "e2", "26000"]]);
  const id = edited.actions[0].command_id ?? edited.actions[0].id;
  const nextObs = observation([
    el("e1", "file", "Cover Letter (File Upload)", { required: false }),
    el("e2", "textbox", "Desired Annual Pay (in USD)", { value: "26000" }),
  ], { observation_id: "obs-3" });
  const reasked = await step(body(nextObs, { results: [{ index: 0, command_id: id, ok: true, result: { verified: true, value_after: "26000" } }] }));
  assert.equal(reasked.status, "ask_user");
  assert.equal(reasked.question.ref, "e1");
});

test("already_applied ends the run with status already_applied and preserves its reason", async () => {
  const { request } = scripted({
    tool_calls: [{ name: "already_applied", arguments: { reason: "The site confirms you have already applied to this role." } }],
  });
  const step = make(request);
  const plan = await step(body(observation([], { text: "You have already applied to this position." })));
  assert.equal(plan.status, "already_applied");
  assert.equal(plan.message, "The site confirms you have already applied to this role.");
});

test("ask_user preserves optional choices array and deliver records formatted writes and uploads in filled", async () => {
  const { request } = scripted({
    tool_calls: [{ name: "ask_user", arguments: { ref: "e1", question: "Comfort level?", choices: ["Not comfortable", "Expert", "Expert"], notes: [] } }],
  });
  const step = make(request);
  const obs = observation([
    { ref: "e1", role: "textbox", name: "Comfort level", required: true, value: "" },
    { ref: "e2", role: "textbox", name: "Expected CTC", required: true, value: "" },
    { ref: "e3", role: "file", name: "Resume", required: true, value: "" },
  ]);
  const asked = await step(body(obs));
  assert.equal(asked.status, "ask_user");
  assert.deepEqual(asked.question.choices, ["Not comfortable", "Expert"]);

  const { request: req2 } = scripted(
    { tool_calls: [
      { name: "type_text", arguments: { ref: "e2", text: "2200000" } },
      { name: "upload", arguments: { ref: "e3", file: "resume" } },
    ] },
    { tool_calls: [{ name: "done", arguments: { summary: "Done." } }] },
  );
  const step2 = formAgent({}, { ...profile, has_resume_file: true, resume_url: "/api/resume" }, { title: "Engineer", company_name: "Acme", location: "Berlin", description: "Build things." }, req2, undefined, true, undefined, { vision: false });
  const obs2 = observation([
    { ref: "e2", role: "textbox", name: "Expected CTC", required: true, value: "" },
    { ref: "e3", role: "file", name: "Resume", required: true, value: "" },
  ]);
  const act = await step2(body(obs2));
  const after = observation([
    { ref: "e2", role: "textbox", name: "Expected CTC", required: true, value: "22,00,000" },
    { ref: "e3", role: "file", name: "Resume", required: true, value: "resume.pdf" },
  ], { observation_id: "obs-2" });
  const done = await step2(body(after, {
    results: [
      { index: 0, command_id: act.actions[0].command_id, ok: true, result: { verified: false, changed: true, committed: "22,00,000" } },
      { index: 1, command_id: act.actions[1].command_id, ok: true, result: { value: "resume.pdf" } },
    ],
  }));
  assert.deepEqual(done.filled.map((f) => [f.label, f.value]).sort(), [
    ["Expected CTC", "22,00,000"],
    ["Resume", "resume.pdf"],
  ]);
});

test("after user_reply, agent may combine a plain write with ask_user for the next independent field and recover on ask_deferred", async () => {
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { ref: "e1", question: "Expected salary?" })] },
    { tool_calls: [
      call("type_text", { ref: "e1", text: "90000" }),
      call("ask_user", { ref: "e2", question: "Notice period?" }),
    ] },
    { tool_calls: [call("type_text", { ref: "e2", text: "2 weeks" })] },
  );
  const step = make(request);
  const obs1 = observation([
    el("e1", "textbox", "Expected salary"),
    el("e2", "textbox", "Notice period"),
  ]);
  const first = await step(body(obs1));
  assert.equal(first.status, "ask_user");
  const combined = await step(body(obs1, { user_reply: "90000" }));
  assert.equal(combined.status, "ask_user");
  assert.equal(combined.actions.length, 1);
  assert.equal(combined.actions[0].type, "type");
  assert.equal(combined.actions[0].ref, "e1");
  assert.equal(combined.question.ref, "e2");

  const obs2 = observation([
    el("e1", "textbox", "Expected salary", { value: "90000" }),
    el("e2", "textbox", "Notice period"),
  ], { observation_id: "obs-2" });
  const done = await step(body(obs2, {
    user_reply: "2 weeks",
    results: [{ index: 0, command_id: combined.actions[0].command_id, ok: true, result: { verified: true, committed: "90000" } }],
  }));
  assert.equal(done.filled.some((f) => f.label === "Expected salary" && f.value === "90000"), true);
  assert.ok(seen.length >= 3);

  // When ask_deferred is true, the question is not counted as asked and can be asked again.
  const { request: reqDef } = scripted(
    { tool_calls: [call("ask_user", { ref: "e1", question: "Expected salary?" })] },
    { tool_calls: [
      call("type_text", { ref: "e1", text: "90000" }),
      call("ask_user", { ref: "e2", question: "Notice period?" }),
    ] },
    { tool_calls: [call("ask_user", { ref: "e2", question: "Notice period?" })] },
  );
  const stepDef = make(reqDef);
  await stepDef(body(obs1));
  const c2 = await stepDef(body(obs1, { user_reply: "90000" }));
  const reasked = await stepDef(body(obs1, {
    ask_deferred: true,
    results: [{ index: 0, command_id: c2.actions[0].command_id, ok: false, detail: "Rejected" }],
  }));
  assert.equal(reasked.status, "ask_user");
  assert.equal(reasked.question.ref, "e2");
});

test("without user_reply, ask_user after actions is still deferred in the same turn", async () => {
  const { request } = scripted(
    { tool_calls: [
      call("type_text", { ref: "e1", text: "Ada" }),
      call("ask_user", { ref: "e2", question: "Notice period?" }),
    ] },
  );
  const step = make(request);
  const obs = observation([
    el("e1", "textbox", "First name"),
    el("e2", "textbox", "Notice period"),
  ]);
  const res = await step(body(obs));
  assert.equal(res.status, "continue");
  assert.equal(res.question, null);
});

test("a queued batch answer whose prompt lacked an instruction tells the model what was shown and allows one re-ask", async () => {
  const questionWithInstruction = 'Why Hugging Face? Start your answer with "GPU-poor and proud 🤗".';
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { ref: "e1", question: questionWithInstruction })] },
    // After seeing that the user only saw "Why Hugging Face", the model re-asks with the instruction.
    { tool_calls: [call("ask_user", { ref: "e1", question: questionWithInstruction })] },
    // After the user replies directly, a 3rd ask is refused and the model writes the updated answer.
    { tool_calls: [call("ask_user", { ref: "e1", question: questionWithInstruction })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "GPU-poor and proud 🤗 I love open-source ML." })] },
  );
  const step = make(request);
  const obs = observation([el("e1", "textarea", "Why Hugging Face")]);

  const first = await step(body(obs));
  assert.equal(first.status, "ask_user");
  assert.equal(first.question.ref, "e1");

  // Delivered from QuestionQueue: user only saw the bare label without the instruction.
  const reasked = await step(body(observation(obs.elements, { observation_id: "obs-2" }), {
    user_reply: "I love open-source ML.\n\n[prompt_shown]: Why Hugging Face",
  }));
  assert.match(seen[1].look.results[0].content, /I love open-source ML\./);
  assert.match(seen[1].look.results[0].content, /Why Hugging Face/);
  assert.doesNotMatch(seen[1].look.results[0].content, /\[prompt_shown\]/);
  assert.equal(reasked.status, "ask_user", "both st.asked and st.gs.answers allow one re-ask after a queued answer");
  assert.equal(reasked.question.text, questionWithInstruction);

  // User replies directly with the updated answer; a 3rd ask must be refused so the model writes it.
  const written = await step(body(observation(obs.elements, { observation_id: "obs-3" }), {
    user_reply: "GPU-poor and proud 🤗 I love open-source ML.",
  }));
  assert.match(seen[3].look.results[0].content, /already asked|already answered/i);
  assert.equal(written.status, "continue");
  assert.equal(written.actions[0].type, "type");
  assert.equal(written.actions[0].text, "GPU-poor and proud 🤗 I love open-source ML.");
});

test("a queued answer for a legal/choice field strips the prompt_shown suffix so the consent guard still accepts it", async () => {
  const { request } = scripted(
    { tool_calls: [call("ask_user", { ref: "e1", question: "Do you require visa sponsorship?" })] },
    { tool_calls: [call("check", { ref: "e2", checked: true })] },
  );
  const step = make(request);
  const obs = observation([
    el("e1", "radio", "Yes", { group: "Do you require visa sponsorship?", checked: false }),
    el("e2", "radio", "No", { group: "Do you require visa sponsorship?", checked: false }),
  ]);
  await step(body(obs));
  const chosen = await step(body(observation(obs.elements, { observation_id: "obs-2" }), {
    user_reply: "No\n\n[prompt_shown]: Do you require visa sponsorship?",
  }));
  assert.equal(chosen.status, "continue");
  assert.deepEqual([chosen.actions[0].type, chosen.actions[0].ref, chosen.actions[0].checked], ["check", "e2", true]);
});

test("ask_user notes persist across close and reopen even when refs shift and the later ask_user passes notes: []", async () => {
  let savedState = null;
  const { request: req1 } = scripted({
    tool_calls: [call("ask_user", {
      ref: "e1",
      question: "Are you eligible to work here?",
      notes: [
        { ref: "e3", note: 'Start your first answer with "GPU-poor and proud 🤗".' },
        { ref: "e4", note: "Answer for France." },
      ],
    })],
  });
  const obs1 = observation([
    el("e1", "radio", "Yes", { group: "Eligible to work?", checked: false }),
    el("e2", "textbox", "How did you hear about us?"),
    el("e3", "textarea", "Why Hugging Face"),
    el("e4", "radio", "Yes", { group: "Work authorization", checked: false }),
    el("e5", "radio", "No", { group: "Work authorization", checked: false }),
  ]);
  const first = await make(req1, { onState: (s) => { savedState = s; } })(body(obs1));
  assert.equal(first.status, "ask_user");
  assert.equal(first.unresolved.find((u) => u.label === "Why Hugging Face")?.note, 'Start your first answer with "GPU-poor and proud 🤗".');
  assert.equal(first.unresolved.find((u) => u.label === "Work authorization")?.note, "Answer for France.");
  assert.ok(savedState, "state was saved before close");

  // Reopen: new agent instance from savedState, shifted refs, and model passes notes: [] on its 2nd ask_user.
  const { request: req2 } = scripted(
    { tool_calls: [call("ask_user", { ref: "e12", question: "How did you hear about us?", notes: [] })] },
    { tool_calls: [call("ask_user", { ref: "e11", question: "Are you eligible to work here?", notes: [{ ref: "e13", note: "Updated instruction." }] })] },
  );
  const obs2 = observation([
    el("e11", "radio", "Yes", { group: "Eligible to work?", checked: false }),
    el("e12", "textbox", "How did you hear about us?"),
    el("e13", "textarea", "Why Hugging Face"),
    el("e14", "radio", "No", { group: "Work authorization", checked: false }),
    el("e15", "radio", "Yes", { group: "Work authorization", checked: false }),
  ], { observation_id: "obs-2" });
  const reopenedStep = make(req2, { state: savedState });
  const reopened = await reopenedStep(body(obs2));
  assert.equal(reopened.status, "ask_user");
  assert.equal(reopened.unresolved.find((u) => u.label === "Why Hugging Face")?.note, 'Start your first answer with "GPU-poor and proud 🤗".');
  assert.equal(reopened.unresolved.find((u) => u.label === "Work authorization")?.note, "Answer for France.");

  // A newer note on a later ask_user overrides the persisted one.
  const updated = await reopenedStep(body(observation(obs2.elements, { observation_id: "obs-3" })));
  assert.equal(updated.unresolved.find((u) => u.label === "Why Hugging Face")?.note, "Updated instruction.");
});

test("queued prompt_shown preserves a long label plus posting note beyond 300 characters", async () => {
  const longLabel = "Why Hugging Face, and where would you make the biggest difference in this role? Write it yourself, in your own words. We read every answer and we're after the specifics only you could give us, so generic or copy-pasted ones won't get far. 🤗";
  const note = 'The posting asks you to start your first application answer with the exact phrase "GPU-poor and proud 🤗".';
  const { request, seen } = scripted(
    { tool_calls: [call("ask_user", { ref: "e1", question: `${longLabel} ${note}` })] },
    { tool_calls: [call("type_text", { ref: "e1", text: "My answer." })] },
  );
  const step = make(request);
  const obs = observation([el("e1", "textarea", longLabel)]);
  await step(body(obs));
  const written = await step(body(observation(obs.elements, { observation_id: "obs-2" }), {
    user_reply: `My answer.\n\n[prompt_shown]: ${longLabel} (${note})`,
  }));
  assert.match(seen[1].look.results[0].content, /GPU-poor and proud/, "the note after a long label must not be truncated");
  assert.equal(written.status, "continue");
  assert.equal(written.actions[0].text, "My answer.");
});
