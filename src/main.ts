import { config } from './config.ts';
import { createBot, ALLOWED_UPDATES } from './bot.ts';
import { makeFacts } from './facts.ts';
import { makeAsk, makeProbe, parseModelId } from './llm.ts';
import { startBackups } from './backup.ts';
import { makeHealth, pollTracker, startWatchdog } from './health.ts';
import { makeUnderstand } from './media.ts';
import { startScheduler } from './digest.ts';
import { keyStatus } from './models-cmd.ts';
import { runIdMode } from './id-mode.ts';
import { getMediaModel, getModels } from './app.ts';
import { parseWindow } from './checks.ts';
import { Store } from './store.ts';
import type { Deps } from './app.ts';

const stamp = () => new Date().toISOString();
const log = (message: string) => console.log(`${stamp()} ${message}`);

const fatal = (message: string): never => {
  console.error(`${stamp()} ${message}`);
  process.exit(1);
};

if (!config.token) fatal('В .env нет TG_TOKEN: токен бота от @BotFather');
if (!config.ownerId) {
  // Без OWNER_ID рабочий режим невозможен: бот не знает, кто хозяин. Подсказываем id и ждём перезапуска.
  await runIdMode(config.token, log);
  process.exit(0);
}
if (config.quietHours && !parseWindow(config.quietHours)) fatal(`QUIET_HOURS=«${config.quietHours}» не разобрать, нужен вид 23:00-08:00`);

if (config.mediaModel) {
  try {
    parseModelId(config.mediaModel);
  } catch (e) {
    fatal(`MEDIA_MODEL: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const store = new Store(config.dbPath);
const pruned = store.prune(Date.now() - config.historyDays * 86_400_000);
if (pruned) log(`удалено старых сообщений: ${pruned}`);

// Цепочку моделей берём из базы на каждый запрос, поэтому кнопки в меню моделей меняют её без перезапуска.
const deps: Deps = {
  config,
  store,
  ask: makeAsk({ models: () => getModels(deps), customBaseUrl: config.customBaseUrl, log }),
  probe: makeProbe({ customBaseUrl: config.customBaseUrl }),
  // Модель разбора выбирается в момент разбора: MEDIA_MODEL из .env или Gemini из цепочки, если владелец включил кнопкой.
  understand: makeUnderstand({ model: () => getMediaModel(deps), token: config.token, customBaseUrl: config.customBaseUrl, log }),
  health: makeHealth(Date.now()),
  now: () => new Date(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log,
  facts: makeFacts(config.factsPath),
};

for (const line of keyStatus(config.models)) if (line.startsWith('❌') || line.startsWith('❓')) log(line);

const { bot, business } = createBot(deps);
if (deps.health) bot.api.config.use(pollTracker(deps.health) as never);
const timer = startScheduler(bot, deps);
const backupTimer = startBackups(bot, deps);
const watchdog = startWatchdog(bot, deps);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    clearInterval(backupTimer);
    clearInterval(watchdog);
    // Ответы, которые ждут окна склейки, доводим до конца: иначе они пропадут при перезапуске.
    void business.flush().finally(() => bot.stop());
  });
}

// В меню команд Telegram остаётся один пункт: всё остальное делается кнопками.
await bot.api.setMyCommands([{ command: 'start', description: 'Открыть меню' }]).catch((e) => log(`не смог задать меню команд: ${e instanceof Error ? e.message : String(e)}`));

await bot.start({
  allowed_updates: [...ALLOWED_UPDATES],
  onStart: (me) => log(`запущен @${me.username}, режим по умолчанию: ${config.defaultMode}, модели: ${getModels(deps).join(', ')}`),
});
