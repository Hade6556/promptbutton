// Local models through Ollama (https://ollama.com), for use without an Anthropic key.
// Saving "ollama:<model>" as the own key (e.g. "ollama:gpt-oss:20b") routes every call here.
// The app keeps using the Anthropic SDK; this fetch translates each Messages API request into
// Ollama's /api/chat and the answer back, streaming included. Claude-only options (effort, betas,
// fallbacks, cache control) have no local equivalent and are dropped. Structured outputs map to
// Ollama's JSON-schema `format`, so messages.parse() still gets JSON to validate.

export const LOCAL_PREFIX = 'ollama:';
const OLLAMA = (process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434').replace(/\/$/, '');

export function localModelFrom(key: string | null): string | null {
  return key?.startsWith(LOCAL_PREFIX) ? key.slice(LOCAL_PREFIX.length).trim() || null : null;
}

type Block = { type: string; text?: string; source?: { type: string; data?: string } };
type AnthropicMessage = { role: 'user' | 'assistant'; content: string | Block[] };

const visionCache = new Map<string, Promise<boolean>>();
function hasVision(model: string): Promise<boolean> {
  if (!visionCache.has(model)) {
    visionCache.set(
      model,
      fetch(`${OLLAMA}/api/show`, { method: 'POST', body: JSON.stringify({ model }) })
        .then((r) => r.json())
        .then((info: { capabilities?: string[] }) => Boolean(info.capabilities?.includes('vision')))
        .catch(() => false),
    );
  }
  return visionCache.get(model)!;
}

function toOllamaMessage(m: AnthropicMessage, vision: boolean) {
  if (typeof m.content === 'string') return { role: m.role, content: m.content };
  const text: string[] = [];
  const images: string[] = [];
  for (const b of m.content) {
    if (b.type === 'text' && b.text) text.push(b.text);
    else if (b.type === 'image' && b.source?.type === 'base64' && b.source.data) {
      if (vision) images.push(b.source.data);
      else text.unshift('(A screenshot was captured but this local model cannot see images; work from the draft text.)');
    }
  }
  return images.length ? { role: m.role, content: text.join('\n\n'), images } : { role: m.role, content: text.join('\n\n') };
}

function systemText(system: unknown): string {
  if (!system) return '';
  if (typeof system === 'string') return system;
  return (system as Block[]).map((b) => b.text ?? '').join('\n\n');
}

function thinkFor(model: string): boolean | 'low' {
  // gpt-oss always reasons and takes a level; other thinking models are fastest with it off.
  return model.startsWith('gpt-oss') ? 'low' : false;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function anthropicError(status: number, message: string) {
  return json({ type: 'error', error: { type: status === 404 ? 'not_found_error' : 'api_error', message } }, status);
}

export function localFetch(model: string): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!/\/v1\/messages(\?|$)/.test(url)) return anthropicError(404, `Not available with a local model: ${url}`);

    const req = JSON.parse(String(init?.body ?? '{}'));
    const vision = await hasVision(model);
    const messages = [
      ...(req.system ? [{ role: 'system', content: systemText(req.system) }] : []),
      ...(req.messages as AnthropicMessage[]).map((m) => toOllamaMessage(m, vision)),
    ];
    const format = req.output_config?.format?.type === 'json_schema' ? req.output_config.format.schema : undefined;
    const body = {
      model,
      messages,
      stream: Boolean(req.stream),
      think: thinkFor(model),
      ...(format ? { format } : {}),
      options: { num_ctx: 16384, num_predict: Math.min(Number(req.max_tokens) || 4096, 8192), temperature: format ? 0 : 0.6 },
    };

    // gpt-oss now and then spends its output on a channel Ollama does not return as text: ask once more.
    const retryText = async (): Promise<string> => {
      const again = await fetch(`${OLLAMA}/api/chat`, { method: 'POST', body: JSON.stringify({ ...body, stream: false }), signal: init?.signal ?? undefined });
      return again.ok ? (((await again.json()) as { message?: { content?: string } }).message?.content ?? '') : '';
    };

    let res: Response;
    try {
      res = await fetch(`${OLLAMA}/api/chat`, { method: 'POST', body: JSON.stringify(body), signal: init?.signal ?? undefined });
    } catch {
      return anthropicError(503, 'Ollama is not running. Open Terminal and run: ollama serve');
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return anthropicError(res.status === 404 ? 404 : 502, `Local model "${model}": ${detail || res.statusText}`);
    }

    const id = `msg_local_${Date.now().toString(36)}`;
    const base = { id, type: 'message', role: 'assistant', model, stop_sequence: null };

    if (!req.stream) {
      const out = (await res.json()) as { message?: { content?: string }; done_reason?: string; prompt_eval_count?: number; eval_count?: number };
      const text = out.message?.content?.trim() ? out.message.content : await retryText();
      return json({
        ...base,
        content: [{ type: 'text', text }],
        stop_reason: out.done_reason === 'length' ? 'max_tokens' : 'end_turn',
        usage: { input_tokens: out.prompt_eval_count ?? 0, output_tokens: out.eval_count ?? 0 },
      });
    }

    // Ollama streams NDJSON; the SDK expects Anthropic server-sent events.
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = res.body!.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: unknown) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        send('message_start', { type: 'message_start', message: { ...base, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } });
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        let buffer = '';
        let stop = 'end_turn';
        let outputTokens = 0;
        let sentText = false;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line) continue;
              const chunk = JSON.parse(line) as { message?: { content?: string }; done?: boolean; done_reason?: string; eval_count?: number; error?: string };
              if (chunk.error) throw new Error(chunk.error);
              const text = chunk.message?.content;
              if (text) {
                sentText ||= Boolean(text.trim());
                send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
              }
              if (chunk.done) {
                if (chunk.done_reason === 'length') stop = 'max_tokens';
                outputTokens = chunk.eval_count ?? 0;
              }
            }
          }
          if (!sentText) {
            const text = await retryText();
            if (text) send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
          }
          send('content_block_stop', { type: 'content_block_stop', index: 0 });
          send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: outputTokens } });
          send('message_stop', { type: 'message_stop' });
          controller.close();
        } catch (error) {
          send('error', { type: 'error', error: { type: 'api_error', message: error instanceof Error ? error.message : String(error) } });
          controller.close();
        }
      },
      cancel() {
        void reader.cancel();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}
