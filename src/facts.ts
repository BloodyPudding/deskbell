// Заметки владельца: обычный markdown-файл data/facts.md. Бот берёт факты о владельце только отсюда.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/** Читает файл при каждом вызове, если он изменился: правки подхватываются без перезапуска. */
export function makeFacts(path: string): () => string {
  let mtime = -1;
  let text = '';
  return () => {
    if (!existsSync(path)) return '';
    const m = statSync(path).mtimeMs;
    if (m !== mtime) {
      text = readFileSync(path, 'utf8');
      mtime = m;
    }
    return text;
  };
}

export function appendFact(path: string, fact: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const line = `- ${fact.trim().replace(/\s*\n\s*/g, ' ')}\n`;
  const prefix = existsSync(path) && !readFileSync(path, 'utf8').endsWith('\n') && statSync(path).size > 0 ? '\n' : '';
  appendFileSync(path, prefix + line);
}
