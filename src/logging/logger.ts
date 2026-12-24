import { sanitizeLogText } from '../security/redaction.js';

export type LogLevel = 'debug' | 'error' | 'info' | 'warn';

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

function safeSerialize(value: unknown): string {
  try {
    const serialized: unknown = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized : String(serialized);
  } catch {
    return String(value);
  }
}

function safeFields(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  if (fields === undefined) return {};
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]): [string, unknown] => {
      if (/key|token|secret|password|content|vector/iu.test(key)) {
        return [key, '<redacted-field>'];
      }
      if (typeof value === 'string') return [key, sanitizeLogText(value)];
      if (typeof value === 'number' || typeof value === 'boolean' || value === null) return [key, value];
      return [key, sanitizeLogText(safeSerialize(value))];
    })
  );
}

export function createLogger(minimum: LogLevel = 'info'): Logger {
  const priorities: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
  const write = (level: LogLevel, message: string, fields?: Record<string, unknown>): void => {
    if (priorities[level] < priorities[minimum]) return;
    const entry = {
      ...safeFields(fields),
      time: new Date().toISOString(),
      level,
      message: sanitizeLogText(message)
    };
    process.stderr.write(`${JSON.stringify(entry)}\n`);
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    error: (message, fields) => write('error', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields)
  };
}
