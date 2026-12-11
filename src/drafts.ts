// Черновики: ответ, который бот не решился отправить сам. Владелец видит его в личке с ботом.
import type { Api } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { cut } from './checks.ts';
import { notifyOwner } from './app.ts';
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
  input: { chatKey: string; chatId: number; connId: string; label: string; incoming: string; reply: string; reason: string },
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
