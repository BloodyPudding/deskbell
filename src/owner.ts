// Личка владельца с ботом. Команда одна, /start: она открывает меню. Всё остальное делается кнопками.
import type { Bot } from 'grammy';
import { cut } from './checks.ts';
import type { Deps } from './app.ts';
import { draftText, sendDraft, suggestAuto } from './drafts.ts';
import { handleAwaitedText, mainView, prompt } from './menu.ts';
import { registerMenu } from './menu.ts';
import { panelView } from './panel.ts';

export function registerOwner(bot: Bot, d: Deps): void {
  const owner = bot.filter((ctx) => ctx.from?.id === d.config.ownerId && ctx.chat?.type === 'private');

  // Плашка «Управление ботом» внутри чата открывает бота со ссылкой /start bizChat<id чата>.
  owner.command('start', async (ctx) => {
    d.store.del('await');
    const m = ctx.match.trim().match(/^bizChat(\d+)$/);
    const v = m ? panelView(d, m[1] as string) : mainView(d);
    await ctx.reply(v.text, { reply_markup: v.kb });
  });

  registerMenu(owner, d);

  // ——— Кнопки под черновиком ———
  owner.callbackQuery(/^d:(send|edit|skip|draft|mute):(\d+)$/, async (ctx) => {
    const action = ctx.match[1];
    const id = Number(ctx.match[2]);
    const draft = d.store.getDraft(id);
    if (!draft) return ctx.answerCallbackQuery({ text: 'Черновик не найден' });

    const finish = async (mark: string) => {
      await ctx.editMessageText(cut(`${draftText(draft)}\n\n${mark}`, 4000)).catch(() => {});
    };

    if (action === 'send') {
      const res = await sendDraft(ctx.api, d, id);
      if (res.ok) {
        await ctx.answerCallbackQuery({ text: 'Отправлено' });
        await finish('✅ Отправлено');
        // Подсказка приходит отдельным сообщением и ничего не меняет сама: режим остаётся, пока владелец не нажмёт кнопку.
        await suggestAuto(ctx.api, d, id).catch((e) => d.log(`подсказка про авто не вышла: ${e instanceof Error ? e.message : String(e)}`));
        return;
      }
      return ctx.answerCallbackQuery({ text: res.error, show_alert: true });
    }
    if (action === 'skip') {
      d.store.setDraftStatus(id, 'skipped');
      await ctx.answerCallbackQuery({ text: 'Пропущено' });
      return finish('🗑 Пропущено');
    }
    if (action === 'edit') {
      if (draft.status !== 'pending') return ctx.answerCallbackQuery({ text: 'С этим черновиком уже что-то сделали' });
      await ctx.answerCallbackQuery();
      return prompt(ctx, d, 'edit', 'Пришли новый текст ответа одним сообщением.', id);
    }
    // draft / mute: режим для этого собеседника.
    d.store.set(`chat:${draft.chatKey}:mode`, action === 'mute' ? 'off' : 'draft');
    await ctx.answerCallbackQuery({ text: action === 'mute' ? 'Ему больше не отвечаю' : 'Ему теперь только черновики' });
  });

  // Текст владельца: либо ответ на вопрос бота (после кнопки), либо подсказка открыть меню.
  owner.on('message:text', async (ctx) => {
    if (await handleAwaitedText(ctx, d, ctx.message.text)) return;
    const v = mainView(d);
    await ctx.reply(`Управление кнопками. Открой меню командой /start или кнопкой ниже.\n\n${v.text}`, { reply_markup: v.kb });
  });
}
