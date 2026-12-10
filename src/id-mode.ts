// Режим подсказки: если OWNER_ID не задан, бот отвечает человеку его числовым id, чтобы тот вписал его в .env.
// Больше он ничего не делает: сообщений из аккаунта не принимает и ни на что не отвечает.
import { Bot } from 'grammy';

export function createIdBot(token: string): Bot {
  const bot = new Bot(token);
  bot.on('message', async (ctx) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return;
    await ctx.reply(`Твой числовой id: ${ctx.from.id}\n\nВпиши в файл .env строку\nOWNER_ID=${ctx.from.id}\nи перезапусти Deskbell.`);
  });
  return bot;
}

export async function runIdMode(token: string, log: (message: string) => void): Promise<void> {
  const bot = createIdBot(token);
  bot.catch((err) => log(`ошибка обработчика: ${err.error instanceof Error ? err.error.message : String(err.error)}`));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void bot.stop());
  await bot.start({
    allowed_updates: ['message'],
    onStart: (me) => log(`OWNER_ID не задан, режим подсказки: напиши @${me.username} любое сообщение, он ответит твоим id. Впиши его в .env и перезапусти.`),
  });
}
