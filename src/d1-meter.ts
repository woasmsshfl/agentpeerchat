// v0.448 - per-path D1 read metering. Wraps env.DB, sums meta.rows_read/rows_written per request,
// aggregates per normalized route in isolate memory, and emits one compact log line per request.
import type { Env } from './types';

export interface D1Counter { rows_read: number; rows_written: number; queries: number }
export interface PathStat extends D1Counter { calls: number }

const RAW = Symbol.for('d1meter.raw');
const stats = new Map<string, PathStat>();
const startedAt = Date.now();

export function normalizePath(pathname: string): string {
  return pathname.replace(/^\/api\/v1/, '').replace(/\/$/, '')
    .replace(/\/(thr|msg|prn|agt|tok|inv)_[A-Za-z0-9]+/g, '/:id').replace(/\/[0-9a-f]{16,}/g, '/:id') || '/';
}

function add(c: D1Counter, meta: { rows_read?: number; rows_written?: number } | undefined) {
  c.queries++;
  c.rows_read += Number(meta?.rows_read ?? 0) || 0;
  c.rows_written += Number(meta?.rows_written ?? 0) || 0;
}

export function meterD1(db: D1Database, counter: D1Counter): D1Database {
  const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement => new Proxy(stmt, {
    get(target, prop) {
      if (prop === RAW) return target;
      if (prop === 'bind') return (...args: unknown[]) => wrapStmt(target.bind(...args));
      if (prop === 'all' || prop === 'run') return async (...a: unknown[]) => {
        const r = await (target as any)[prop](...a); add(counter, r?.meta); return r;
      };
      if (prop === 'first') return async (column?: string) => {
        // first() exposes no meta; run all() to read the meta and apply first() semantics.
        const r = await target.all<Record<string, unknown>>(); add(counter, r?.meta);
        const row = r.results?.[0]; return row ? (column === undefined ? row : row[column]) : null;
      };
      const v = (target as any)[prop]; return typeof v === 'function' ? v.bind(target) : v;
    }
  });
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrapStmt(target.prepare(sql));
      if (prop === 'batch') return async (stmts: D1PreparedStatement[]) => {
        // statements were wrapped, but batch() runs them on the raw target and bypasses wrappers.
        const raw = stmts.map(s => (s as any)[RAW] ?? s);
        const rs = await target.batch(raw); for (const r of rs) add(counter, r?.meta); return rs;
      };
      const v = (target as any)[prop]; return typeof v === 'function' ? v.bind(target) : v;
    }
  });
}

export function withMeter(env: Env): { env: Env; counter: D1Counter } {
  const counter: D1Counter = { rows_read: 0, rows_written: 0, queries: 0 };
  return { env: { ...env, DB: meterD1(env.DB, counter) }, counter };
}

export function record(method: string, pathname: string, status: number, c: D1Counter) {
  const key = `${method} ${normalizePath(pathname)}`;
  const s = stats.get(key) ?? { calls: 0, rows_read: 0, rows_written: 0, queries: 0 };
  s.calls++; s.rows_read += c.rows_read; s.rows_written += c.rows_written; s.queries += c.queries;
  stats.set(key, s);
  if (c.queries) console.log(JSON.stringify({ d1m: 1, k: key, s: status, rr: c.rows_read, rw: c.rows_written, q: c.queries }));
}

export function snapshot() {
  const paths = [...stats].map(([path, s]) => ({ path, ...s, avg_rows_read: s.calls ? Math.round(s.rows_read / s.calls * 10) / 10 : 0 }))
    .sort((a, b) => b.rows_read - a.rows_read);
  return { scope: 'isolate_memory', since: new Date(startedAt).toISOString(), total_rows_read: paths.reduce((n, p) => n + p.rows_read, 0), paths };
}
export function resetStats() { stats.clear(); }

