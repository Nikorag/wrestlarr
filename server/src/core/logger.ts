// Structured (JSON-lines) logger with secret redaction.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;
let threshold: number = LEVELS.info;
let sink: (line: string) => void = (l) => process.stdout.write(l + '\n');

export function configureLogger(level: Level, out?: (line: string) => void) {
  threshold = LEVELS[level] ?? LEVELS.info;
  if (out) sink = out;
}

const SECRET_KEY = /(api[-_]?key|password|token|secret|authorization|cookie)/i;
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value == null) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEY.test(k) ? '[redacted]' : redact(v, depth + 1)]),
    );
  }
  if (typeof value === 'string') return value.replace(/([?&](?:api[-_]?key|apikey|passkey|token)=)[^&\s]+/gi, '$1[redacted]');
  return value;
}

export interface Logger {
  debug(msg: string, ctx?: object): void;
  info(msg: string, ctx?: object): void;
  warn(msg: string, ctx?: object): void;
  error(msg: string, ctx?: object): void;
  child(component: string): Logger;
}

export function createLogger(component = 'app'): Logger {
  const log = (level: Level, msg: string, ctx?: object) => {
    if (LEVELS[level] < threshold) return;
    sink(JSON.stringify({ ts: new Date().toISOString(), level, component, msg, ...(redact(ctx ?? {}) as object) }));
  };
  return {
    debug: (m, c) => log('debug', m, c),
    info: (m, c) => log('info', m, c),
    warn: (m, c) => log('warn', m, c),
    error: (m, c) => log('error', m, c),
    child: (c) => createLogger(`${component}.${c}`),
  };
}
