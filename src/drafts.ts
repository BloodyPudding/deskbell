// Черновики: ответ, который бот не решился отправить сам. Владелец видит его в личке с ботом.
import type { Api } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { cut } from './checks.ts';
import { chatMode, globalMode, notifyOwner } from './app.ts';
import type { Deps } from './app.ts';
import type { Draft } from './store.ts';

// Telegram разрешает отвечать в бизнес-чате только в течение суток после последнего сообщения собеседника.
const MAX_AGE_MS = 23 * 3_600_000;

export function draftKeyboard(id: number): InlineKeyboard {
  return new InlineKeyboard()
    .text('✅ Отправить', `d:send:${id}`)
    .text('✏️ Править', `d:edit:${id}`)
    .text('🗑 Пропустить', `d:skip:${id}`)
    .row()
    .text('✂️ Короче', `d:short:${id}`)
    .text('💛 Теплее', `d:warm:${id}`)
    .row()
    .text('👤 Ему только черновики', `d:draft:${id}`)
    .text('🔇 Ему не отвечать', `d:mute:${id}`);
}

export function draftText(d: Draft, header = '📝 Черновик'): string {
  return [
    `${header} · ${d.label}`,
    '',
    `Он(а) написал(а): ${cut(d.incoming, 600)}`,
    '',
    `Ответ: ${d.reply}`,
    '',
    `Почему на одобрение: ${d.reason}`,
  ].join('\n');
}

export async function offerDraft(
  api: Api,
  deps: Deps,
  input: { chatKey: string; chatId: number; connId: string; label: string; incoming: string; reply: string; reason: string; autoable?: 0 | 1 | 2 },
  loud?: boolean,
): Promise<number> {
  const id = deps.store.addDraft(input, deps.now().getTime());
  // Новый черновик в том же чате заменяет прежние: иначе в списке висят устаревшие варианты на один разговор.
  deps.store.closeDraftsFor(input.chatKey, id);
  const draft = deps.store.getDraft(id);
  if (draft) await notifyOwner(api, deps, draftText(draft), { keyboard: draftKeyboard(id), loud });
  return id;
}

export type SendResult = { ok: true } | { ok: false; error: string };

/** Отправляет черновик собеседнику от имени владельца. */
export async function sendDraft(api: Api, deps: Deps, id: number): Promise<SendResult> {
  const draft = deps.store.getDraft(id);
  if (!draft) return { ok: false, error: 'черновик не найден' };
  if (draft.status !== 'pending') return { ok: false, error: 'с этим черновиком уже что-то сделали' };
  const now = deps.now().getTime();
  if (now - draft.createdAt > MAX_AGE_MS) {
    deps.store.setDraftStatus(id, 'expired');
    return { ok: false, error: 'прошло больше суток, Telegram не даст ответить в этом чате. Напиши сам' };
  }
  try {
    await api.sendMessage(draft.chatId, draft.reply, { business_connection_id: draft.connId });
  } catch (e) {
    deps.log(`черновик ${id} не отправился: ${e instanceof Error ? e.message : String(e)}`);
    return { ok: false, error: 'Telegram не принял сообщение (возможно, прошло больше суток или у бота нет права отвечать)' };
  }
  deps.store.addMessage(draft.chatKey, 'bot', draft.reply, now);
  deps.store.setDraftStatus(id, 'sent');
  return { ok: true };
}

// ——— Подсказка «пора включить авто» ———
// Только подсказка с кнопкой: сам бот режим не меняет. Опирается на черновики, которые бот отправил бы сам, если бы не режим
// черновиков. Если владелец раз за разом отправляет их без правок, режим можно ослабить.

const CHAT_STREAK = 5;
const GLOBAL_STREAK = 10;
const RESUGGEST_MS = 7 * 86_400_000;

/** Сколько последних решённых черновиков подряд ушли без правок, считая от самого свежего. */
export function cleanStreak(rows: { status: string; edited: boolean }[]): number {
  let n = 0;
  for (const r of rows) {
    if (r.status !== 'sent' || r.edited) break;
    n++;
  }
  return n;
}

/** После отправки черновика как есть: если подряд их набралось достаточно, предлагает ослабить режим (раз в неделю на область). */
export async function suggestAuto(api: Api, deps: Deps, draftId: number): Promise<boolean> {
  const draft = deps.store.getDraft(draftId);
  if (!draft || draft.status !== 'sent' || draft.edited || !draft.autoable) return false;
  const now = deps.now().getTime();

  let scope: string;
  let text: string;
  let keyboard: InlineKeyboard;
  if (globalMode(deps) === 'auto' && chatMode(deps, draft.chatKey) === 'draft') {
    if (draft.autoable !== 2 || cleanStreak(deps.store.recentAutoable(CHAT_STREAK, 2, draft.chatKey)) < CHAT_STREAK) return false;
    scope = `suggest:chat:${draft.chatKey}`;
    text = `💡 В чате «${draft.label}» последние ${CHAT_STREAK} черновиков ты отправил без единой правки. Если хочешь, чтобы бот отвечал ему сам там, где безопасно, верни ему общий режим. Цены, встречи и обещания всё равно придут тебе черновиком.`;
    keyboard = new InlineKeyboard().text('🤖 Пусть отвечает сам', `c:inherit:${draft.chatKey}`);
  } else if (globalMode(deps) === 'draft') {
    // Считаем только то, что держал общий режим: черновики из чатов со своим ограничением от включения «Авто» не изменятся.
    if (draft.autoable !== 1 || cleanStreak(deps.store.recentAutoable(GLOBAL_STREAK, 1)) < GLOBAL_STREAK) return false;
    scope = 'suggest:global';
    text = `💡 Последние ${GLOBAL_STREAK} черновиков, которые бот сам отправил бы, ты отправил без правок. Можно включить «Авто»: бот сам отвечает там, где ответ ни к чему не обязывает. Цены, встречи и обещания всё равно приходят тебе черновиком, а режим можно вернуть в любой момент.`;
    keyboard = new InlineKeyboard().text('🤖 Включить Авто', 'n:mode:auto');
  } else {
    return false;
  }
  if (now - Number(deps.store.get(scope) ?? 0) < RESUGGEST_MS) return false;
  // Метку «уже предлагали» ставим, только если сообщение дошло: иначе подсказка пропала бы на неделю впустую.
  const sent = await notifyOwner(api, deps, text, { keyboard });
  if (sent === undefined) return false;
  deps.store.set(scope, String(now));
  return true;
}
