import type OpenAI from "openai";

type Fields = Record<string, unknown>;

function isObject(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Text fields that say what something is: a later chunk repeats or replaces them. All others are continued by it. */
const WHOLE_TEXTS = new Set(["id", "type", "role", "name", "format"]);

/** Adds what a chunk says about a field to what earlier ones said. */
function merge(key: string, before: unknown, delta: unknown): unknown {
  if (delta === null || delta === undefined || delta === "") return before;
  if (typeof before === "string" && typeof delta === "string") return WHOLE_TEXTS.has(key) ? delta : before + delta;
  if (Array.isArray(delta)) return delta.reduce<unknown[]>(mergeItem, Array.isArray(before) ? before : []);
  if (isObject(delta)) return mergeFields(isObject(before) ? before : {}, delta);
  return delta;
}

function mergeFields(before: Fields, delta: Fields): Fields {
  const merged = { ...before };
  for (const [key, value] of Object.entries(delta)) {
    const result = merge(key, merged[key], value);
    if (result !== undefined) merged[key] = result;
  }
  return merged;
}

/** Adds an item of a list, such as a block of reasoning, which may continue an earlier one. Those have to be sent back exactly as they were, or their signature is invalid. */
function mergeItem(items: unknown[], delta: unknown): unknown[] {
  if (!isObject(delta)) return [...items, delta];
  const continued = (item: unknown, i: number) => {
    if (!isObject(item) || item.type !== delta.type) return false;
    if (typeof delta.index === "number") return item.index === delta.index;
    // Without an index, only the last one can go on. One that is signed, or that is a single opaque piece, is complete.
    return i === items.length - 1 && !item.signature && !/redacted|encrypted/.test(String(item.type));
  };
  const position = items.map(continued).lastIndexOf(true);
  return position === -1 ? [...items, mergeFields({}, delta)] : items.map((item, i) => (i === position ? mergeFields(item as Fields, delta) : item));
}

/** A response put together from the chunks of a stream, as it would have been sent in one piece. */
export class ResponseAccumulator {
  private message: Fields = {};
  private calls: { index: unknown; call: Fields }[] = [];
  private choiceError: unknown;
  private started = false;
  private usage: unknown;
  /** Whether a finish reason or the closing usage has arrived. */
  private ended = false;

  add(chunk: unknown): void {
    if (!isObject(chunk)) return;
    const hasUsage = chunk.usage !== null && chunk.usage !== undefined;
    if (hasUsage) this.usage = chunk.usage;
    const choice: unknown = Array.isArray(chunk.choices) ? chunk.choices.find((candidate) => isObject(candidate) && !candidate.index) : undefined;
    if (!isObject(choice)) {
      // Some gateways report the usage so far with every piece, so only one that comes by itself closes a turn.
      this.ended ||= hasUsage;
      return;
    }
    this.started = true;
    if (choice.finish_reason) this.ended = true;
    this.choiceError ||= choice.error;
    if (!isObject(choice.delta)) return;
    const { tool_calls, ...fields } = choice.delta;
    this.message = mergeFields(this.message, fields);
    if (Array.isArray(tool_calls)) tool_calls.filter(isObject).forEach((delta) => this.addToCall(delta));
  }

  /** Whether the stream broke off: the end of a turn comes with a reason, or with the usage in a chunk of its own. */
  get incomplete(): boolean {
    return !this.ended && !this.choiceError;
  }

  get text(): string {
    return [this.message.content, this.message.refusal].find((value): value is string => typeof value === "string") ?? "";
  }

  get reasoning(): string {
    return [this.message.reasoning_content, this.message.reasoning].find((value): value is string => typeof value === "string") ?? "";
  }

  /** The names of the tools called so far. */
  get toolNames(): string[] {
    return this.calls.map(({ call }) => (isObject(call.function) && typeof call.function.name === "string" ? call.function.name : ""));
  }

  response(): OpenAI.ChatCompletion {
    const message = { ...this.message, ...(this.calls.length > 0 && { tool_calls: this.calls.map(({ call }) => call) }) };
    const choices = this.started ? [{ message, ...(this.choiceError ? { error: this.choiceError } : {}) }] : [];
    return { choices, usage: this.usage } as unknown as OpenAI.ChatCompletion;
  }

  private addToCall({ index, ...delta }: Fields): void {
    const fn = isObject(delta.function) ? delta.function : {};
    const sameCall = this.calls.filter((candidate) => (typeof index === "number" ? candidate.index === index : delta.id ? candidate.call.id === delta.id : !fn.name));
    const existing = sameCall.at(-1);
    // Some gateways give every call the same index: another ID together with a name is another call.
    if (existing && !(delta.id && existing.call.id && delta.id !== existing.call.id && fn.name)) existing.call = mergeFields(existing.call, delta);
    else this.calls.push({ index, call: mergeFields({}, delta) });
  }
}
