// Голосовые и фото: модель в цепочке их не видит, поэтому по желанию владельца (MEDIA_MODEL) файл уходит отдельной модели,
// и вместо пометки «[голосовое сообщение]» ответ строится по расшифровке или описанию. Файл при этом попадает провайдеру.
import type { Api } from 'grammy';
import { cut } from './checks.ts';
import { chatSpec, envKey, parseModelId } from './llm.ts';

export type MediaKind = 'voice' | 'photo';

export interface MediaRef {
  kind: MediaKind;
  fileId: string;
  mime: string;
  /** Длительность голосового, секунд. */
  duration?: number;
  /** Размер файла по данным Telegram, байт. */
  size?: number;
}

/** Расшифровка или описание вложения. Если разобрать нельзя, бросает ошибку с понятной причиной: она попадёт владельцу в черновик. */
export type Understand = (api: Api, ref: MediaRef) => Promise<string | null>;

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_VOICE_SECONDS = 120;

interface RawMessage {
  text?: string;
  voice?: { file_id: string; duration?: number; mime_type?: string; file_size?: number };
  photo?: { file_id: string; width: number; height: number; file_size?: number }[];
}

/** Что из сообщения можно отдать на разбор: только голосовое и фото без текста. Остальное остаётся пометкой. */
export function mediaRef(msg: RawMessage): MediaRef | undefined {
  if (msg.text) return undefined;
  if (msg.voice) return { kind: 'voice', fileId: msg.voice.file_id, mime: msg.voice.mime_type ?? 'audio/ogg', duration: msg.voice.duration, size: msg.voice.file_size };
  if (msg.photo?.length) {
    // Размеры идут от малого к большому: берём самый крупный из разумных, мелочь теряет текст на снимке.
    const fit = msg.photo.filter((p) => p.width <= 1600 && p.height <= 1600);
    const best = fit.at(-1) ?? msg.photo[0];
    if (best) return { kind: 'photo', fileId: best.file_id, mime: 'image/jpeg', size: best.file_size };
  }
  return undefined;
}

const VOICE_PROMPT = 'Расшифруй голосовое сообщение дословно, на языке говорящего. Верни только текст расшифровки, без пояснений. Если речи нет, верни пустую строку.';
const PHOTO_PROMPT = 'Опиши, что на изображении, одним-двумя предложениями. Если на нём есть текст, перепиши его. Верни только описание, без вступлений.';

export interface UnderstandOptions {
  /** «gemini:имя-модели» или «openai:имя-модели». Функция нужна, чтобы модель выбиралась в момент разбора: владелец включает его кнопкой. */
  model: string | (() => string | undefined);
  token: string;
  customBaseUrl?: string;
  keys?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  log?: (message: string) => void;
  timeoutMs?: number;
}

/** Модель разбора на этот момент. Нет модели — разбор выключен. */
function resolveModel(opts: UnderstandOptions): string {
  const model = typeof opts.model === 'function' ? opts.model() : opts.model;
  if (!model) throw new Error('разбор голосовых и фото выключен');
  return model;
}

async function readJson(res: Response): Promise<unknown> {
  const body = await res.text();
  if (!res.ok) {
    // В ошибку идёт только короткая причина из поля error.message: тело ответа может эхом вернуть кусок присланного файла.
    let reason = '';
    try {
      const m = (JSON.parse(body) as { error?: { message?: unknown } | string }).error;
      reason = typeof m === 'string' ? m : typeof m?.message === 'string' ? m.message : '';
    } catch {
      // тело не JSON: оставляем один статус
    }
    throw new Error(`HTTP ${res.status}${reason ? `: ${cut(reason.replace(/\s+/g, ' '), 120)}` : ''}`);
  }
  return JSON.parse(body) as unknown;
}

