// RecordingLiveClient — a client wrapper for a FUTURE, separately-
// authorized live-evaluation phase. It never constructs an Anthropic
// client itself, never reads process.env, and never reads or exposes an
// API key: it only wraps an already-constructed `delegate` the caller
// hands it (a real Anthropic client in that future phase; a
// RecordingFakeClient, or any other test double, in every test in THIS
// phase — see liveClient.test.mts, none of which ever constructs a real
// client or makes a network call).
//
// Its one piece of real behavior: when constructed with a `modelOverride`,
// it replaces the `model` field of every request before forwarding to the
// delegate — this is what lets "new" (which calls real, unmodified
// production selectSegments(), itself hardcoded to send
// `model: env.anthropicModel`) be pointed at an explicitly chosen model
// without touching selectSegments.ts at all. Every other field (max_tokens,
// messages, and anything else a future production change might add) is
// forwarded completely unchanged. "Old" (oldApproach.mts) already builds
// its own request with the caller-supplied model baked in, so it can use
// this same wrapper with `modelOverride` left unset — the wrapper then
// just records, and forwards, verbatim.
//
// This file deliberately does NOT decide, default to, or validate against
// any specific model ID — `modelOverride` is just a string the caller
// supplies. Nothing here approves or selects a candidate model.

import type { AnthropicMessagesClient, RecordedCall, RecordingClient } from "./newApproach.mjs";
import { sha256PromptHash } from "./hash.mjs";

export interface RecordingLiveClientOptions {
  // The client to actually forward requests to. Typed as the exact same
  // seam production's own selectSegments() takes, so a real Anthropic
  // client instance (constructed elsewhere, by a future authorized entry
  // point this file does not build) satisfies it directly — and so does
  // any fake/test double used in this phase's tests.
  delegate: AnthropicMessagesClient;
  // When set, replaces the `model` field of every outgoing request before
  // it reaches `delegate` — never touching any other field. When left
  // unset, the request's own `model` (whatever the caller — production's
  // selectSegments(), or oldApproach.mts's own request-building — put
  // there) passes through completely unchanged.
  modelOverride?: string;
}

/**
 * Wraps an already-constructed client, recording every call's exact
 * prompt, the ACTUAL model/max_tokens the delegate received (post-
 * override for model, verbatim for everything else), and the raw
 * response — the same RecordedCall shape RecordingFakeClient produces, so
 * runSelection.mts's orchestration logic (attempt building, request-config
 * validation, the equivalence cross-check, failure handling) works
 * identically regardless of which concrete client was injected.
 */
export class RecordingLiveClient implements RecordingClient {
  readonly calls: RecordedCall[] = [];

  constructor(private readonly options: RecordingLiveClientOptions) {}

  get messages(): AnthropicMessagesClient["messages"] {
    const delegateMessages = this.options.delegate.messages;

    const wrappedCreate = (async (params: { model: string; max_tokens: number; messages: { content: string }[] }) => {
      const promptText = params.messages[0]!.content;
      const promptHash = sha256PromptHash(promptText);

      // Override ONLY `model`; every other field — including ones this
      // file doesn't know about, since it never destructures them out —
      // reaches the delegate exactly as production (or oldApproach.mts)
      // built it.
      const outgoingParams = this.options.modelOverride === undefined ? params : { ...params, model: this.options.modelOverride };
      const model = outgoingParams.model;
      const maxTokens = params.max_tokens;

      try {
        // Called directly on the ORIGINAL delegate object (correct `this`
        // binding, not through the proxy below), so any internal state a
        // real SDK resource keeps on itself behaves exactly as it would
        // un-wrapped.
        const message = await delegateMessages.create(outgoingParams as never);
        const textBlock = (message as { content: { type: string; text?: string }[] }).content.find(
          (b) => b.type === "text" && typeof b.text === "string",
        );
        const rawResponseText = textBlock?.text ?? null;
        this.calls.push({ promptText, promptHash, model, maxTokens, rawResponseText, threwError: false });
        return message;
      } catch (err) {
        this.calls.push({
          promptText,
          promptHash,
          model,
          maxTokens,
          rawResponseText: null,
          threwError: true,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    }) as unknown as AnthropicMessagesClient["messages"]["create"];

    // Confirmed against the real, installed @anthropic-ai/sdk (0.32.1)
    // source, not just a mock: Messages.prototype.stream(body, options)
    // calls `MessageStream.createMessage(this, body, options)`, which
    // eventually calls `messages.create(...)` on that SAME `this`
    // reference it was handed. Because every non-`create` property this
    // Proxy's `get` trap returns is explicitly `.bind(target)`-rebound to
    // the RAW, unwrapped delegate (see below — necessary for private-
    // field-backed prototype methods to work at all), `this` inside
    // `stream()` would be the raw target, not this wrapper — so the
    // internal `messages.create(...)` call it makes would reach the
    // delegate's REAL create() directly, silently bypassing both the
    // model override and `this.calls` recording. Verified empirically: a
    // diagnostic run of the real Messages/MessageStream classes end-to-end
    // through this exact wrapper (only the HTTP transport stubbed, no
    // network, no real client) showed the override lost and zero calls
    // recorded. `stream` is therefore explicitly rejected here — loudly,
    // before the raw implementation ever runs — until a wrapper design
    // that keeps `this` bound to this proxy through that self-delegating
    // call chain is implemented and tested.
    const rejectStream = () => {
      throw new Error(
        "RecordingLiveClient does not support messages.stream() — the real " +
          "@anthropic-ai/sdk's Messages.stream() internally self-delegates " +
          "back to .create() via `this`, which would bypass this wrapper's " +
          "model override and call recording entirely (confirmed against " +
          "the installed SDK, not just a mock). Use messages.create() " +
          "instead, or extend RecordingLiveClient with a verified, tested " +
          "stream()-safe wrapper design before calling stream() here.",
      );
    };

    // A plain object spread (`{...delegateMessages, create: ...}`) only
    // copies the delegate's OWN enumerable properties — it silently drops
    // any method defined on the delegate's PROTOTYPE, which is exactly
    // how the real @anthropic-ai/sdk's Messages resource is implemented
    // (class methods like .stream()/.countTokens() live on the
    // prototype, not as own properties). A Proxy instead forwards every
    // property access to the real `delegateMessages` object transparently
    // — .create and .stream are the only things intercepted — and every
    // OTHER function retrieved this way is explicitly re-bound to
    // `delegateMessages` (not left bound to the proxy, which
    // `proxy.method()` call syntax would otherwise do), so a prototype
    // method that reads its own instance state via `this` keeps working
    // exactly as it would on the un-wrapped delegate.
    return new Proxy(delegateMessages, {
      get(target, prop, _receiver) {
        if (prop === "create") return wrappedCreate;
        if (prop === "stream") return rejectStream;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}
