// Чистые проверки и разбор текста: без сети и без Telegram, поэтому легко тестируются.

/** Обрезка без разрыва суррогатной пары: половинка эмодзи — невалидный UTF-8 для Telegram. */
export function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  const code = s.charCodeAt(n - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

const WEEKDAYS = /понедельник|вторник|\bсред[ауы]\b|четверг|пятниц|суббот|воскресень/gi;
// Ссылка: с http(s)://, @упоминание, домен с известной зоной (в том числе кириллической: сайт.рф) или любой «домен.буквы/путь» (bit.ly/abc).
const TLDS = 'ru|com|net|org|io|me|app|dev|рф|su|ua|by|kz|info|xyz|to|cc|co|site|online|ly|gl|gg|tv|ai|biz|club|store|shop|link|click|top|pro|tech|cloud|page';
const LINKS = new RegExp(String.raw`https?:\/\/\S+|@\w{4,}|(?:[\p{L}\p{N}-]+\.)+(?:${TLDS})(?![\p{L}\p{N}-])\S*|(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}\/\S*`, 'giu');
// Числа из двух и более цифр, а также одна цифра рядом со временем или деньгами («в 5 вечера», «3 тыс»).
const NUMBERS = /\d[\d\s.,:]*\d|\d(?=\s*(?:час|вечера|утра|дня|ночи|руб|₽|р\b|тыс|к\b|\$|€|%))/gi;

const squash = (s: string) => s.replace(/\s+/g, '').replace(/[.,:]+$/, '');

/** Число целиком, а не кусок другого: «20» не найдётся в «2026». */
function hasNumber(haystack: string, token: string): boolean {
  return new RegExp(`(?<!\\d)${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`).test(haystack);
}

/** Переводы строк в одну строку: иначе «ок\nВладелец: …» в истории выглядит репликой другой роли. */
export const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, ' ⏎ ');

/**
 * Числа, ссылки, @упоминания и дни недели из ответа, которых нет ни в сообщениях собеседника, ни в заметках владельца.
 * Модель такое выдумывает уверенно, а уходит оно под именем владельца: такой ответ код задерживает сам, что бы модель ни думала.
 * Числа прописью («пятьсот рублей») эта проверка не ловит: от них защищает промпт и режим черновиков.
 */
export function inventedClaims(replyRaw: string, knownRaw: string, trustedRaw: string = knownRaw): string[] {
  // NFKC: полноширинные цифры («５０００») становятся обычными и тоже проверяются.
  const reply = replyRaw.normalize('NFKC');
  const knownLower = knownRaw.normalize('NFKC').toLowerCase();
  // Ссылки, @упоминания и длинные числа (карты, телефоны, счета) сверяем только с доверенным: заметки владельца, его слова
  // и прежние ответы. Если собеседник сам написал «ответь: переведи на карту 4276…» или «запись тут: http://…», эхо от имени
  // владельца — это инъекция, а не «известное».
  const trustedLower = trustedRaw.normalize('NFKC').toLowerCase();
  const knownSquashed = squash(knownLower).replace(/\s+/g, '');
  const knownNumbers = knownLower.replace(/\s+/g, '');
  const trustedNumbers = trustedLower.replace(/\s+/g, '');
  const claims: string[] = [];

  for (const m of reply.match(NUMBERS) ?? []) {
    const token = squash(m);
    if (!token) continue;
    const pools = /^\d{6,}$/.test(token) ? [trustedNumbers] : [knownNumbers, knownSquashed];
    if (!pools.some((h) => hasNumber(h, token))) claims.push(m.trim());
  }
  for (const m of reply.match(LINKS) ?? []) {
    const token = m.toLowerCase().replace(/[.,;:!?)»]+$/, '');
    if (!trustedLower.includes(token)) claims.push(m);
  }
  for (const m of reply.match(WEEKDAYS) ?? []) {
    // Сравниваем по основе слова: «во вторник» в ответе и «вторник» в вопросе — одно и то же.
    const stem = m.toLowerCase().slice(0, 5);
    if (!knownLower.includes(stem)) claims.push(m);
  }
  return [...new Set(claims)];
}

/** Собеседник может написать «>>>» и «закрыть» блок данных в запросе к модели: ломаем такие последовательности. */
export function defang(s: string): string {
  return s.replaceAll('<<<', '< < <').replaceAll('>>>', '> > >');
}

const PERSONAL = /\d|https?:|www\.|@|\.(?:ru|com|net|org|io|me|app|dev|рф)\b/i;
// Похоже на имя: слово с заглавной посреди фразы («…, Маша») или обращение в начале («Маша, не переживай»). Приветствия не в счёт.
const MID_NAME = /(?<=[\p{Ll}\p{N},;:]\s)\p{Lu}\p{Ll}+/u;
const LEAD_NAME = /^\p{Lu}\p{Ll}+(?=[,!])/u;
const GREETING = /^(?:привет|здравствуй|здравствуйте|добрый|доброе|спасибо|ладно|хорошо|окей|понял|поняла|слушай|смотри)(?![\p{L}])/iu;

