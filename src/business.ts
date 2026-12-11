// Входящие сообщения личного аккаунта: Telegram присылает их боту как business_message.
import type { Api, Bot } from 'grammy';
import { cut, inQuietHours, describeNow, pickStyleSamples, typingMs } from './checks.ts';
import { chatMode, effectiveMode, getBusy, getChatNote, getMimicStyle, getQuiet, getSpeakAs, getTakeoverHours, mediaEnabled, notifyOwner, takeoverActive } from './app.ts';
import type { Deps } from './app.ts';
import { decide } from './decide.ts';
import type { Outcome } from './decide.ts';
import { offerDraft } from './drafts.ts';
import { mediaRef } from './media.ts';
import type { MediaRef } from './media.ts';

interface Item {
  msgId: number;
  text: string;
  ts: number;
  /** Голосовое или фото, которое можно разобрать моделью (если включён MEDIA_MODEL). */
  media?: MediaRef;
}

interface Pending {
  key: string;
  chatId: number;
  connId: string;
  label: string;
  items: Item[];
  /** Когда начали собирать пачку: от этого считается потолок ожидания. */
  since: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Столько после ответа бота держится удлинённое окно ожидания, и столько максимум пачка копится от первого сообщения. */
const FOLLOWUP_WINDOW_MS = 120_000;
const MAX_HOLD_MS = 90_000;

const MEDIA_MAX_ITEMS = 3;
const MEDIA_MAX_MS = 60_000;

interface Conn {
  ok: boolean;
  canReply: boolean;
  canRead: boolean;
}

/** Что прислали вместо текста: модель вложений не видит, но должна понимать, что оно было. */
export function describeContent(msg: {
  text?: string;
  caption?: string;
  voice?: unknown;
  audio?: unknown;
  photo?: unknown;
  video?: unknown;
  video_note?: unknown;
  sticker?: { emoji?: string };
  document?: unknown;
  location?: unknown;
  contact?: unknown;
  poll?: unknown;
}): string {
  if (msg.text) return msg.text;
  const cue = msg.voice ? '[голосовое сообщение]'
    : msg.audio ? '[аудио]'
    : msg.photo ? '[фото]'
    : msg.video ? '[видео]'
    : msg.video_note ? '[видеокружок]'
    : msg.sticker ? `[стикер ${msg.sticker.emoji ?? ''}]`.replace(' ]', ']')
    : msg.document ? '[файл]'
    : msg.location ? '[геолокация]'
    : msg.contact ? '[контакт]'
    : msg.poll ? '[опрос]'
    : '[вложение]';
  return msg.caption ? `${cue} ${msg.caption}` : cue;
}

function personLabel(from: { first_name: string; last_name?: string; username?: string; id: number }): string {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return name || (from.username ? `@${from.username}` : `id ${from.id}`);
}

export interface Business {
  /** Сразу обработать всё, что ждёт окна склейки, и дождаться конца. Нужно тестам и остановке. */
  flush: () => Promise<void>;
}

/**
 * Сколько ждать тишины перед ответом. Сразу после нашего ответа собеседник часто досыпает по слову, и на каждое слово
 * отвечать не нужно: окно растёт до `followUpMs`. Потолок (`MAX_HOLD_MS` с первого сообщения пачки) не даёт тянуть бесконечно.
 */
export function waitDelay(coalesceMs: number, followUpMs: number, lastAnswerAt: number | undefined, since: number, now: number): number {
  if (lastAnswerAt === undefined || now - lastAnswerAt >= FOLLOWUP_WINDOW_MS) return coalesceMs;
  return Math.max(coalesceMs, Math.min(followUpMs, since + MAX_HOLD_MS - now));
}

export function registerBusiness(bot: Bot, d: Deps): Business {
  const conns = new Map<string, Conn>();
  const pending = new Map<string, Pending>();
  const inflight = new Set<Promise<void>>();
  // Чаты, в которых ответ уже готовится: второй параллельный ответ дал бы двойное «здравствуйте».
  const running = new Set<string>();
  // Чаты, где владелец написал сам, пока бот ещё готовил ответ: этот ответ уже не нужен, даже если уступка выключена.
  const ownerWrote = new Set<string>();
  // Когда бот в последний раз ответил или принёс черновик в чате: если собеседник сыплет по слову, второй ответ ждёт тишины подольше.
  const lastAnswerAt = new Map<string, number>();

  /** Есть ли в чате свежий черновик, который владелец ещё не обработал (старше суток уже не отправить, он не считается). */
  const hasWaitingDraft = (chatKey: string): boolean => d.store.pendingDrafts().some((x) => x.chatKey === chatKey && d.now().getTime() - x.createdAt < 23 * 3_600_000);

  const track = (p: Promise<void>) => {
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  };

  async function resolveConn(api: Api, id: string): Promise<Conn | undefined> {
    const cached = conns.get(id);
    if (cached) return cached;
    try {
      const c = await api.getBusinessConnection(id);
      const conn: Conn = { ok: c.user.id === d.config.ownerId && c.is_enabled, canReply: c.rights?.can_reply === true, canRead: c.rights?.can_read_messages === true };
      conns.set(id, conn);
      if (conn.ok) d.store.set('conn_id', id);
      return conn;
    } catch (e) {
      d.log(`getBusinessConnection не удался: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  }

  // ——— Подключение и отключение ———
  bot.on('business_connection', async (ctx) => {
    const c = ctx.businessConnection;
    if (c.user.id !== d.config.ownerId) {
      // Чужой аккаунт тоже может выбрать бота секретарём: принимаем сообщения только от владельца.
      conns.set(c.id, { ok: false, canReply: false, canRead: false });
      await notifyOwner(ctx.api, d, `⚠️ Аккаунт «${personLabel(c.user)}» подключил этого бота как секретаря. Я его игнорирую: работаю только с твоим аккаунтом.`, { loud: true });
      return;
    }
    const conn: Conn = { ok: c.is_enabled, canReply: c.rights?.can_reply === true, canRead: c.rights?.can_read_messages === true };
    conns.set(c.id, conn);
    d.store.set('conn_id', c.id);
    if (!c.is_enabled) {
      await notifyOwner(ctx.api, d, '🔌 Секретарь отключён от аккаунта. Подключить снова: Настройки → Telegram Business → Чат-боты.');
      return;
    }
    const warnings = [!conn.canReply && 'нет права «Отвечать на сообщения»: я смогу только присылать черновики, отправить их не выйдет', !conn.canRead && 'нет права «Отмечать прочитанными»: галочки прочтения не ставлю'].filter(Boolean);
    await notifyOwner(ctx.api, d, ['✅ Секретарь подключён.', ...warnings.map((w) => `⚠️ ${w}`), '', 'Меню: /start'].join('\n'), { loud: true });
  });

  // ——— Входящие ———
  bot.on('business_message', async (ctx) => {
    const msg = ctx.businessMessage;
    const connId = msg.business_connection_id;
    if (!connId) return;
    // Наши собственные ответы Telegram присылает обратно: без этой проверки каждый из них выглядел бы как «владелец вмешался».
    if (msg.sender_business_bot) return;
    const conn = await resolveConn(ctx.api, connId);
    if (!conn?.ok) return;
    if (d.store.get('conn_id') !== connId) d.store.set('conn_id', connId);

    const key = String(msg.chat.id);
    if (effectiveMode(d, key) === 'off') return;
    const ts = msg.date * 1000;
    const text = describeContent(msg);

    if (msg.from?.id === d.config.ownerId) {
      takeover(key, text, ts);
      return;
    }
    // Другие боты в личке с тобой — повод для бесконечной перепалки: молчим.
    if (!msg.from || msg.from.is_bot) return;

    const label = personLabel(msg.from);
    // Имя нужно только владельцу (панель чата, черновики) и в модель не уходит.
    d.store.set(`label:${key}`, label);
    let p = pending.get(key);
    if (!p) {
      p = { key, chatId: msg.chat.id, connId, label, items: [], since: d.now().getTime() };
      pending.set(key, p);
    }
    p.items.push({ msgId: msg.message_id, text, ts, media: mediaEnabled(d) ? mediaRef(msg) : undefined });
    arm(p);
  });

  // Правка до ответа меняет то, на что мы отвечаем.
  bot.on('edited_business_message', (ctx) => {
    const msg = ctx.editedBusinessMessage;
    const p = pending.get(String(msg.chat.id));
    const item = p?.items.find((i) => i.msgId === msg.message_id);
    if (item) {
      item.text = describeContent(msg);
      item.media = mediaEnabled(d) ? mediaRef(msg) : undefined;
    }
  });

  // Удалили до ответа — отвечать не на что.
  bot.on('deleted_business_messages', (ctx) => {
    const del = ctx.deletedBusinessMessages;
    const key = String(del.chat.id);
    const p = pending.get(key);
    if (!p) return;
    p.items = p.items.filter((i) => !del.message_ids.includes(i.msgId));
    if (!p.items.length) {
      clearTimeout(p.timer);
      pending.delete(key);
    }
  });

  function arm(p: Pending): void {
    clearTimeout(p.timer);
    p.timer = setTimeout(() => track(run(p.key)), waitMs(p));
  }

  /** Сколько ждать тишины перед ответом: см. `waitDelay`. */
  const waitMs = (p: Pending): number => waitDelay(d.config.coalesceMs, d.config.followUpMs, lastAnswerAt.get(p.key), p.since, d.now().getTime());

  /** Владелец написал в чат сам: бот отменяет свой ответ и молчит там, пока разговор не затихнет. */
  function takeover(key: string, text: string, ts: number): void {
    ownerWrote.add(key);
    d.store.addMessage(key, 'owner', text, ts);
    d.store.set(`takeover:${key}`, String(d.now().getTime()));
    // Владелец ответил сам: ждущие черновики в этом чате уже ни к чему.
    d.store.closeDraftsFor(key);
    const p = pending.get(key);
    if (p) {
      clearTimeout(p.timer);
      pending.delete(key);
      for (const i of p.items) d.store.addMessage(key, 'them', i.text, i.ts);
    }
  }

  async function run(key: string): Promise<void> {
    const p = pending.get(key);
    if (!p) return;
    if (running.has(key)) {
      // Предыдущий ответ ещё готовится: новые сообщения подождут и уйдут отдельным запросом после него.
      arm(p);
      return;
    }
    pending.delete(key);
    clearTimeout(p.timer);
    running.add(key);
    try {
      await process(p);
    } catch (e) {
      d.log(`ошибка обработки чата: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      running.delete(key);
    }
  }

  async function process(p: Pending): Promise<void> {
    ownerWrote.delete(p.key);
    const api = bot.api;
    const now = d.now();
    // Файл отдаём на разбор, только если бот вообще будет отвечать в этом чате: иначе он зря уйдёт провайдеру.
    const media = effectiveMode(d, p.key) !== 'off' && !takeoverActive(d, p.key) ? await understandMedia(api, p) : { state: 'none' as const, why: '' };
    const incoming = p.items.map((i) => i.text).join('\n');
    const history = d.store.history(p.key, 14);
    // Сообщения собеседника сохраняем в любом случае: и если ответ не понадобился, они нужны следующему разговору.
    for (const i of p.items) d.store.addMessage(p.key, 'them', i.text, i.ts);

    let mode = effectiveMode(d, p.key);
    if (mode === 'off') return;
    // В этом чате уже ждёт черновик: новое сообщение продолжает тот же разговор, и сам бот отвечать поверх него не должен.
    const waiting = hasWaitingDraft(p.key);
    const downgraded = waiting && mode === 'auto';
    if (downgraded) mode = 'draft';
    if (takeoverActive(d, p.key)) {
      d.store.addEvent({ ts: now.getTime(), chatKey: p.key, label: p.label, kind: 'takeover', model: '', reason: `ты недавно писал в этом чате сам, бот молчит до ${getTakeoverHours(d)} ч (вернуть: панель чата)` });
      return;
    }

    const capReached = d.store.countRepliesSince(p.key, now.getTime() - 3_600_000) >= d.config.maxRepliesPerHour;
    const quiet = inQuietHours(getQuiet(d), now, d.config.timezone);
    const speakAs = getSpeakAs(d);
    // Манера владельца: только в режиме «как я» и только если он это включил. Образцы — его прежние короткие сообщения без цифр и ссылок.
    const styleSamples = speakAs === 'owner' && getMimicStyle(d) ? pickStyleSamples(d.store.recentOwnerTexts(60, now.getTime() - d.config.historyDays * 86_400_000)) : undefined;
    // Пока модель думает, собеседник видит «печатает…». Только в режиме «Авто»: в «Черновиках» бот ничего не отправит.
    const stopTyping = mode === 'auto' ? startTyping(api, p) : () => {};
    let outcome: Outcome;
    try {
      outcome = await decide({
        ask: d.ask,
        prompt: { speakAs, ownerName: d.config.ownerName, now: describeNow(now, d.config.timezone), busy: getBusy(d), quiet, facts: d.facts(), chatNote: getChatNote(d, p.key), styleSamples },
        history,
        incoming,
        mode,
        capReached,
        // С включённым разбором любой ответ на голосовое или фото уходит черновиком: и когда разобрать удалось (расшифровка неточна),
        // и когда нет (иначе всё держалось бы на том, что модель сама выберет «hold» по пометке).
        waitingDraft: downgraded,
        forceDraft: media.state === 'understood' ? 'ответ построен по расшифровке голосового или описанию фото: модель могла ошибиться' : media.state === 'failed' ? `голосовое или фото не удалось разобрать${media.why ? `: ${cut(media.why, 150)}` : ''}` : media.state === 'disabled' ? 'голосовое или фото: разбор выключен, включить можно в ⚙️ Настройки → 🎙 Голосовые и фото' : undefined,
      });
    } finally {
      stopTyping();
    }
    d.log(`чат ${p.key}: ${outcome.kind}${'model' in outcome ? ` (${outcome.model})` : ''}`);
    d.store.addEvent({
      ts: now.getTime(),
      chatKey: p.key,
      label: p.label,
      kind: outcome.kind === 'send' ? 'reply' : outcome.kind,
      model: 'model' in outcome ? outcome.model : '',
      reason: outcome.kind === 'draft' || outcome.kind === 'urgent' || outcome.kind === 'silence' ? outcome.why : outcome.kind === 'fail' ? 'ни одна модель не ответила за отведённое время' : '',
    });

    if ('relay' in outcome && outcome.relay) d.store.addNote(p.key, p.label, outcome.relay, now.getTime());
    await act(api, p, outcome, incoming, quiet);
    if (outcome.kind === 'send' || outcome.kind === 'draft') lastAnswerAt.set(p.key, d.now().getTime());
  }

  /**
   * Голосовые и фото вместо пометки заменяются расшифровкой или описанием. Сбой одного файла не мешает остальным:
   * тогда остаётся пометка, и модель, как и раньше, приносит черновик. Возвращает true, если хоть что-то удалось разобрать.
   */
  async function understandMedia(api: Api, p: Pending): Promise<{ state: 'none' | 'understood' | 'failed' | 'disabled'; why: string }> {
    if (!mediaEnabled(d) || !d.understand) {
      // Разбор не включён, а голосовое или фото пришло: молча сдаваться нельзя, владелец должен узнать почему.
      const unparsed = p.items.some((i) => /^\[(голосовое сообщение|фото)\]/.test(i.text));
      return { state: unparsed ? 'disabled' : 'none', why: '' };
    }
    const items = p.items.filter((i) => i.media);
    if (!items.length) return { state: 'none', why: '' };
    let any = false;
    let why = '';
    const started = Date.now();
    // Чат занят, пока разбираются файлы: берём не больше трёх и не дольше минуты, остальные остаются пометкой.
    for (const i of items.slice(-MEDIA_MAX_ITEMS)) {
      if (!i.media || Date.now() - started > MEDIA_MAX_MS) break;
      try {
        const t = await d.understand(api, i.media);
        if (!t) continue;
        // Функция в replace: «$&» и «$'» в описании фото не должны подставлять куски исходной строки.
        i.text = i.media.kind === 'voice' ? `[голосовое сообщение, расшифровка: «${t}»]` : i.text.replace('[фото]', () => `[фото: ${t}]`);
        any = true;
      } catch (e) {
        // Текст файла и ответ провайдера в лог не пишем, только причину. Токен бота прячем на случай, если он попал в текст ошибки.
        const raw = e instanceof Error ? e.message : String(e);
        const msg = d.config.token ? raw.replaceAll(d.config.token, '***') : raw;
        d.log(`не удалось разобрать вложение: ${msg}`);
        why ||= msg;
      }
    }
    return { state: any ? 'understood' : 'failed', why };
  }

  async function act(api: Api, p: Pending, o: Outcome, incoming: string, quiet: boolean): Promise<void> {
    const last = p.items[p.items.length - 1];
    // Пока модель думала, владелец мог ответить в этом чате сам: ни ответ, ни черновик на старое сообщение уже не нужны.
    // Тревогу о срочном и сообщение о сбое это не отменяет.
    if ((o.kind === 'send' || o.kind === 'draft') && (ownerWrote.has(p.key) || takeoverActive(d, p.key))) {
      d.log(`чат ${p.key}: владелец ответил сам, пока готовился ответ`);
      d.store.addEvent({ ts: d.now().getTime(), chatKey: p.key, label: p.label, kind: 'takeover', model: '', reason: 'ты ответил сам, пока бот готовил ответ' });
      return;
    }
    switch (o.kind) {
      case 'fail': {
        // Не заваливаем владельца: одно сообщение о сбое не чаще раза в полчаса.
        const lastNotice = Number(d.store.get('fail_notice') ?? 0);
        if (d.now().getTime() - lastNotice < 30 * 60_000) return;
        d.store.set('fail_notice', String(d.now().getTime()));
        await notifyOwner(api, d, `😕 ${p.label} написал(а), а ни одна модель не ответила. Проверь меню → Состояние. Сообщение: ${cut(incoming, 300)}`);
        return;
      }
      case 'silence':
        await markRead(api, p, last?.msgId);
        return;
      case 'urgent':
        await alert(api, p, incoming, o.why, quiet);
        return;
      case 'draft':
        await offerDraft(api, d, { chatKey: p.key, chatId: p.chatId, connId: p.connId, label: p.label, incoming, reply: o.reply, reason: o.why, autoable: o.autoable ? (chatMode(d, p.key) === 'draft' ? 2 : 1) : 0 });
        return;
      case 'send': {
        const conn = conns.get(p.connId);
        if (conn && !conn.canReply) {
          await offerDraft(api, d, { chatKey: p.key, chatId: p.chatId, connId: p.connId, label: p.label, incoming, reply: o.parts.join('\n\n'), reason: 'у бота нет права отвечать' });
          return;
        }
        // Пока модель думала, мог появиться черновик на то же сообщение: тогда не отвечаем поверх него.
        if (hasWaitingDraft(p.key)) {
          await offerDraft(api, d, { chatKey: p.key, chatId: p.chatId, connId: p.connId, label: p.label, incoming, reply: o.parts.join('\n\n'), reason: 'в этом чате уже ждёт другой черновик' });
          return;
        }
        await markRead(api, p, last?.msgId);
        await deliver(api, p, o.parts, incoming);
        return;
      }
    }
  }

  /**
   * «Печатает…» у собеседника, пока бот готовит ответ. Telegram гасит индикатор через ~5 секунд, поэтому повторяем
   * каждые 4. Дольше 24 секунд не держим: человек так долго не печатает. Возвращает функцию остановки.
   */
  function startTyping(api: Api, p: Pending): () => void {
    const conn = conns.get(p.connId);
    if (!d.config.naturalTyping || !conn?.canReply) return () => {};
    let failed = false;
    const tick = () => {
      void api.sendChatAction(p.chatId, 'typing', { business_connection_id: p.connId }).catch((e) => {
        if (failed) return;
        failed = true;
        d.log(`не удалось показать «печатает…»: ${e instanceof Error ? e.message : String(e)}`);
      });
    };
    let ticks = 0;
    const timer = setInterval(() => {
      if (++ticks >= 6) clearInterval(timer);
      else tick();
    }, 4000);
    timer.unref();
    tick();
    return () => clearInterval(timer);
  }

  async function markRead(api: Api, p: Pending, msgId: number | undefined): Promise<void> {
    if (!msgId || !conns.get(p.connId)?.canRead) return;
    try {
      await api.readBusinessMessage(p.connId, p.chatId, msgId);
    } catch (e) {
      d.log(`не отметил прочитанным: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function deliver(api: Api, p: Pending, parts: string[], incoming: string): Promise<void> {
    for (const [i, part] of parts.entries()) {
      if (d.config.naturalTyping) {
        // Человек сначала замечает сообщение и только потом печатает.
        await d.sleep(i === 0 ? 1000 + Math.random() * 2500 : 400);
        await api.sendChatAction(p.chatId, 'typing', { business_connection_id: p.connId }).catch((e) => d.log(`не удалось показать «печатает…»: ${e instanceof Error ? e.message : String(e)}`));
        await d.sleep(typingMs(part));
      }
      // Пока «печатали», владелец мог написать сам.
      if (takeoverActive(d, p.key) || ownerWrote.has(p.key)) {
        d.log(`чат ${p.key}: владелец вмешался, ответ отменён`);
        return;
      }
      try {
        await api.sendMessage(p.chatId, part, { business_connection_id: p.connId });
      } catch (e) {
        d.log(`не отправилось: ${e instanceof Error ? e.message : String(e)}`);
        if (i === 0) {
          await offerDraft(api, d, { chatKey: p.key, chatId: p.chatId, connId: p.connId, label: p.label, incoming, reply: parts.join('\n\n'), reason: 'Telegram не принял сообщение' });
        }
        return;
      }
      // В историю — только то, что реально ушло.
      d.store.addMessage(p.key, 'bot', part, d.now().getTime());
    }
  }

  /** Тревога о срочном: со звуком, но не чаще двух раз на чат за шесть часов и четырёх за восемь в целом. */
  async function alert(api: Api, p: Pending, incoming: string, why: string, quiet: boolean): Promise<void> {
    const now = d.now().getTime();
    const recent = (key: string, window: number): number[] => {
      try {
        return (JSON.parse(d.store.get(key) ?? '[]') as number[]).filter((t) => now - t < window);
      } catch {
        return [];
      }
    };
    const perChat = recent(`ring:${p.key}`, 6 * 3_600_000);
    const overall = recent('ring:all', 8 * 3_600_000);
    const loud = perChat.length < 2 && overall.length < 4;
    if (loud) {
      d.store.set(`ring:${p.key}`, JSON.stringify([...perChat, now]));
      d.store.set('ring:all', JSON.stringify([...overall, now]));
    }
    await notifyOwner(api, d, `🚨 Похоже на срочное · ${p.label}${quiet ? ' (ночь)' : ''}\n\n${cut(incoming, 600)}\n\nПочему: ${why}\nЯ ничего не ответил(а).`, { loud });
  }

  return {
    flush: async () => {
      while (pending.size || inflight.size) {
        for (const p of [...pending.values()]) {
          clearTimeout(p.timer);
          track(run(p.key));
        }
        await Promise.all([...inflight]);
      }
    },
  };
}