/** Описание или расшифровка файла выбранным провайдером. Бросает ошибку, если провайдер так не умеет. */
export async function describeBytes(ref: MediaRef, bytes: Buffer, opts: UnderstandOptions): Promise<string> {
  const { provider, model } = parseModelId(resolveModel(opts));
  const key = opts.keys ? opts.keys[provider] : envKey(provider);
  const fetchFn = opts.fetchFn ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 40_000);
  const prompt = ref.kind === 'voice' ? VOICE_PROMPT : PHOTO_PROMPT;
  const data = bytes.toString('base64');

  if (provider === 'gemini') {
    if (!key) throw new Error('нет ключа GEMINI_API_KEY');
    // Родной метод Gemini: он принимает и звук, и картинки одним видом запроса.
    const res = await fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: ref.mime, data } }] }], generationConfig: { temperature: 0, maxOutputTokens: 800 } }),
      signal,
    });
    const json = (await readJson(res)) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
  }

  if (provider === 'anthropic') {
    if (ref.kind === 'voice') throw new Error('anthropic не расшифровывает голосовые: для них нужен gemini или openai');
    if (!key) throw new Error('нет ключа ANTHROPIC_API_KEY');
    const res = await fetchFn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 600, temperature: 0, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: ref.mime, data } }, { type: 'text', text: prompt }] }] }),
      signal,
    });
    const json = (await readJson(res)) as { content?: { type?: string; text?: string }[] };
    return (json.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('').trim();
  }

  if (provider === 'openai' && ref.kind === 'voice') {
    if (!key) throw new Error('нет ключа OPENAI_API_KEY');
    const form = new FormData();
    form.append('model', model);
    form.append('file', new Blob([new Uint8Array(bytes)], { type: ref.mime }), 'voice.ogg');
    const res = await fetchFn('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal });
    const json = (await readJson(res)) as { text?: string };
    return (json.text ?? '').trim();
  }

  // Остальные OpenAI-совместимые провайдеры умеют картинки, но не звук.
  const spec = chatSpec(provider, opts.customBaseUrl);
  if (!spec) throw new Error(`провайдер «${provider}» для MEDIA_MODEL не подходит: нужен gemini, openai, anthropic (фото), openrouter, ollama или custom (фото)`);
  if (ref.kind === 'voice') throw new Error(`${provider} не расшифровывает голосовые: для них нужен gemini или openai`);
  if (!key && !spec.keyless) throw new Error(`нет ключа ${provider.toUpperCase()}_API_KEY`);
  const res = await fetchFn(spec.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 600,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:${ref.mime};base64,${data}` } }] }],
      ...(spec.extra ?? {}),
    }),
    signal,
  });
  const json = (await readJson(res)) as { choices?: { message?: { content?: unknown } }[] };
  const content = json.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content.trim() : '';
}

/** Скачивает файл у Telegram и отдаёт его на разбор. Ссылка на файл содержит токен бота: в логи она не попадает. */
export function makeUnderstand(opts: UnderstandOptions): Understand {
  const fetchFn = opts.fetchFn ?? fetch;
  return async (api, ref) => {
    resolveModel(opts);
    // Причины называем прямо: они попадают в черновик владельцу, и «не вышло» без объяснения ничего не говорит.
    if (ref.kind === 'voice' && (ref.duration ?? 0) > MAX_VOICE_SECONDS) throw new Error(`голосовое длиннее ${MAX_VOICE_SECONDS} секунд, такое не разбираю`);
    if ((ref.size ?? 0) > MAX_BYTES) throw new Error('файл больше 5 МБ, такой не разбираю');
    const file = await api.getFile(ref.fileId);
    if (!file.file_path) throw new Error('Telegram не дал путь к файлу (возможно, файл больше 20 МБ)');
    const res = await fetchFn(`https://api.telegram.org/file/bot${opts.token}/${file.file_path}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Telegram не отдал файл: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new Error('файл больше 5 МБ, такой не разбираю');
    const text = await describeBytes(ref, bytes, opts);
    if (!text) throw new Error(ref.kind === 'voice' ? 'в голосовом не нашлось речи' : 'модель не описала изображение');
    return cut(text, 1500);
  };
}
