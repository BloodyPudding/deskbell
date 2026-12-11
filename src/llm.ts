// Запрос к цепочке моделей: на ошибку, перегрузку, таймаут или негодный ответ сразу берём следующую.
// Вся цепочка не ответила — ещё несколько кругов с паузой, потом null (бот в этом случае ничего не отправляет).

export interface AskRequest {
  system: string;
  /** Один пользовательский ход. Переписка внутри него: так надёжнее, чем роли, у слабых моделей. */
  user: string;
  temperature?: number;
  maxTokens?: number;
  /** Проверка ответа: вернуть текст ошибки, чтобы отбросить ответ и взять следующую модель. */
  validate?: (text: string) => string | null;
}

export interface ChainOptions {
  /** Цепочка или функция, которая отдаёт актуальную цепочку на каждый запрос: так её можно менять без перезапуска. */
  models: string[] | (() => string[]);
  /** Ключи по имени провайдера. По умолчанию берутся из <ПРОВАЙДЕР>_API_KEY. */
  keys?: Record<string, string | undefined>;
  customBaseUrl?: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  laps?: number;
  pauseMs?: number;
  timeoutMs?: number;
  /** Общий срок на один запрос по всей цепочке. */
  deadlineMs?: number;
}

export type Ask = (req: AskRequest) => Promise<{ text: string; model: string } | null>;

// OpenAI-совместимые провайдеры: достаточно адреса. Ollama и свой адрес могут работать без ключа.
const OPENAI_COMPATIBLE: Record<string, { url: string; keyless?: boolean; extra?: object }> = {
  openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions' },
  openai: { url: 'https://api.openai.com/v1/chat/completions' },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions' },
  zai: { url: 'https://api.z.ai/api/paas/v4/chat/completions', extra: { thinking: { type: 'disabled' } } },
  ollama: { url: 'http://localhost:11434/v1/chat/completions', keyless: true },
};

export const PROVIDERS = [...Object.keys(OPENAI_COMPATIBLE), 'anthropic', 'custom'];

/** «openrouter:google/gemma:free» → провайдер openrouter, модель google/gemma:free. */
export function parseModelId(id: string): { provider: string; model: string } {
  const sep = id.indexOf(':');
  if (sep <= 0 || sep === id.length - 1) throw new Error(`Модель «${id}» должна быть в формате провайдер:модель`);
  return { provider: id.slice(0, sep), model: id.slice(sep + 1) };
}

/** Размышления модели в ответе не нужны: ни в тексте, ни в JSON. */
export function stripThinking(raw: string): string {
  return raw
    .replace(/<(think|thinking|reasoning|analysis|scratchpad)>[\s\S]*?<\/\1>/gi, '')
    .replace(/^[\s\S]*?<\/(?:think|thinking|reasoning|analysis|scratchpad)>/i, '')
    .replace(/<(?:think|thinking|reasoning|analysis|scratchpad)>[\s\S]*$/i, '')
    .trim();
}

export function envKey(provider: string): string | undefined {
  return process.env[`${provider.toUpperCase()}_API_KEY`] || undefined;
}

/** Адрес OpenAI-совместимого чата провайдера, или undefined, если провайдер другой (anthropic) или неизвестный. */
export function chatSpec(provider: string, customBaseUrl?: string): { url: string; keyless?: boolean; extra?: object } | undefined {
  if (provider === 'custom') return customBaseUrl ? { url: `${customBaseUrl.replace(/\/+$/, '')}/chat/completions`, keyless: true } : undefined;
  return OPENAI_COMPATIBLE[provider];
}

