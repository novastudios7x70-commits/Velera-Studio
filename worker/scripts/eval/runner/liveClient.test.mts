// Focused tests for liveClient.mts's RecordingLiveClient. Every test here
// uses RecordingFakeClient (or a bespoke in-memory stub) as the delegate —
// NEVER a real Anthropic client, and NEVER anything that touches the
// network. This file does not construct `new Anthropic(...)` anywhere and
// never reads process.env. Model identifiers used below ("model-a",
// "chosen-model-for-live-run", etc.) are arbitrary test placeholders —
// none of them is the real candidate model under consideration; this file
// does not select, approve, or default to any specific model.
//
// Run directly:
//   node --import tsx --test worker/scripts/eval/runner/liveClient.test.mts

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { RecordingLiveClient } from "./liveClient.mjs";
import { RecordingFakeClient } from "./newApproach.mjs";
import { runOldApproach } from "./oldApproach.mjs";
import { runNewApproach } from "./newApproach.mjs";
import type { Transcript, TranscriptWord } from "../../../src/lib/database.types.js";
import type { AnthropicMessagesClient } from "./newApproach.mjs";

// Used only by the stream()-rejection tests at the bottom of this file, to
// load the REAL installed @anthropic-ai/sdk's Messages class (CJS) — never
// to construct a real Anthropic client or make a network call.
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Messages } = require("@anthropic-ai/sdk/resources/messages.js") as {
  Messages: new (client: unknown) => AnthropicMessagesClient["messages"];
};

function makeWord(text: string, startMs: number, endMs: number): TranscriptWord {
  return { text, start: startMs, end: endMs };
}

function makeTranscript(words: TranscriptWord[]): Transcript {
  return { full_text: words.map((w) => w.text).join(" "), words };
}

const VALID_RESPONSE = JSON.stringify({
  segments: [{ start_time: 0, end_time: 20, hook_type: "emotional", suggested_caption: "wow", confidence: 80 }],
});

// A minimal in-memory delegate (not RecordingFakeClient) that captures the
// COMPLETE raw params object it receives, including fields neither
// RecordingFakeClient nor RecordingLiveClient know anything about — the
// strongest possible proof that "all other request parameters" really do
// pass through untouched, not just the two fields this file happens to
// read out.
function makeFullyCapturingDelegate(responseText: string) {
  const receivedParams: unknown[] = [];
  return {
    receivedParams,
    messages: {
      create: async (params: unknown) => {
        receivedParams.push(params);
        return { content: [{ type: "text" as const, text: responseText }] };
      },
    },
  };
}

test("with no modelOverride, every field (including model) passes through to the delegate unchanged", async () => {
  const delegate = makeFullyCapturingDelegate(VALID_RESPONSE);
  const client = new RecordingLiveClient({ delegate: delegate as never });

  const params = { model: "model-a", max_tokens: 1500, messages: [{ content: "hello world" }] };
  await client.messages.create(params as never);

  assert.deepEqual(delegate.receivedParams[0], params);
  assert.equal(client.calls[0]!.model, "model-a");
  assert.equal(client.calls[0]!.maxTokens, 1500);
});

test("with modelOverride set, the delegate receives the OVERRIDDEN model, not the original", async () => {
  const delegate = makeFullyCapturingDelegate(VALID_RESPONSE);
  const client = new RecordingLiveClient({ delegate: delegate as never, modelOverride: "model-override" });

  await client.messages.create({ model: "model-original", max_tokens: 1500, messages: [{ content: "hello" }] } as never);

  assert.equal((delegate.receivedParams[0] as { model: string }).model, "model-override");
  assert.equal(client.calls[0]!.model, "model-override");
});

test("modelOverride changes ONLY the model field — max_tokens, messages, and unknown extra fields all pass through verbatim", async () => {
  const delegate = makeFullyCapturingDelegate(VALID_RESPONSE);
  const client = new RecordingLiveClient({ delegate: delegate as never, modelOverride: "model-override" });

  const params = {
    model: "model-original",
    max_tokens: 1500,
    messages: [{ content: "a specific prompt" }],
    someFutureFieldThisFileKnowsNothingAbout: { nested: true, value: 42 },
  };
  await client.messages.create(params as never);

  assert.deepEqual(delegate.receivedParams[0], { ...params, model: "model-override" });
});

test("captures the raw response text exactly as the delegate returned it", async () => {
  const delegate = new RecordingFakeClient([VALID_RESPONSE]);
  const client = new RecordingLiveClient({ delegate });

  await client.messages.create({ model: "model-a", max_tokens: 1500, messages: [{ content: "x" }] } as never);

  assert.equal(client.calls[0]!.rawResponseText, VALID_RESPONSE);
  assert.equal(client.calls[0]!.threwError, false);
});

