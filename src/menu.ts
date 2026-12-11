// Главное меню владельца: всё управление кнопками. Текст бот просит только там, где без него нельзя
// (статус, заметка, имя модели, правка черновика): после нажатия кнопки он сам спрашивает.
import type { Composer, Context } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { appendFact } from './facts.ts';
import { cut, describeNow, inQuietHours, normalizeWindow, parseUntil, parseWindow } from './checks.ts';
import { chatMode, effectiveMode, getBusy, getMediaModel, getMimicStyle, getModels, getQuiet, getSpeakAs, getTakeoverHours, globalMode, notifyOwner, setChatNote, takeoverActive } from './app.ts';
import type { Deps } from './app.ts';
import { digestText } from './digest.ts';
import { healthLines } from './health.ts';
import { draftKeyboard, draftText } from './drafts.ts';
import { addModels, chainSig, keyStatus, modelsView, registerModels } from './models-cmd.ts';
import { panelView, registerPanel } from './panel.ts';
import type { Mode } from './config.ts';

export type AwaitType = 'busy' | 'fact' | 'model' | 'edit' | 'quiet' | 'chatnote';

const YIELD_PRESETS: Record<string, number> = { off: 0, m30: 0.5, h2: 2, h6: 6 };

const yieldName = (hours: number): string => (hours <= 0 ? 'выключена' : hours < 1 ? `${Math.round(hours * 60)} мин` : `${hours} ч`);

const QUIET_PRESETS: Record<string, string> = { p1: '22:00-07:00', p2: '23:00-08:00', p3: '00:00-09:00' };

const MODE_NAME: Record<Mode, string> = { auto: 'сам отвечаю там, где безопасно', draft: 'всё приношу черновиком', off: 'выключен' };

const backKb = () => new InlineKeyboard().text('⬅️ В меню', 'n:main');

/** Что требует внимания в настройках: нет ключа у провайдера цепочки или не получилась резервная копия. Показывается значком на кнопке. */
function settingsAttention(d: Deps): boolean {
  return keyStatus(getModels(d)).some((l) => l.startsWith('❌') || l.startsWith('❓')) || Boolean(d.store.get('backup_error'));
}

/**
 * Главное меню: то, чем пользуются каждый день, и один вход в настройки. Всё, что настраивается раз и надолго
 * (голос, тихие часы, уступка, заметки, модели, подключение), лежит за кнопкой «Настройки».
 */
export function mainView(d: Deps): { text: string; kb: InlineKeyboard } {
  const busy = getBusy(d);
  const drafts = d.store.pendingDrafts().length;
  const notes = d.store.openNotes().length;
  const count = (n: number) => (n ? ` (${n})` : '');
  const kb = new InlineKeyboard()
    .text(`📝 Черновики${count(drafts)}`, 'n:drafts')
    .text(`📬 Передать${count(notes)}`, 'n:inbox')
    .row()
    .text('🚦 Статус', 'n:busy')
    .text('🎚 Режим', 'n:mode')
    .row()
    .text('📊 Сводка', 'n:digest')
    .text('📜 Журнал', 'n:log')
    .row()
    .text(`⚙️ Настройки${settingsAttention(d) ? ' ⚠️' : ''}`, 'n:settings');
  const voice = getSpeakAs(d) === 'owner' ? 'от твоего имени' : 'как секретарь';
  return { text: `Режим: ${MODE_NAME[globalMode(d)]}\nГоворю: ${voice}\nСтатус: ${busy ?? 'не задан'}`, kb };
}