async function callModel(req: AskRequest, id: string, opts: ChainOptions): Promise<string> {
  const { provider, model } = parseModelId(id);
  const key = opts.keys ? opts.keys[provider] : envKey(provider);
  const fetchFn = opts.fetchFn ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 25_000);
  const temperature = req.temperature ?? 0.7;
  const maxTokens = req.maxTokens ?? 1500;

  if (provider === 'anthropic') {
    if (!key) throw new Error('нет ключа');
    const res = await fetchFn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, temperature, system: req.system, messages: [{ role: 'user', content: req.user }] }),
      signal,
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
    const json = JSON.parse(body) as { content?: { type?: string; text?: string }[] };
    const text = json.content?.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('') ?? '';
    return text;
  }

  const spec = provider === 'custom'
    ? { url: `${(opts.customBaseUrl ?? '').replace(/\/+$/, '')}/chat/completions`, keyless: true }
    : OPENAI_COMPATIBLE[provider];
  if (!spec) throw new Error(`неизвестный провайдер «${provider}», доступны: ${PROVIDERS.join(', ')}`);
  if (provider === 'custom' && !opts.customBaseUrl) throw new Error('не задан CUSTOM_BASE_URL');
  if (!key && !spec.keyless) throw new Error('нет ключа');

  const res = await fetchFn(spec.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({
      model,
      temperature,
      max_tokens: maxTokens,
      messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }],
      ...('extra' in spec ? spec.extra : {}),
    }),
    signal,
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
  const json = JSON.parse(body) as { choices?: { message?: { content?: unknown } }[] };
  const content = json.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content : '';
}

export function makeAsk(opts: ChainOptions): Ask {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => {});
  const laps = opts.laps ?? 2;
  // Модель, которая только что отказала из-за лимита, перегрузки или таймаута, несколько минут не трогаем:
  // иначе каждое сообщение тратит по 30 секунд на заведомо мёртвую первую модель.
  const cooling = new Map<string, number>();
  const COOLDOWN_MS = 3 * 60_000;
  const transient = (msg: string) => /HTTP (429|5\d\d)|timeout|aborted/i.test(msg);

  return async (req) => {
    const models = typeof opts.models === 'function' ? opts.models() : opts.models;
    const deadline = Date.now() + (opts.deadlineMs ?? 90_000);
    for (let lap = 0; lap < laps; lap++) {
      // Первый круг пропускает остывающие модели, если в цепочке есть живые; если остывают все, пробуем всё как есть.
      const live = models.filter((m) => (cooling.get(m) ?? 0) <= Date.now());
      const order = lap === 0 && live.length ? live : models;
      for (const id of order) {
        if (Date.now() > deadline) {
          log('срок запроса вышел, ни одна модель не успела');
          return null;
        }
        try {
          const text = stripThinking(await callModel(req, id, opts));
          if (!text) throw new Error('пустой ответ');
          const problem = req.validate?.(text);
          if (problem) throw new Error(problem);
          cooling.delete(id);
          return { text, model: id };
        } catch (e) {
          // Текст запроса и ответа в лог не пишем: это чужая переписка.
          const msg = e instanceof Error ? e.message : String(e);
          log(`модель не ответила: ${id}: ${msg}`);
          if (transient(msg)) cooling.set(id, Date.now() + COOLDOWN_MS);
        }
      }
      if (lap < laps - 1) await sleep(opts.pauseMs ?? 5_000);
    }
    return null;
  };
}

export type Probe = (id: string) => Promise<{ ok: boolean; ms: number; error?: string }>;

/** Пробный запрос к одной модели: отвечает ли она сейчас. Нужен кнопке «Проверить» в меню моделей. */
export function makeProbe(opts: Omit<ChainOptions, 'models'>): Probe {
  return async (id) => {
    const started = Date.now();
    try {
      await callModel({ system: 'Отвечай одним словом.', user: 'Скажи: ок', maxTokens: 200 }, id, { ...opts, models: [], timeoutMs: opts.timeoutMs ?? 30_000 });
      return { ok: true, ms: Date.now() - started };
    } catch (e) {
      return { ok: false, ms: Date.now() - started, error: (e instanceof Error ? e.message : String(e)).slice(0, 120) };
    }
  };
}