test("when the delegate throws, the error propagates and is recorded as a captured, non-swallowed failure", async () => {
  const delegate = new RecordingFakeClient(["__THROW__"]);
  const client = new RecordingLiveClient({ delegate });

  await assert.rejects(() => client.messages.create({ model: "model-a", max_tokens: 1500, messages: [{ content: "x" }] } as never));

  assert.equal(client.calls[0]!.threwError, true);
  assert.equal(client.calls[0]!.rawResponseText, null);
  assert.ok(client.calls[0]!.errorMessage && client.calls[0]!.errorMessage!.length > 0);
  // Even on a thrown call, model/max_tokens are still captured — the
  // request really was made with these values before the delegate failed.
  assert.equal(client.calls[0]!.model, "model-a");
  assert.equal(client.calls[0]!.maxTokens, 1500);
});

test("when the delegate throws AND an override is configured, the captured model reflects the overridden value actually sent", async () => {
  const delegate = new RecordingFakeClient(["__THROW__"]);
  const client = new RecordingLiveClient({ delegate, modelOverride: "model-override" });

  await assert.rejects(() => client.messages.create({ model: "model-original", max_tokens: 1500, messages: [{ content: "x" }] } as never));

  assert.equal(client.calls[0]!.model, "model-override");
});

// --- Wired through the real old/new entry points (still delegate-backed, still zero network) ---

test("old approach: RecordingLiveClient with no override lets old's own explicit modelIdentifier reach the delegate", async () => {
  const transcript = makeTranscript([makeWord("hello", 0, 400), makeWord("world.", 400, 800)]);
  const delegate = new RecordingFakeClient([VALID_RESPONSE]);
  const client = new RecordingLiveClient({ delegate }); // no override — old already sends the right value itself

  await runOldApproach(transcript, 30, client, "chosen-model-for-live-run");

  assert.equal(delegate.calls[0]!.model, "chosen-model-for-live-run");
  assert.equal(client.calls[0]!.model, "chosen-model-for-live-run");
  assert.equal(client.calls[0]!.maxTokens, 1500);
});

test("new approach: RecordingLiveClient overrides the model field production's own selectSegments() builds", async () => {
  const transcript = makeTranscript([
    makeWord("Hello", 0, 400),
    makeWord("world.", 400, 800),
    makeWord("More", 1100, 1500),
    makeWord("content", 1500, 1900),
    makeWord("here.", 1900, 2300),
  ]);
  const delegate = new RecordingFakeClient([VALID_RESPONSE]);
  const client = new RecordingLiveClient({ delegate, modelOverride: "chosen-model-for-live-run" });

  await runNewApproach("spoken", transcript, null, 30, client);

  // Whatever model production's real selectSegments() internally tried to
  // send (env.anthropicModel — never read by this test), the delegate
  // actually received the override, proving the substitution took effect
  // without this file needing to know or read that internal value.
  assert.equal(delegate.calls[0]!.model, "chosen-model-for-live-run");
  assert.equal(client.calls[0]!.model, "chosen-model-for-live-run");
  assert.equal(client.calls[0]!.maxTokens, 1500);
});

test("the exact same model identifier reaches both old and new when both are wired through RecordingLiveClient with matching overrides", async () => {
  const chosenModel = "chosen-model-for-live-run";
  const oldTranscript = makeTranscript([makeWord("hello", 0, 400), makeWord("world.", 400, 800)]);
  const newTranscript = makeTranscript([
    makeWord("Hello", 0, 400),
    makeWord("world.", 400, 800),
    makeWord("More", 1100, 1500),
    makeWord("content", 1500, 1900),
    makeWord("here.", 1900, 2300),
  ]);

  const oldDelegate = new RecordingFakeClient([VALID_RESPONSE]);
  const oldClient = new RecordingLiveClient({ delegate: oldDelegate }); // old supplies its own value directly
  await runOldApproach(oldTranscript, 30, oldClient, chosenModel);

  const newDelegate = new RecordingFakeClient([VALID_RESPONSE]);
  const newClient = new RecordingLiveClient({ delegate: newDelegate, modelOverride: chosenModel }); // new needs the override
  await runNewApproach("spoken", newTranscript, null, 30, newClient);

  assert.equal(oldClient.calls[0]!.model, chosenModel);
  assert.equal(newClient.calls[0]!.model, chosenModel);
  assert.equal(oldClient.calls[0]!.model, newClient.calls[0]!.model);
});

// --- SDK resource fidelity: prototype methods, not just own properties ---
//
// A real @anthropic-ai/sdk Messages resource is a class instance whose
// methods (create, stream, countTokens, ...) live on the PROTOTYPE, not
// as the instance's own enumerable properties. A plain object spread
// (`{...delegateMessages, create: ...}`) only copies own properties, so
// it would silently produce an object missing every method except the
// one re-added — this class below reproduces that exact shape (a
// prototype method, plus private instance state only accessible via
// correct `this` binding) to prove RecordingLiveClient's Proxy-based
// wrapper doesn't have the same problem. Still no real SDK, no network.
class FakeSdkMessagesResource {
  #label: string; // a genuinely private field — only readable via `this` on THIS instance

