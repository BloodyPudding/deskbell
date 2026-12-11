// Экран «Модели»: цепочка языковых моделей, только кнопки. Имя новой модели бот просит текстом после нажатия «Добавить».
import type { Composer, Context } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { background, getModels, modelProblem, modelsAreCustom, resetModels, setModels } from './app.ts';
import type { Deps } from './app.ts';
import { PROVIDERS, parseModelId } from './llm.ts';

export function keyStatus(models: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const providers = [...new Set(models.map((m) => parseModelId(m).provider))];
  return providers.map((p) => {
    if (!PROVIDERS.includes(p)) return `❓ ${p}: такого провайдера нет`;
    if (p === 'ollama' || p === 'custom') return `✅ ${p}: ключ не обязателен`;
    return env[`${p.toUpperCase()}_API_KEY`] ? `✅ ${p}: ключ есть` : `❌ ${p}: нет ${p.toUpperCase()}_API_KEY`;
  });
}

/** Отпечаток цепочки: кнопки под старым сообщением не должны менять уже изменившийся список. */
export function chainSig(chain: string[]): string {
  let h = 5381;
  for (const ch of chain.join('|')) h = ((h * 33) ^ (ch.codePointAt(0) ?? 0)) >>> 0;
  return h.toString(36).slice(0, 6);
}

export const ADD_MODEL_PROMPT = `Пришли имя модели в виде провайдер:модель, например gemini:имя-модели. Можно несколько через запятую.
Провайдеры: ${PROVIDERS.join(', ')}.
Ключ провайдера должен лежать в .env на сервере: в чат ключи не присылай.`;

/** Добавляет модели из текста владельца в конец цепочки. Если хоть одна запись неверна, не добавляется ничего. */
export function addModels(d: Deps, text: string): { ok: boolean; message: string } {
  const ids = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  if (!ids.length) return { ok: false, message: 'Пусто. Нужно провайдер:модель, например gemini:имя-модели.' };
  const bad = ids.map(modelProblem).find(Boolean);
  if (bad) return { ok: false, message: bad };
  const chain = [...getModels(d)];
  const fresh = ids.filter((id) => !chain.includes(id));
  if (!fresh.length) return { ok: false, message: 'Эти модели уже в цепочке.' };
  setModels(d, [...chain, ...fresh]);
  return { ok: true, message: `Добавил: ${fresh.join(', ')}` };
}

export function modelsView(d: Deps): { text: string; kb: InlineKeyboard } {
  const chain = getModels(d);
  const sig = chainSig(chain);
  const kb = new InlineKeyboard();
  for (const [i] of chain.entries()) {
    if (i > 0) kb.text(`⬆️ ${i + 1}`, `m:up:${i}:${sig}`);
    if (i < chain.length - 1) kb.text(`⬇️ ${i + 1}`, `m:down:${i}:${sig}`);
    if (chain.length > 1) kb.text(`🗑 ${i + 1}`, `m:del:${i}:${sig}`);
    kb.row();
  }
  kb.text('➕ Добавить', `m:add:0:${sig}`).text('🧪 Проверить', `m:test:0:${sig}`);
  if (modelsAreCustom(d)) kb.text('↩️ Сбросить', `m:reset:0:${sig}`);
  kb.row().text('⬅️ Настройки', 'n:settings');
  const text = [
    `🤖 Цепочка моделей (${modelsAreCustom(d) ? 'из настроек бота' : 'из .env'}), лучшая первой. Если модель не ответила, берётся следующая:`,
    ...chain.map((m, i) => `${i + 1}. ${m}`),
    '',
    ...keyStatus(chain),
    '',
    'Ключи в чате не вводятся: они лежат в .env на сервере.',
  ].join('\n');
  return { text, kb };
}

export async function runModelsTest(ctx: Context, d: Deps): Promise<void> {
  const chain = [...getModels(d)];
  await ctx.reply(`Проверяю ${chain.length} мод., до 30 секунд на каждую. Это тратит по одному запросу из лимита.`);
  const lines: string[] = [];
  for (const [i, id] of chain.entries()) {
    const r = await d.probe(id);
    lines.push(r.ok ? `✅ ${i + 1}. ${id}: ответила за ${(r.ms / 1000).toFixed(1)} с` : `❌ ${i + 1}. ${id}: ${r.error ?? 'не ответила'}`);
  }
  await ctx.reply(lines.join('\n'), { reply_markup: new InlineKeyboard().text('🤖 К моделям', 'n:models').text('⬅️ Настройки', 'n:settings') });
}

export function registerModels(owner: Composer<Context>, d: Deps, prompt: (ctx: Context, type: 'model', text: string) => Promise<void>): void {
  owner.callbackQuery(/^m:(up|down|del|test|reset|add):(\d+):(\w+)$/, async (ctx) => {
    const [, action, rawIndex, sig] = ctx.match as unknown as [string, string, string, string];
    const chain = [...getModels(d)];
    if (sig !== chainSig(chain)) return ctx.answerCallbackQuery({ text: 'Список уже изменился, открой «Модели» заново', show_alert: true });
    const i = Number(rawIndex);

    if (action === 'add') {
      await ctx.answerCallbackQuery();
      return prompt(ctx, 'model', ADD_MODEL_PROMPT);
    }
    if (action === 'test') {
      await ctx.answerCallbackQuery({ text: 'Проверяю, это займёт до минуты' });
      // В фоне: иначе бот не отвечал бы на кнопки и сообщения, пока идут пробные запросы.
      background(d, 'проверка моделей', () => runModelsTest(ctx, d));
      return;
    }
    if (action === 'reset') {
      resetModels(d);
    } else if (action === 'del') {
      if (chain.length === 1) return ctx.answerCallbackQuery({ text: 'Это последняя модель', show_alert: true });
      chain.splice(i, 1);
      setModels(d, chain);
    } else {
      const j = action === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= chain.length) return ctx.answerCallbackQuery();
      [chain[i], chain[j]] = [chain[j] as string, chain[i] as string];
      setModels(d, chain);
    }
    await ctx.answerCallbackQuery();
    const v = modelsView(d);
    await ctx.editMessageText(v.text, { reply_markup: v.kb }).catch(() => {});
  });
}
