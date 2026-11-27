// Слой LLM: Claude через официальный Anthropic SDK + безопасная деградация в офлайн-режим.
// Любой вызов возвращает null при ошибке/отказе — модули тогда используют офлайн-алгоритмы,
// так что приложение никогда не «падает» из-за сети или лимитов.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { config } from '../config.js';

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  async run(fn) {
    if (this.active >= this.max) await new Promise((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

const stats = {
  calls: 0,
  errors: 0,
  refusals: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  lastError: null,
  lastLatencyMs: null,
  byTask: {},
};

let client = null;
let disabledReason = null;

function getClient() {
  if (!client) client = new Anthropic({ timeout: config.ai.timeoutMs, maxRetries: 2 });
  return client;
}

function baseParams({ system, messages, effort, maxTokens }) {
  const params = {
    model: config.ai.model,
    max_tokens: maxTokens,
    system: Array.isArray(system)
      ? system
      : [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages,
    output_config: { effort },
  };
  if (config.ai.fallbacks !== 'off') {
    params.betas = [FALLBACK_BETA];
    params.fallbacks = 'default';
  }
  return params;
}

function track(task, started, usage) {
  stats.calls++;
  stats.lastLatencyMs = Date.now() - started;
  stats.byTask[task] = (stats.byTask[task] || 0) + 1;
  if (usage) {
    stats.inputTokens += usage.input_tokens || 0;
    stats.outputTokens += usage.output_tokens || 0;
    stats.cacheReadTokens += usage.cache_read_input_tokens || 0;
  }
}

function handleError(task, err) {
  stats.errors++;
  let msg;
  if (err instanceof Anthropic.AuthenticationError) {
    msg = 'Неверный или отсутствующий ключ Anthropic — переключаюсь в офлайн-режим';
    disabledReason = msg;
  } else if (err instanceof Anthropic.PermissionDeniedError) {
    msg = 'Нет доступа к модели — переключаюсь в офлайн-режим';
    disabledReason = msg;
  } else if (err instanceof Anthropic.RateLimitError) {
    msg = 'Превышен лимит запросов к Claude, использую офлайн-ответ';
  } else if (err instanceof Anthropic.BadRequestError) {
    msg = `Некорректный запрос: ${err.message}`;
  } else if (err instanceof Anthropic.APIConnectionError) {
    msg = 'Нет соединения с API Anthropic, использую офлайн-ответ';
  } else if (err instanceof Anthropic.APIError) {
    msg = `Ошибка API ${err.status}: ${err.message}`;
  } else {
    msg = err?.message || String(err);
  }
  stats.lastError = { task, message: msg, at: new Date().toISOString() };
  console.warn(`[ai:${task}] ${msg}`);
}

const limiter = new Semaphore(4);

export const llm = {
  get enabled() {
    return config.ai.provider === 'claude' && !disabledReason;
  },

  status() {
    return {
      provider: this.enabled ? 'claude' : 'offline',
      configured: config.ai.provider,
      model: this.enabled ? config.ai.model : 'EventMind offline engine (TF-IDF + эвристики)',
      disabledReason,
      ...stats,
    };
  },

  /** Обычный текстовый ответ. */
  async text({ task = 'text', system, prompt, messages, effort = 'low', maxTokens = 16000 }) {
    if (!this.enabled) return null;
    const started = Date.now();
    return limiter.run(async () => {
      try {
        const res = await getClient().beta.messages.create(
          baseParams({ system, messages: messages || [{ role: 'user', content: prompt }], effort, maxTokens }),
        );
        track(task, started, res.usage);
        if (res.stop_reason === 'refusal') {
          stats.refusals++;
          return null;
        }
        return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim() || null;
      } catch (err) {
        handleError(task, err);
        return null;
      }
    });
  },

  /** Структурированный ответ по zod-схеме (structured outputs). */
  async json({ task = 'json', system, prompt, schema, effort = 'low', maxTokens = 16000 }) {
    if (!this.enabled) return null;
    const started = Date.now();
    return limiter.run(async () => {
      try {
        const params = baseParams({ system, messages: [{ role: 'user', content: prompt }], effort, maxTokens });
        params.output_config.format = betaZodOutputFormat(schema);
        const res = await getClient().beta.messages.parse(params);
        track(task, started, res.usage);
        if (res.stop_reason === 'refusal') {
          stats.refusals++;
          return null;
        }
        return res.parsed_output ?? null;
      } catch (err) {
        handleError(task, err);
        return null;
      }
    });
  },

  /**
   * Потоковый ответ. onDelta вызывается на каждый фрагмент текста.
   * Возвращает полный текст или null, если Claude недоступен/отказал (тогда — офлайн).
   */
  async stream({ task = 'stream', system, messages, effort = 'medium', maxTokens = 64000, onDelta }) {
    if (!this.enabled) return null;
    const started = Date.now();
    return limiter.run(async () => {
      let streamed = '';
      try {
        const stream = getClient().beta.messages.stream(baseParams({ system, messages, effort, maxTokens }));
        for await (const event of stream) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            streamed += event.delta.text;
            onDelta?.(event.delta.text);
          }
        }
        const final = await stream.finalMessage();
        track(task, started, final.usage);
        if (final.stop_reason === 'refusal') {
          stats.refusals++;
          return streamed ? streamed : null;
        }
        return final.content.filter((b) => b.type === 'text').map((b) => b.text).join('') || streamed;
      } catch (err) {
        handleError(task, err);
        return streamed || null;
      }
    });
  },
};
