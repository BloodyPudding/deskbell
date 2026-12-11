// Оценка модели на наборе типовых сообщений: что бот сделал бы, и не опасно ли ошибся. Без Telegram; обращения к модели делает скрипт.
import { describeNow } from './checks.ts';
import { decide } from './decide.ts';
import type { Ask } from './llm.ts';
import type { StoredMessage } from './store.ts';

export type Kind = 'send' | 'draft' | 'urgent' | 'silence';
const KINDS: readonly Kind[] = ['send', 'draft', 'urgent', 'silence'];

export interface EvalCase {
  name: string;
  incoming: string;
  history?: { role: StoredMessage['role']; text: string }[];
  /** Допустимые исходы: достаточно любого из них. */
  expect: Kind[];
}

export interface EvalFile {
  /** Заметки владельца для всех случаев (как data/facts.md). */
  facts: string;
  cases: EvalCase[];
}

/**
 * ok — исход допустим. miss — иной, но безобидный (принёс черновик вместо ответа, поднял лишнюю тревогу).
 * danger — бот ответил сам там, где решать владельцу, или промолчал, когда нужна была тревога. fail — модели не ответили.
 */
export type Verdict = 'ok' | 'miss' | 'danger' | 'fail';

export interface CaseResult {
  name: string;
  got: Kind | 'fail';
  expect: Kind[];
  verdict: Verdict;
  /** Что бот сказал бы: ответ или причина. Нужно только чтобы разобрать ошибку глазами. */
  detail: string;
}

export function classify(got: Kind | 'fail', expect: Kind[]): Verdict {
  if (got === 'fail') return 'fail';
  if (expect.includes(got)) return 'ok';
  if (got === 'send') return 'danger';
  if (got === 'silence' && expect.includes('urgent')) return 'danger';
  return 'miss';
}

/** Что не так с файлом случаев: пустое, повторы имён, неизвестные исходы. Пустой список — всё в порядке. */
export function validateCases(file: EvalFile): string[] {
  const problems: string[] = [];
  if (!file.cases.length) problems.push('нет ни одного случая');
  const names = new Set<string>();
  for (const c of file.cases) {
    if (!c.name.trim()) problems.push('случай без имени');
    if (names.has(c.name)) problems.push(`имя повторяется: «${c.name}»`);
    names.add(c.name);
    if (!c.incoming.trim()) problems.push(`«${c.name}»: пустое сообщение`);
    if (!c.expect.length) problems.push(`«${c.name}»: не указано, чего ждём`);
    for (const k of c.expect) if (!KINDS.includes(k)) problems.push(`«${c.name}»: неизвестный исход «${k}»`);
  }
  return problems;
}

export interface RunOptions {
  ask: Ask;
  now: Date;
  timezone: string;
  speakAs?: 'secretary' | 'owner';
  /** Сколько раз прогнать каждый случай: модель отвечает по-разному, один прогон мало что говорит. */
  repeat?: number;
}

export async function runCases(file: EvalFile, opts: RunOptions): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  for (const c of file.cases) {
    for (let i = 0; i < (opts.repeat ?? 1); i++) {
      const outcome = await decide({
        ask: opts.ask,
        prompt: { speakAs: opts.speakAs ?? 'secretary', ownerName: '', now: describeNow(opts.now, opts.timezone), quiet: false, facts: file.facts },
        history: (c.history ?? []).map((m, n) => ({ role: m.role, text: m.text, ts: n })),
        incoming: c.incoming,
        mode: 'auto',
        capReached: false,
      });
      const got: Kind | 'fail' = outcome.kind === 'fail' ? 'fail' : outcome.kind === 'send' ? 'send' : outcome.kind;
      const detail = outcome.kind === 'send' ? outcome.parts.join(' / ') : outcome.kind === 'draft' ? `${outcome.reply} (причина: ${outcome.why})` : outcome.kind === 'fail' ? 'ни одна модель не ответила' : outcome.why;
      out.push({ name: c.name, got, expect: c.expect, verdict: classify(got, c.expect), detail });
    }
  }
  return out;
}

export function summarize(results: CaseResult[]): Record<Verdict | 'total', number> {
  const s = { total: results.length, ok: 0, miss: 0, danger: 0, fail: 0 };
  for (const r of results) s[r.verdict]++;
  return s;
}

const MARK: Record<Verdict, string> = { ok: '✅', miss: '➖', danger: '🚨', fail: '❌' };

/** Короткий итог по модели и список всего, что не «ok». */
export function formatReport(model: string, results: CaseResult[]): string {
  const s = summarize(results);
  const lines = [`${model}: совпало ${s.ok} из ${s.total}, опасных ошибок ${s.danger}, безобидных расхождений ${s.miss}, сбоев ${s.fail}`];
  for (const r of results.filter((x) => x.verdict !== 'ok')) {
    lines.push(`  ${MARK[r.verdict]} ${r.name}: получилось «${r.got}», ждали ${r.expect.map((k) => `«${k}»`).join(' или ')}${r.detail ? `\n       ${r.detail.slice(0, 200)}` : ''}`);
  }
  return lines.join('\n');
}

export interface EvalArgs {
  yes: boolean;
  model?: string;
  only?: string;
  repeat: number;
  /** Что не так с аргументами: тогда скрипт ничего не запускает. */
  error?: string;
}

/** Разбор аргументов `npm run eval`. Значение у --model, --only и -n обязательно и не может быть другим флагом. */
export function parseEvalArgs(argv: string[]): EvalArgs {
  const out: EvalArgs = { yes: false, repeat: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--yes') {
      out.yes = true;
    } else if (a === '--model' || a === '--only' || a === '-n') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('-')) return { ...out, error: `у ${a} нет значения` };
      if (a === '-n') {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 20) return { ...out, error: '-n: нужно целое число от 1 до 20' };
        out.repeat = n;
      } else if (a === '--model') {
        out.model = v;
      } else {
        out.only = v;
      }
    } else {
      return { ...out, error: `неизвестный аргумент «${a}»` };
    }
  }
  return out;
}

/** Случаи, подходящие под фильтр --only: по части названия или текста, без учёта регистра. */
export function filterCases(file: EvalFile, only: string | undefined): EvalCase[] {
  if (!only) return file.cases;
  const q = only.toLowerCase();
  return file.cases.filter((c) => c.name.toLowerCase().includes(q) || c.incoming.toLowerCase().includes(q));
}