/** Настройки: то, что меняется редко. Текущие значения видны сразу, не заходя на каждый экран. */
export function settingsView(d: Deps): { text: string; kb: InlineKeyboard } {
  const quiet = getQuiet(d);
  const hours = getTakeoverHours(d);
  const facts = d.facts().split('\n').filter((l) => l.trim()).length;
  const attention = settingsAttention(d) ? ' ⚠️' : '';
  const kb = new InlineKeyboard()
    .text('🗣 Как говорю', 'n:voice')
    .text('🌙 Тихие часы', 'n:quiet')
    .row()
    .text('✋ Уступка', 'n:yield')
    .text('📒 Заметки', 'n:facts')
    .row()
    .text(`🤖 Модели${attention}`, 'n:models')
    .text('🔌 Подключение и чаты', 'n:chats')
    .row()
    .text('🎙 Голосовые и фото', 'n:media')
    .text(`ℹ️ Состояние${attention}`, 'n:status')
    .row()
    .text('⬅️ В меню', 'n:main');
  const text = [
    '⚙️ Настройки: то, что меняется редко',
    '',
    `🗣 Говорю: ${getSpeakAs(d) === 'owner' ? 'как ты' : 'как секретарь'}${getSpeakAs(d) === 'owner' && getMimicStyle(d) ? ', подражаю стилю' : ''}`,
    `🌙 Тихие часы: ${quiet ?? 'выключены'}`,
    `✋ Уступка: ${yieldName(hours)}`,
    `📒 Заметок о тебе: ${facts}`,
    `🤖 Моделей в цепочке: ${getModels(d).length}`,
    `🎙 Голосовые и фото: ${getMediaModel(d) ? 'разбираю' : 'не разбираю'}`,
    attention ? '\n⚠️ Что-то требует внимания: открой «Состояние».' : '',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  return { text, kb };
}

/** Показывает экран: правит сообщение, из которого нажали кнопку, а если кнопки нет, присылает новое. */
export async function screen(ctx: Context, text: string, kb: InlineKeyboard): Promise<void> {
  if (ctx.callbackQuery) {
    await ctx.editMessageText(cut(text, 4000), { reply_markup: kb }).catch(() => {});
    return;
  }
  await ctx.reply(cut(text, 4000), { reply_markup: kb });
}

/** Просит у владельца текст: следующее его сообщение обработает handleAwaitedText. */
export async function prompt(ctx: Context, d: Deps, type: AwaitType, text: string, id?: number, key?: string): Promise<void> {
  d.store.set('await', JSON.stringify({ type, id, key }));
  await screen(ctx, text, new InlineKeyboard().text('✖ Отмена', 'x:cancel'));
}

/** Если бот ждал от владельца текст, обрабатывает его и возвращает true. */
export async function handleAwaitedText(ctx: Context, d: Deps, text: string): Promise<boolean> {
  const raw = d.store.get('await');
  if (!raw) return false;
  d.store.del('await');
  let aw: { type: AwaitType; id?: number; key?: string };
  try {
    aw = JSON.parse(raw) as typeof aw;
  } catch {
    return false;
  }
  const value = text.trim();
  if (!value) return false;

  if (aw.type === 'busy') {
    const { text: status, until } = parseUntil(value, d.now(), d.config.timezone);
    d.store.set('busy', JSON.stringify({ text: status, until }));
    const when = until ? ` (до ${new Intl.DateTimeFormat('ru-RU', { timeZone: d.config.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(until)})` : '';
    await ctx.reply(`Запомнил: ${status}${when}`, { reply_markup: backKb() });
  } else if (aw.type === 'fact') {
    appendFact(d.config.factsPath, value);
    await ctx.reply('Записал в заметки.', { reply_markup: new InlineKeyboard().text('📒 К заметкам', 'n:facts').text('⬅️ Настройки', 'n:settings') });
  } else if (aw.type === 'quiet') {
    const window = normalizeWindow(value);
    if (!window) {
      d.store.set('await', JSON.stringify({ type: 'quiet' }));
      await ctx.reply('Не разобрал. Напиши время начала и конца, например 23:00-08:00 или с 22 до 7.', { reply_markup: new InlineKeyboard().text('✖ Отмена', 'x:cancel') });
      return true;
    }
    d.store.set('quiet', window);
    await ctx.reply(`Тихие часы: ${window} (${d.config.timezone}).`, { reply_markup: new InlineKeyboard().text('🌙 К тихим часам', 'n:quiet').text('⬅️ Настройки', 'n:settings') });
  } else if (aw.type === 'chatnote') {
    if (!aw.key) return false;
    setChatNote(d, aw.key, cut(value.replace(/\s*\n\s*/g, ' '), 300));
    const v = panelView(d, aw.key);
    await ctx.reply(`Записал. Бот увидит это, отвечая именно этому человеку.\n\n${v.text}`, { reply_markup: v.kb });
  } else if (aw.type === 'model') {
    const res = addModels(d, value);
    const v = modelsView(d);
    await ctx.reply(res.ok ? `${res.message}\n\n${v.text}` : `${res.message}\n\nПопробуй ещё раз: «➕ Добавить».`, { reply_markup: res.ok ? v.kb : new InlineKeyboard().text('🤖 К моделям', 'n:models').text('⬅️ Настройки', 'n:settings') });
  } else {
    const draft = aw.id === undefined ? undefined : d.store.getDraft(aw.id);
    if (!draft || draft.status !== 'pending') {
      await ctx.reply('Этот черновик уже обработан.', { reply_markup: backKb() });
      return true;
    }
    d.store.setDraftReply(draft.id, value);
    const updated = d.store.getDraft(draft.id);
    if (updated) await ctx.reply(draftText(updated, '📝 Исправленный черновик'), { reply_markup: draftKeyboard(updated.id) });
  }
  return true;
}

const KIND_NAME: Record<string, string> = {
  reply: '💬 ответил сам',
  draft: '📝 принёс черновик',
  silence: '🤫 промолчал',
  urgent: '🚨 поднял тревогу',
  fail: '😕 не смог: модели не ответили',
  takeover: '✋ уступил тебе',
  network: '🔌 связь с Telegram пропадала',
};

/** Что бот делал с последними сообщениями. Текст сообщений в журнале не хранится, только решение и причина. */
export function logText(d: Deps): string {
  const events = d.store.recentEvents(15);
  if (!events.length) {
    return '📜 Журнал пуст: бот пока не обработал ни одного сообщения.\n\nЕсли ты уже писал себе с другого аккаунта, а здесь пусто, значит, сообщения до бота не доходят. Проверь подключение в Настройки → Telegram Business → Чат-боты.';
  }
  const time = new Intl.DateTimeFormat('ru-RU', { timeZone: d.config.timezone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const lines = events.map((e) => {
    const model = e.model ? ` · ${e.model.replace(/^[a-z]+:/, '')}` : '';
    const reason = e.reason ? `\n   ${cut(e.reason, 160)}` : '';
    return `${time.format(e.ts)} · ${e.label}\n   ${KIND_NAME[e.kind] ?? e.kind}${model}${reason}`;
  });
  return `📜 Последние решения бота\n\n${lines.join('\n\n')}`;
}

const CHAT_MODE_ICON: Record<Mode, string> = { auto: '🤖', draft: '📝', off: '🔇' };

/** Подключён ли бот и в каких чатах он работает. Telegram не отдаёт боту список выбранных чатов, поэтому показываем те, откуда уже приходили сообщения. */
export async function chatsText(ctx: Context, d: Deps): Promise<string> {
  const lines = ['🔌 Подключение', ''];
  const connId = d.store.get('conn_id');
  if (!connId) {
    lines.push('Пока не видел ни одного подключения. Подключить: Настройки → Telegram Business → Чат-боты, выбрать этого бота.');
  } else {
    try {
      const c = await ctx.api.getBusinessConnection(connId);
      if (!c.is_enabled) {
        lines.push('Отключён: в настройках Telegram бот сейчас не выбран.');
      } else {
        lines.push('Подключён к твоему аккаунту.', `Отвечать на сообщения: ${c.rights?.can_reply ? 'можно' : 'нельзя (будут только черновики)'}`, `Отмечать прочитанными: ${c.rights?.can_read_messages ? 'можно' : 'нельзя'}`);
      }
    } catch {
      lines.push('Не получилось спросить Telegram о подключении. Последнее, что я знаю: оно было.');
    }
  }
  const since = d.now().getTime() - 30 * 86_400_000;
  const chats = d.store.chatsSince(since);
  lines.push('', 'Какие именно чаты выбраны, Telegram боту не сообщает (смотри Настройки → Telegram Business → Чат-боты). Ниже те, откуда за 30 дней приходили сообщения:', '');
  if (!chats.length) lines.push('пока никого');
  const day = new Intl.DateTimeFormat('ru-RU', { timeZone: d.config.timezone, day: '2-digit', month: '2-digit' });
  for (const ch of chats.slice(0, 30)) {
    const label = d.store.get(`label:${ch.chatKey}`) ?? `чат ${ch.chatKey}`;
    const mode = effectiveMode(d, ch.chatKey);
    const note = takeoverActive(d, ch.chatKey) ? ', уступил тебе' : chatMode(d, ch.chatKey) ? ', свой режим' : '';
    lines.push(`${CHAT_MODE_ICON[mode]} ${label} · ${day.format(ch.last)}${note}`);
  }
  if (chats.length) lines.push('', '🤖 отвечаю сам · 📝 только черновики · 🔇 молчу');
  return lines.join('\n');
}

function backupLine(d: Deps): string {
  if (!d.config.backupDir) return 'Резервные копии: не настроены (BACKUP_DIR)';
  const error = d.store.get('backup_error');
  if (error) return `⚠️ Резервная копия не удалась: ${cut(error, 120)}`;
  const last = Number(d.store.get('backup_last') ?? 0);
  if (!last) return `Резервные копии: ещё не делались, первая после ${d.config.backupHour}:00`;
  return `Резервная копия: ${new Intl.DateTimeFormat('ru-RU', { timeZone: d.config.timezone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(last)}`;
}

function statusText(d: Deps): string {
  const now = d.now();
  const window = getQuiet(d);
  const quiet = window
    ? parseWindow(window)
      ? `Тихие часы: ${window}${inQuietHours(window, now, d.config.timezone) ? ' (идут сейчас)' : ''}`
      : `⚠️ Тихие часы «${window}» не разобрать, нужен вид 23:00-08:00`
    : 'Тихие часы: нет';
  const chain = getModels(d);
  return [
    `Режим: ${MODE_NAME[globalMode(d)]} · говорю как: ${getSpeakAs(d) === 'secretary' ? 'секретарь' : 'ты'}`,
    `Сейчас: ${describeNow(now, d.config.timezone)}`,
    quiet,
    `Черновиков ждёт: ${d.store.pendingDrafts().length} · передать: ${d.store.openNotes().length}`,
    `Заметок о тебе: ${d.facts().split('\n').filter((l) => l.trim()).length}`,
    `Голосовые и фото: ${getMediaModel(d) ? `разбираю моделью ${getMediaModel(d)}` : 'не разбираю, приходят черновиком с пометкой'}`,
    backupLine(d),
    ...healthLines(d),
    '',
    'Модели по порядку:',
    ...chain.map((m, i) => `  ${i + 1}. ${m}`),
    ...keyStatus(chain),
  ].join('\n');
}

export function registerMenu(owner: Composer<Context>, d: Deps): void {
  registerModels(owner, d, (ctx, type, text) => prompt(ctx, d, type, text));
  registerPanel(owner, d, (ctx, key) => prompt(ctx, d, 'chatnote', 'Напиши пару слов об этом человеке одним сообщением, например: клиент, оплатил консультацию. Без имени и контактов: заметка уходит модели, когда она отвечает именно ему.', undefined, key));

  owner.callbackQuery('x:cancel', async (ctx) => {
    // Отмена возвращает туда, откуда пришёл вопрос: из настроек в настройки, из панели чата в панель, остальное в меню.
    let aw: { type?: AwaitType; key?: string } = {};
    try {
      aw = JSON.parse(d.store.get('await') ?? '{}') as typeof aw;
    } catch {
      // битое значение: просто вернёмся в меню
    }
    d.store.del('await');
    await ctx.answerCallbackQuery({ text: 'Отменил' });
    const v = aw.type === 'chatnote' && aw.key ? panelView(d, aw.key) : aw.type === 'fact' || aw.type === 'quiet' || aw.type === 'model' ? settingsView(d) : mainView(d);
    await screen(ctx, v.text, v.kb);
  });

  owner.callbackQuery(/^n:(\w+)(?::(\w+))?$/, async (ctx) => {
    const [, page, sub] = ctx.match as unknown as [string, string, string | undefined];
    // Любое нажатие в меню отменяет незавершённый ввод: иначе чужой текст попал бы не туда.
    d.store.del('await');

    if (page === 'main') {
      await ctx.answerCallbackQuery();
      const v = mainView(d);
      return screen(ctx, v.text, v.kb);
    }

    if (page === 'settings') {
      await ctx.answerCallbackQuery();
      const v = settingsView(d);
      return screen(ctx, v.text, v.kb);
    }

    if (page === 'mode') {
      if (sub === 'auto' || sub === 'draft' || sub === 'off') d.store.set('mode', sub);
      await ctx.answerCallbackQuery(sub ? { text: 'Режим изменён' } : undefined);
      const cur = globalMode(d);
      const mark = (m: Mode) => (m === cur ? '• ' : '');
      const kb = new InlineKeyboard()
        .text(`${mark('auto')}🤖 Авто`, 'n:mode:auto')
        .text(`${mark('draft')}📝 Черновики`, 'n:mode:draft')
        .text(`${mark('off')}🔇 Выкл`, 'n:mode:off')
        .row()
        .text('⬅️ В меню', 'n:main');
      return screen(ctx, `🎚 Режим работы\n\n🤖 Авто: сам отвечаю там, где ответ ни к чему не обязывает, остальное приношу черновиком.\n📝 Черновики: всё приношу тебе, сам ничего не отправляю. Безопасный старт.\n🔇 Выкл: молчу.\n\nСейчас: ${MODE_NAME[cur]}.\nДля отдельного человека режим меняется кнопками под его черновиком или в панели чата.`, kb);
    }

    if (page === 'voice') {
      if (sub === 'secretary' || sub === 'owner') d.store.set('speakas', sub);
      if (sub === 'style') d.store.set('style', getMimicStyle(d) ? 'off' : 'on');
      await ctx.answerCallbackQuery(sub ? { text: 'Готово' } : undefined);
      const cur = getSpeakAs(d);
      const mimic = getMimicStyle(d);
      const mark = (v: string) => (v === cur ? '• ' : '');
      const kb = new InlineKeyboard()
        .text(`${mark('secretary')}🤝 Секретарь`, 'n:voice:secretary')
        .text(`${mark('owner')}🙋 Как я`, 'n:voice:owner')
        .row()
        .text(`🎭 Подражать стилю: ${mimic ? 'вкл' : 'выкл'}`, 'n:voice:style')
        .row()
        .text('⬅️ Настройки', 'n:settings');
      return screen(
        ctx,
        `🗣 Как бот говорит с людьми\n\n🤝 Секретарь: представляется секретарём, о тебе говорит в третьем лице («владелец занят, я передам»).\n🙋 Как я: пишет от первого лица, будто это ты («сейчас занят, отвечу позже»). Если собеседник прямо спросит, человек ли это, бот не станет отрицать, что это автоответчик.\n\nСейчас: ${cur === 'owner' ? 'как я' : 'секретарь'}.\n\n🎭 Подражать стилю: в режиме «как я» бот видит до пяти твоих прежних коротких сообщений из любых чатов (без цифр, ссылок и @упоминаний), чтобы ловить тон. Эти фразы уходят провайдеру моделей. Сейчас: ${mimic ? 'включено' : 'выключено'}${cur === 'owner' ? '' : ' (действует только в режиме «как я»)'}.\n\nСовет: в режиме «как я» сначала оставь «Черновики» и посмотри, как звучат ответы.`,
        kb,
      );
    }

    if (page === 'media') {
      // MEDIA_MODEL из .env задан явно и главнее кнопки: тогда переключать нечего.
      const fixed = d.config.mediaModel;
      if (sub === 'toggle' && !fixed) d.store.set('media', d.store.get('media') === 'on' ? 'off' : 'on');
      await ctx.answerCallbackQuery(sub ? { text: 'Готово' } : undefined);
      const on = d.store.get('media') === 'on';
      const model = getMediaModel(d);
      const kb = new InlineKeyboard();
      if (!fixed) kb.text(on ? '🔇 Выключить' : '🎙 Включить', 'n:media:toggle').row();
      kb.text('⬅️ Настройки', 'n:settings');
      const state = fixed
        ? `включено через MEDIA_MODEL в .env: ${fixed}`
        : model
          ? `включено, разбирает ${model}`
          : on
            ? 'включено, но в цепочке нет модели Gemini: добавь её в «🤖 Модели» или задай MEDIA_MODEL в .env (например, openai или anthropic)'
            : 'выключено';
      return screen(
        ctx,
        `🎙 Голосовые и фото\n\nБез этого бот видит только пометку «[голосовое сообщение]» или «[фото]» и приносит черновик. Когда включено, бот скачивает файл и отдаёт его модели, а та расшифровывает речь или описывает картинку: тогда черновик получается по существу.\n\nСейчас: ${state}.\n\nЧто важно: файл целиком уходит провайдеру модели (для Gemini это Google). Каждое вложение — один запрос к модели. Берутся голосовые до двух минут и фото до 5 МБ, не больше трёх за раз. Ответ на голосовое или фото всегда уходит тебе черновиком: расшифровка бывает неточной.`,
        kb,
      );
    }

    if (page === 'yield') {
      if (sub && sub in YIELD_PRESETS) d.store.set('takeover_hours', String(YIELD_PRESETS[sub]));
      await ctx.answerCallbackQuery(sub ? { text: 'Готово' } : undefined);
      const cur = getTakeoverHours(d);
      const kb = new InlineKeyboard();
      for (const [key, hours] of Object.entries(YIELD_PRESETS)) kb.text(`${hours === cur ? '• ' : ''}${key === 'off' ? 'Выкл' : yieldName(hours)}`, `n:yield:${key}`);
      kb.row().text('⬅️ Настройки', 'n:settings');
      return screen(
        ctx,
        `✋ Уступка\n\nКогда ты сам пишешь в чат, бот отменяет свой ответ и молчит там заданное время, считая от твоего последнего сообщения. Так он не перебивает тебя.\n\nСейчас: ${yieldName(cur)}.\n\nЕсли «Выкл», бот не молчит после твоих сообщений, но ответ, который он готовил в тот момент, всё равно отменит. Вернуть бота в одном чате можно в панели чата: плашка управления ботом внутри чата.`,
        kb,
      );
    }

    if (page === 'quiet') {
      if (sub === 'set') {
        await ctx.answerCallbackQuery();
        return prompt(ctx, d, 'quiet', 'Напиши время начала и конца тихих часов, например 23:00-08:00 или с 22 до 7. Время по твоему часовому поясу.');
      }
      if (sub === 'off') d.store.set('quiet', 'off');
      else if (sub && QUIET_PRESETS[sub]) d.store.set('quiet', QUIET_PRESETS[sub] as string);
      await ctx.answerCallbackQuery(sub ? { text: 'Готово' } : undefined);
      const cur = getQuiet(d);
      const kb = new InlineKeyboard();
      for (const [key, w] of Object.entries(QUIET_PRESETS)) kb.text(`${w === cur ? '• ' : ''}${w.replace('-', '–')}`, `n:quiet:${key}`);
      kb.row().text('✏️ Своё время', 'n:quiet:set').text('🚫 Выключить', 'n:quiet:off').row().text('⬅️ Настройки', 'n:settings');
      const state = cur ? `${cur}${inQuietHours(cur, d.now(), d.config.timezone) ? ' (идут сейчас)' : ''}` : 'выключены';
      return screen(
        ctx,
        `🌙 Тихие часы\n\nСейчас: ${state}.\nЧасовой пояс: ${d.config.timezone}.\n\nВ тихие часы бот отвечает одной короткой строкой, что сообщение получено, и ничего не обещает. Уведомления от бота тебе приходят без звука. Тревога о срочном остаётся со звуком.`,
        kb,
      );
    }

    if (page === 'busy') {
      if (sub === 'clear') d.store.del('busy');
      if (sub === 'set') {
        await ctx.answerCallbackQuery();
        return prompt(ctx, d, 'busy', 'Напиши, чем ты занят. Секретарь скажет это собеседникам. Можно со временем окончания, например: на встрече до 18:30');
      }
      await ctx.answerCallbackQuery(sub === 'clear' ? { text: 'Статус снят' } : undefined);
      const busy = getBusy(d);
      const kb = new InlineKeyboard().text('✏️ Задать', 'n:busy:set');
      if (busy) kb.text('✅ Снять', 'n:busy:clear');
      kb.row().text('⬅️ В меню', 'n:main');
      return screen(ctx, `🚦 Статус\n\n${busy ? `Сейчас: ${busy}` : 'Не задан. Секретарь не говорит, чем ты занят.'}`, kb);
    }

    if (page === 'facts') {
      if (sub === 'add') {
        await ctx.answerCallbackQuery();
        return prompt(ctx, d, 'fact', 'Напиши одну заметку о себе одним сообщением, например: Работаю с 10 до 19 по будням. Секретарь будет опираться на неё.');
      }
      await ctx.answerCallbackQuery();
      const facts = d.facts().trim();
      return screen(
        ctx,
        `📒 Заметки о тебе\n\n${facts ? cut(facts, 3500) : 'Пока пусто. Без заметок секретарь не знает о тебе ничего и на вопросы отвечает «уточню у владельца».'}\n\nПравка и удаление: файл заметок на сервере.`,
        new InlineKeyboard().text('➕ Добавить', 'n:facts:add').row().text('⬅️ Настройки', 'n:settings'),
      );
    }

    if (page === 'inbox') {
      if (sub === 'done') d.store.closeNotes();
      const notes = d.store.openNotes();
      // Пусто: как у «Черновиков», только всплывающая подсказка, меню остаётся на месте и не подменяется пустым экраном.
      if (!sub && !notes.length) return ctx.answerCallbackQuery({ text: 'Передавать нечего' });
      await ctx.answerCallbackQuery(sub === 'done' ? { text: 'Отметил прочитанным' } : undefined);
      const kb = new InlineKeyboard();
      if (notes.length) kb.text('✅ Всё прочитано', 'n:inbox:done').row();
      kb.text('⬅️ В меню', 'n:main');
      return screen(ctx, notes.length ? `📬 Просили передать\n\n${notes.map((n) => `• ${n.label}: ${n.text}`).join('\n')}` : '📬 Передавать нечего.', kb);
    }

    if (page === 'drafts') {
      const list = d.store.pendingDrafts();
      await ctx.answerCallbackQuery({ text: list.length ? `Черновиков: ${list.length}` : 'Черновиков нет' });
      for (const draft of list) await notifyOwner(ctx.api, d, draftText(draft), { keyboard: draftKeyboard(draft.id), loud: true });
      return;
    }

    if (page === 'digest') {
      await ctx.answerCallbackQuery();
      return screen(ctx, digestText(d), backKb());
    }

    if (page === 'models') {
      await ctx.answerCallbackQuery();
      const v = modelsView(d);
      return screen(ctx, v.text, v.kb);
    }

    if (page === 'log') {
      await ctx.answerCallbackQuery();
      return screen(ctx, logText(d), new InlineKeyboard().text('🔄 Обновить', 'n:log').row().text('⬅️ В меню', 'n:main'));
    }

    if (page === 'chats') {
      await ctx.answerCallbackQuery();
      return screen(ctx, await chatsText(ctx, d), new InlineKeyboard().text('🔄 Обновить', 'n:chats').row().text('⬅️ Настройки', 'n:settings'));
    }

    if (page === 'status') {
      await ctx.answerCallbackQuery();
      const kb = new InlineKeyboard().text('🧪 Проверить модели', `m:test:0:${chainSig(getModels(d))}`).row().text('⬅️ Настройки', 'n:settings');
      return screen(ctx, `ℹ️ Состояние\n\n${statusText(d)}`, kb);
    }

    return ctx.answerCallbackQuery();
  });
}
