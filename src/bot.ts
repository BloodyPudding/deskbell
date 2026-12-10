import { Bot } from 'grammy';
import type { Deps } from './app.ts';
import { registerBusiness } from './business.ts';
import type { Business } from './business.ts';
import { registerOwner } from './owner.ts';

export function createBot(d: Deps): { bot: Bot; business: Business } {
  const bot = new Bot(d.config.token);
  bot.catch((err) => d.log(`ошибка обработчика: ${err.error instanceof Error ? err.error.message : String(err.error)}`));
  // Сначала бизнес: его обновления не пересекаются с обычными сообщениями, но порядок читается проще.
  const business = registerBusiness(bot, d);
  registerOwner(bot, d);
  return { bot, business };
}

/**
 * Без этого списка Telegram не присылает business_* обновления, и бот молча ничего не получает.
 * Менять с оглядкой: ошибки не будет.
 */
export const ALLOWED_UPDATES = [
  'message',
  'callback_query',
  'business_connection',
  'business_message',
  'edited_business_message',
  'deleted_business_messages',
] as const;