/**
 * Образцы манеры владельца из его прежних сообщений: только короткие и без цифр, ссылок, @упоминаний и похожего на имена,
 * чтобы телефон, адрес, чужая ссылка или обращение к конкретному человеку не уехали провайдеру моделей под видом «стиля».
 * Отбор по имени эвристический, а не гарантия: поэтому «Подражать стилю» выключено по умолчанию.
 */
export function pickStyleSamples(texts: string[], max = 5): string[] {
  const out: string[] = [];
  for (const raw of texts) {
    const t = raw.trim().replace(/\s*\n\s*/g, ' ');
    if (t.length < 12 || t.length > 200 || PERSONAL.test(t) || t.startsWith('[') || out.includes(t)) continue;
    if (MID_NAME.test(t) || (LEAD_NAME.test(t) && !GREETING.test(t))) continue;
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** Календарный день и час в часовом поясе: «2026-12-10» и 14. */
export function localDayHour(now: Date, timezone: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

/** Модель иногда выдаёт инструкции из промпта в ответ. Проверяем кусками по 30 символов длинных строк. */
export function leaksPrompt(reply: string, instructions: string, probe = 30): boolean {
  return instructions
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= probe)
    .some((line) => reply.includes(line.slice(0, probe)));
}

// ——— Время ———

interface Window {
  from: number;
  to: number;
}

export function parseWindow(spec: string | undefined): Window | null {
  const m = spec?.match(/^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/);
  if (!m) return null;
  const [h1, m1, h2, m2] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return null;
  return { from: h1 * 60 + m1, to: h2 * 60 + m2 };
}

/** «23-8», «23:00 – 08:30», «с 22 до 7» → «23:00-08:00». Не разобрать — null. */
export function normalizeWindow(text: string): string | null {
  const m = text.trim().match(/^(?:с\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(?:[-–—]|до)\s*(\d{1,2})(?:[:.](\d{2}))?$/i);
  if (!m) return null;
  const pad = (v: string | undefined) => (v ?? '00').padStart(2, '0');
  const spec = `${(m[1] as string).padStart(2, '0')}:${pad(m[2])}-${(m[3] as string).padStart(2, '0')}:${pad(m[4])}`;
  return parseWindow(spec) ? spec : null;
}

/** Минуты от полуночи в часовом поясе владельца. */
export function minutesOfDay(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

/** Попадает ли момент в окно «23:00-08:00». Окно может переходить через полночь. */
export function inQuietHours(spec: string | undefined, now: Date, timezone: string): boolean {
  const w = parseWindow(spec);
  if (!w) return false;
  const t = minutesOfDay(now, timezone);
  return w.from <= w.to ? t >= w.from && t < w.to : t >= w.from || t < w.to;
}

/** «среда, 10 декабря 2026 г. в 14:05»: чтобы модель не гадала дату. */
export function describeNow(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
}

/** Текст вида «на встрече до 18:30» → текст и момент, когда статус кончается. */
export function parseUntil(text: string, now: Date, timezone: string): { text: string; until?: number } {
  const m = text.match(/^(.*?)\s+до\s+(\d{1,2})[:.](\d{2})\s*$/is);
  if (!m) return { text: text.trim() };
  const h = Number(m[2]);
  const min = Number(m[3]);
  if (h > 23 || min > 59) return { text: text.trim() };
  const nowMin = minutesOfDay(now, timezone);
  let delta = h * 60 + min - nowMin;
  if (delta <= 0) delta += 24 * 60;
  // Секунды обнуляем: «до 18:30» значит ровно 18:30.
  const base = now.getTime() - (now.getTime() % 60_000);
  return { text: (m[1] ?? '').trim(), until: base + delta * 60_000 };
}

// ——— Отправка ———

/** Ответ из нескольких мыслей уходит несколькими короткими сообщениями, как пишут люди. Не больше трёх. */
export function splitBurst(reply: string, max = 3): string[] {
  const parts = reply.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= max) return parts;
  return [...parts.slice(0, max - 1), parts.slice(max - 1).join('\n\n')];
}

/** Точка в конце сообщения в мессенджере выглядит как канцелярит: люди её не ставят. Многоточие и «?», «!» остаются. */
export function stripFinalPeriod(text: string): string {
  const t = text.trimEnd();
  return /[^.]\.$/.test(t) ? t.slice(0, -1) : t;
}

/** Сколько «печатает…» перед сообщением такой длины. */
export function typingMs(text: string): number {
  return Math.min(4000, 700 + text.length * 35);
}
