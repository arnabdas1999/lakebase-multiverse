// Foundation-model calls through Unity Catalog model services
// (/ai-gateway/mlflow/v1, OpenAI-compatible). Tries MODEL_SERVICE, then
// MODEL_SERVICE_FALLBACK. Structured calls always use json_schema mode:
// without it, none of the workspace's models reliably return the right shape.
import { z } from 'zod';
import { callApi } from './workspace';

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

const ContentBlock = z.object({ type: z.string(), text: z.string().optional() }).passthrough();
const Completion = z.object({
  choices: z
    .array(z.object({ message: z.object({ content: z.union([z.string(), z.array(ContentBlock), z.null()]) }) }))
    .min(1),
  usage: z.object({ total_tokens: z.number().optional() }).partial().optional(),
});

type CallOptions = { maxTokens?: number; temperature?: number; responseFormat?: unknown };
export type LlmResult<T> = { data: T; model: string; ms: number; tokens?: number; fellBack: boolean };

function models(): string[] {
  const list = [process.env.MODEL_SERVICE, process.env.MODEL_SERVICE_FALLBACK].filter(
    (m): m is string => typeof m === 'string' && m.length > 0,
  );
  if (list.length === 0) throw new Error('MODEL_SERVICE is not set');
  return list;
}

function textOf(content: z.infer<typeof Completion>['choices'][number]['message']['content']): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  return content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

async function complete(messages: ChatMessage[], opts: CallOptions, onlyModel?: string) {
  const candidates = onlyModel ? [onlyModel] : models();
  let lastError: unknown;
  for (const [i, model] of candidates.entries()) {
    const t = Date.now();
    try {
      const raw = await callApi('POST', '/ai-gateway/mlflow/v1/chat/completions', {
        model,
        messages,
        max_tokens: opts.maxTokens ?? 600,
        temperature: opts.temperature ?? 0.7,
        ...(opts.responseFormat ? { response_format: opts.responseFormat } : {}),
      });
      const parsed = Completion.parse(raw);
      return {
        text: textOf(parsed.choices[0].message.content),
        model,
        ms: Date.now() - t,
        tokens: parsed.usage?.total_tokens,
        fellBack: i > 0,
      };
    } catch (err) {
      lastError = err;
      console.warn(`[llm] ${model} failed:`, err instanceof Error ? err.message : err);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('All models failed');
}

/** Free-text completion. */
export async function chatText(messages: ChatMessage[], opts: CallOptions = {}): Promise<LlmResult<string>> {
  const { text, ...meta } = await complete(messages, opts);
  return { data: text, ...meta };
}

/** Structured completion: the Zod schema drives both json_schema mode and validation. */
export async function chatJson<T>(
  schema: z.ZodType<T>,
  messages: ChatMessage[],
  opts: CallOptions & { name?: string; onlyModel?: string } = {},
): Promise<LlmResult<T>> {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema);
  const responseFormat = {
    type: 'json_schema',
    json_schema: { name: opts.name ?? 'result', schema: jsonSchema, strict: true },
  };
  const { text, ...meta } = await complete(messages, { ...opts, responseFormat }, opts.onlyModel);
  return { data: schema.parse(JSON.parse(text)), ...meta };
}