  constructor(label: string) {
    this.#label = label;
  }

  // A prototype method, exactly like the real SDK's .create()/.stream().
  whoAmI(): string {
    return `resource:${this.#label}`;
  }

  async create(params: { model: string; max_tokens: number; messages: { content: string }[] }) {
    return { content: [{ type: "text" as const, text: VALID_RESPONSE }], echoedModel: params.model };
  }
}

test("a prototype method on the delegate (not an own property) is still reachable through the wrapper", () => {
  const delegate = { messages: new FakeSdkMessagesResource("original-instance") };
  const client = new RecordingLiveClient({ delegate: delegate as never });

  const wrappedMessages = client.messages as unknown as FakeSdkMessagesResource;

  // Proves two things at once: the method exists at all through the
  // wrapper (a plain `{...spread}` would have dropped it, since it's
  // defined on the class prototype, not as delegate.messages's own
  // property), AND it executes with `this` correctly bound to the
  // REAL original instance — reading that instance's own private field
  // — rather than some empty object the wrapper invented.
  assert.equal(wrappedMessages.whoAmI(), "resource:original-instance");
});

test("create is still intercepted and overridden on a class-based (prototype-method) delegate", async () => {
  const delegate = { messages: new FakeSdkMessagesResource("original-instance") };
  const client = new RecordingLiveClient({ delegate: delegate as never, modelOverride: "model-override" });

  const result = await client.messages.create({ model: "model-original", max_tokens: 1500, messages: [{ content: "hi" }] } as never);

  assert.equal((result as unknown as { echoedModel: string }).echoedModel, "model-override");
  assert.equal(client.calls[0]!.model, "model-override");
  // The prototype method is STILL reachable after a create() call too —
  // confirms the wrapper object returned by the `messages` getter is the
  // same transparent proxy throughout, not something that degrades after
  // use.
  assert.equal((client.messages as unknown as FakeSdkMessagesResource).whoAmI(), "resource:original-instance");
});

// --- stream() rejection: proven against the REAL installed SDK ---
//
// Earlier investigation (Step 3C's read-only Proxy-compatibility audit)
// confirmed, by running the real installed @anthropic-ai/sdk's Messages
// and MessageStream classes end-to-end through this exact wrapper (only
// the HTTP transport stubbed — no network, no real client ever
// constructed), that Messages.prototype.stream() internally self-
// delegates back to .create() via `this`, and that `this` resolves to
// the RAW unwrapped delegate through this wrapper's Proxy — silently
// sending the UNOVERRIDDEN model and recording nothing in `calls`. These
// tests use that same real-SDK technique to prove the fix: `.stream()`
// must now throw before the transport, or MessageStream, is ever
// reached, and `.create()` must remain unaffected.
function makeRealSdkMessagesWithStubbedTransport(postSpy: (path: string, opts: unknown) => unknown) {
  const fakeUnderlyingClient = { _options: { timeout: undefined }, post: postSpy };
  return new Messages(fakeUnderlyingClient);
}

test("stream() throws before any HTTP transport call, using the REAL installed SDK's Messages/MessageStream classes", () => {
  const postCalls: unknown[] = [];
  const realMessages = makeRealSdkMessagesWithStubbedTransport((_path, opts) => {
    postCalls.push(opts);
    throw new Error("transport should never be reached — stream() must be rejected first");
  });

  const client = new RecordingLiveClient({ delegate: { messages: realMessages } as never, modelOverride: "model-override" });

  assert.throws(
    () => (client.messages as unknown as { stream: (body: unknown, options?: unknown) => unknown }).stream({}, {}),
    /does not support messages\.stream\(\)/,
  );

  assert.equal(postCalls.length, 0, "the raw SDK's internal self-delegating stream() implementation must never run");
  assert.equal(client.calls.length, 0, "a rejected stream() call must not be recorded as a successful/overridden call");
});

test("create() on the REAL installed SDK's Messages class is still fully intercepted and overridden after the stream() guard was added", async () => {
  const postCalls: unknown[] = [];
  const realMessages = makeRealSdkMessagesWithStubbedTransport((_path, opts) => {
    postCalls.push(opts);
    return Promise.resolve({ content: [{ type: "text" as const, text: VALID_RESPONSE }] });
  });

  const client = new RecordingLiveClient({ delegate: { messages: realMessages } as never, modelOverride: "model-override" });

  await client.messages.create({ model: "caller-original-model", max_tokens: 1500, messages: [{ content: "hi" }] } as never);

  assert.equal((postCalls[0] as { body: { model: string } }).body.model, "model-override");
  assert.equal(client.calls[0]!.model, "model-override");
  assert.equal(client.calls[0]!.rawResponseText, VALID_RESPONSE);
});
