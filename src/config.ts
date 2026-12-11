// Настройки: значения из .env, у всего несекретного есть умолчание.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const root = join(import.meta.dirname, '..');

const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const list = (value: string | undefined, fallback: string[]) => {
  const items = value?.split(',').map((s) => s.trim()).filter(Boolean);
  return items?.length ? items : fallback;
};

const num = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return value !== undefined && value.trim() !== '' && Number.isFinite(n) ? n : fallback;
};

const oneOf = <T extends string>(value: string | undefined, allowed: readonly T[], fallback: T, name: string): T => {
  const v = value?.trim().toLowerCase();
  if (!v) return fallback;
  if (!(allowed as readonly string[]).includes(v)) throw new Error(`${name}: «${value}» не подходит, нужно одно из: ${allowed.join(', ')}`);
  return v as T;
};

export type Mode = 'auto' | 'draft' | 'off';

export const config = {
  token: process.env.TG_TOKEN ?? '',
  // Числовой id владельца аккаунта. Если пусто, бот при запуске ответит тебе твоим id (режим подсказки). Ему приходят черновики и тревоги,
  // и только его аккаунт бот принимает как «начальника».
  ownerId: num(process.env.OWNER_ID, 0),
  // Как зовут владельца: нужно, только чтобы секретарь мог сказать «передам Ивану». Необязательно.
  ownerName: process.env.OWNER_NAME?.trim() ?? '',
  // secretary — честно представляется секретарём; owner — пишет от первого лица владельца (но не отрицает, что это автоответчик).
  speakAs: oneOf(process.env.SPEAK_AS, ['secretary', 'owner'] as const, 'secretary', 'SPEAK_AS'),
  // Стартовый режим. Потом меняется кнопками в меню бота и хранится в базе.
  // draft — всё идёт тебе черновиком (безопасный первый день), auto — сам отвечает, где безопасно, off — молчит.
  defaultMode: oneOf(process.env.MODE, ['auto', 'draft', 'off'] as const, 'draft', 'MODE') as Mode,
  timezone: process.env.TIMEZONE ?? 'Europe/Moscow',
  // «23:00-08:00»: ночью секретарь только коротко принимает сообщение и ничего не обещает.
  quietHours: process.env.QUIET_HOURS?.trim() || undefined,
  // Цепочка моделей через запятую: «провайдер:модель», лучшая первой. На сбой берётся следующая.
  // Провайдеры: openrouter, openai, gemini, anthropic, zai, ollama, custom (свой OpenAI-совместимый адрес).
  models: list(process.env.MODELS, [
    'openrouter:nvidia/nemotron-3-ultra-550b-a55b:free',
    'openrouter:google/gemma-4-31b-it:free',
  ]),
  customBaseUrl: process.env.CUSTOM_BASE_URL?.trim() ?? '',
  // Секунд после последнего сообщения собеседника, пока бот ждёт, не допишет ли он ещё («привет» → «ты тут?»).
  coalesceMs: num(process.env.COALESCE_SECONDS, 8) * 1000,
  // Сразу после ответа бота (в течение двух минут) ждём тишины дольше: собеседник часто досыпает по слову, на каждое отвечать не нужно.
  followUpMs: num(process.env.FOLLOWUP_SECONDS, 30) * 1000,
  // Если ты сам написал в чат, бот молчит там столько часов.
  takeoverHours: num(process.env.TAKEOVER_HOURS, 2),
  // Предохранитель от бесконечной перепалки с другим ботом или от расхода лимита: дальше только черновики.
  maxRepliesPerHour: num(process.env.MAX_REPLIES_PER_HOUR, 10),
  // Сколько дней хранить переписку. Старше — удаляется при запуске.
  historyDays: num(process.env.HISTORY_DAYS, 30),
  // «Печатает…» и пауза перед ответом, как у человека. false — отвечать сразу.
  naturalTyping: process.env.NATURAL_TYPING !== 'false',
  // Час (по TIMEZONE), когда приходит сводка за день. Пусто — только по кнопке «Сводка».
  digestHour: process.env.DIGEST_HOUR?.trim() ? num(process.env.DIGEST_HOUR, 21) : undefined,
  // Модель, которая расшифровывает голосовые и описывает фото: «gemini:модель» или «openai:модель». Пусто — не разбирать,
  // вложения приходят черновиком с пометкой. Файл при этом уходит провайдеру, поэтому включается только явно.
  mediaModel: process.env.MEDIA_MODEL?.trim() ?? '',
  // Брать образцы манеры из прежних сообщений владельца (режим «как я»). Стартовое значение, в меню главнее.
  mimicStyle: process.env.MIMIC_STYLE === 'true',
  // Каталог резервных копий базы и заметок. Пусто — копий нет.
  backupDir: process.env.BACKUP_DIR?.trim() ?? '',
  backupHour: num(process.env.BACKUP_HOUR, 4),
  backupKeep: num(process.env.BACKUP_KEEP, 7),
  dbPath: process.env.DB_PATH || join(root, 'data', 'deskbell.db'),
  factsPath: process.env.FACTS_PATH || join(root, 'data', 'facts.md'),
};
