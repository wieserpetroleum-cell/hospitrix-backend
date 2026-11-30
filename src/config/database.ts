import { Pool, PoolClient } from 'pg';
import { env } from './env';

const isLocalDb =
  !env.DATABASE_URL ||
  env.DATABASE_URL.includes('localhost') ||
  env.DATABASE_URL.includes('127.0.0.1');

export const pool = env.DATABASE_URL
  ? new Pool({
      connectionString: env.DATABASE_URL,
      max: 15,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: isLocalDb ? undefined : { rejectUnauthorized: false },
    })
  : null;

export interface TenantContext {
  tenantId: string;
  membershipId?: string | null;
  userId?: string | null;
}

/**
 * Runs a callback inside a PostgreSQL transaction with tenant/membership context
 * set via `set_config(..., true)` so it works cleanly with Supabase Transaction Pooler
 * and enforces forced RLS on every hms.* table.
 */
export async function withTenantTx<T>(
  ctx: TenantContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!pool) {
    throw new Error('DATABASE_URL is not configured on the backend');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT
        set_config('app.tenant_id', $1, true),
        set_config('app.membership_id', $2, true),
        set_config('app.user_id', $3, true)`,
      [ctx.tenantId, ctx.membershipId ?? '', ctx.userId ?? ''],
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs a callback inside a system transaction (before tenant context is known, e.g. login).
 */
export async function withSystemTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (!pool) {
    throw new Error('DATABASE_URL is not configured on the backend');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function checkDbHealth(): Promise<{ connected: boolean; detail?: string }> {
  if (!pool) return { connected: false, detail: 'DATABASE_URL not set' };
  try {
    const res = await pool.query('SELECT current_database() AS db, now() AS server_time');
    return { connected: true, detail: res.rows[0]?.db };
  } catch (err) {
    return { connected: false, detail: err instanceof Error ? err.message : 'DB unreachable' };
  }
}
