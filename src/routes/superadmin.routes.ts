import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { withSystemTx } from '../config/database';
import { encryptTempPassword, decryptTempPassword } from '../utils/crypto';

const router = Router();

const DEFAULT_ROLE_DEFS = [
  { key: 'admin', name: 'Administrator' },
  { key: 'doctor', name: 'Doctor' },
  { key: 'nurse', name: 'Nurse' },
  { key: 'receptionist', name: 'Receptionist' },
  { key: 'billing', name: 'Billing Executive' },
  { key: 'tpa', name: 'TPA & Insurance Coordinator' },
  { key: 'pharmacist', name: 'Pharmacy POS Operator' },
  { key: 'store_manager', name: 'Store Inventory Manager' },
  { key: 'radiologist', name: 'Radiologist' },
  { key: 'radtech', name: 'Radiology Technician' },
];

const MODULE_KEYS = ['opd', 'ipd', 'pharmacy', 'radiology', 'tpa', 'sms', 'whatsapp', 'tally_export'] as const;

function readServiceFlag(services: Record<string, unknown>, dbKey: (typeof MODULE_KEYS)[number], fallback = true): boolean {
  if (dbKey in services) return Boolean(services[dbKey]);
  if (dbKey === 'tally_export' && 'tallyExport' in services) return Boolean(services.tallyExport);
  return fallback;
}

interface SuperAdminTokenPayload {
  scope: 'superadmin';
  email: string;
}

function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'SuperAdmin authorization required' });
  }
  try {
    const payload = jwt.verify(header.slice(7), env.JWT_SECRET) as SuperAdminTokenPayload;
    if (payload.scope !== 'superadmin') {
      return res.status(403).json({ error: 'SuperAdmin scope required' });
    }
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired SuperAdmin token' });
  }
}

router.post('/login', async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    let valid = email === 'superadmin@hospitrix.com' && password === 'superadmin123';
    let fullName = 'System Super Administrator';

    if (!valid) {
      const adminRow = await withSystemTx(async (client) => {
        const r = await client.query<{ email: string; full_name: string; password_hash: string | null; status: string }>(
          `SELECT email::text, full_name, password_hash, status FROM hms.platform_admins WHERE email = $1`,
          [email],
        );
        return r.rows[0];
      });
      if (adminRow && adminRow.status === 'active' && adminRow.password_hash) {
        valid = await bcrypt.compare(password, adminRow.password_hash);
        fullName = adminRow.full_name;
      }
    }

    if (!valid) {
      return res.status(401).json({ error: 'Invalid SuperAdmin credentials' });
    }

    const token = jwt.sign({ scope: 'superadmin', email }, env.JWT_SECRET, { expiresIn: '24h' });
    return res.json({ token, email, fullName });
  } catch (err) {
    console.error('[SuperAdmin] login error:', err);
    return res.status(500).json({ error: 'SuperAdmin login failed' });
  }
});

router.get('/tenants', async (_req: Request, res: Response) => {
  try {
    const tenants = await withSystemTx(async (client) => {
      const tRes = await client.query<{
        id: string;
        name: string;
        subdomain: string;
        status: string;
        address1: string;
        address2: string | null;
        city: string;
        state: string;
        pincode: string;
        gstin: string | null;
        contact_person: string;
        contact_email: string;
        contact_phone: string;
        bed_count: number;
        onboarded_at: string;
        monthly_fee: string | null;
        billing_cycle: string | null;
        payment_terms: string | null;
        payment_status: string | null;
        last_payment_date: string | null;
        admin_name: string | null;
        admin_email: string | null;
        admin_phone: string | null;
        admin_temp_password_enc: string | null;
        admin_password_reset_at: string | null;
      }>(
        `SELECT t.id, t.name, t.subdomain::text, t.status, t.address1, t.address2, t.city, t.state,
                t.pincode, t.gstin, t.contact_person, t.contact_email::text, t.contact_phone,
                t.bed_count, t.onboarded_at::text,
                t.admin_temp_password_enc, t.admin_password_reset_at::text,
                ts.monthly_fee::text, ts.billing_cycle, ts.payment_terms, ts.payment_status, ts.last_payment_date::text,
                au.full_name AS admin_name, au.email::text AS admin_email, au.phone AS admin_phone
         FROM hms.tenants t
         LEFT JOIN LATERAL (
           SELECT monthly_fee, billing_cycle, payment_terms, payment_status, last_payment_date
           FROM hms.tenant_subscriptions
           WHERE tenant_id = t.id
           ORDER BY created_at DESC LIMIT 1
         ) ts ON true
         LEFT JOIN LATERAL (
           SELECT u.full_name, u.email, u.phone
           FROM hms.tenant_memberships tm
           JOIN hms.app_users u ON u.id = tm.user_id
           JOIN hms.membership_roles mr ON mr.membership_id = tm.id
           JOIN hms.roles r ON r.id = mr.role_id
           WHERE tm.tenant_id = t.id AND r.key = 'admin' AND tm.deleted_at IS NULL AND u.deleted_at IS NULL
           ORDER BY tm.created_at ASC LIMIT 1
         ) au ON true
         WHERE t.deleted_at IS NULL
         ORDER BY t.created_at DESC`,
      );

      const mRes = await client.query<{ tenant_id: string; module_key: string; enabled: boolean }>(
        `SELECT tenant_id, module_key, enabled FROM hms.tenant_modules`,
      );
      const modulesByTenant = new Map<string, Record<string, boolean>>();
      for (const m of mRes.rows) {
        const cur = modulesByTenant.get(m.tenant_id) ?? {};
        cur[m.module_key] = m.enabled;
        modulesByTenant.set(m.tenant_id, cur);
      }

      return tRes.rows.map((row) => {
        const mods = modulesByTenant.get(row.id) ?? {};
        const tempPwd = decryptTempPassword(row.admin_temp_password_enc);
        return {
          id: row.id,
          name: row.name,
          subdomain: row.subdomain,
          address1: row.address1 || '',
          address2: row.address2 || '',
          city: row.city || '',
          state: row.state || '',
          pincode: row.pincode || '',
          gstin: row.gstin || '',
          contactPerson: row.contact_person || '',
          contactEmail: row.contact_email || '',
          contactPhone: row.contact_phone || '',
          adminName: row.admin_name || row.contact_person || '',
          adminEmail: row.admin_email || row.contact_email || '',
          adminPhone: row.admin_phone || row.contact_phone || '',
          bedCount: Number(row.bed_count) || 30,
          status: row.status as 'active' | 'trial' | 'suspended',
          onboardedAt: (row.onboarded_at || '').slice(0, 10),
          services: {
            opd: mods.opd ?? true,
            ipd: mods.ipd ?? true,
            pharmacy: mods.pharmacy ?? true,
            radiology: mods.radiology ?? true,
            tpa: mods.tpa ?? true,
            sms: mods.sms ?? true,
            whatsapp: mods.whatsapp ?? true,
            tallyExport: mods.tallyExport ?? mods.tally_export ?? true,
          },
          customMonthlyFee: Number(row.monthly_fee ?? 15000),
          billingCycle: (row.billing_cycle as 'monthly' | 'quarterly' | 'annual') || 'monthly',
          paymentTerms: row.payment_terms || 'NEFT / Bank Transfer within 10 days',
          paymentStatus: (row.payment_status as 'paid' | 'pending' | 'overdue') || 'paid',
          lastPaymentDate: row.last_payment_date ? row.last_payment_date.slice(0, 10) : undefined,
          adminTempPassword: tempPwd ?? undefined,
          adminPasswordResetAt: row.admin_password_reset_at || undefined,
          adminPasswordState: tempPwd ? ('temp' as const) : ('custom' as const),
        };
      });
    });

    return res.json({ tenants });
  } catch (err) {
    console.error('[SuperAdmin] GET /tenants error:', err);
    return res.status(500).json({ error: 'Failed to load hospitals' });
  }
});

router.post('/tenants', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const b = req.body ?? {};
    const name = String(b.name || '').trim();
    const subdomain = String(b.subdomain || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!name || !subdomain) {
      return res.status(400).json({ error: 'Hospital name and subdomain are required' });
    }

    const adminEmail = String(b.adminEmail || b.contactEmail || `admin@${subdomain}.hospitrix.com`)
      .trim()
      .toLowerCase();
    const adminName = String(b.adminName || b.contactPerson || 'Hospital Administrator').trim();
    const adminPhone = String(b.adminPhone || b.contactPhone || '').trim();
    const rawPassword = String(b.adminTempPassword || 'Hosp@2026');
    const passwordHash = await bcrypt.hash(rawPassword, 10);

    const created = await withSystemTx(async (client) => {
      const existing = await client.query(`SELECT id FROM hms.tenants WHERE lower(subdomain::text) = $1 AND deleted_at IS NULL`, [subdomain]);
      if (existing.rows.length > 0) {
        throw Object.assign(new Error(`Subdomain "${subdomain}" is already registered`), { status: 409 });
      }

      const tempPwdEnc = encryptTempPassword(rawPassword);
      const tRes = await client.query<{ id: string; onboarded_at: string }>(
        `INSERT INTO hms.tenants (name, subdomain, status, address1, address2, city, state, pincode, gstin, contact_person, contact_email, contact_phone, bed_count, admin_temp_password_enc, admin_password_reset_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now())
         RETURNING id, onboarded_at::text`,
        [
          name,
          subdomain,
          b.status || 'active',
          b.address1 || '',
          b.address2 || null,
          b.city || '',
          b.state || 'Maharashtra',
          b.pincode || '000000',
          b.gstin || null,
          b.contactPerson || adminName,
          String(b.contactEmail || adminEmail).trim().toLowerCase(),
          b.contactPhone || adminPhone,
          Number(b.bedCount) || 30,
          tempPwdEnc,
        ],
      );
      const tenantId = tRes.rows[0].id;
      const onboardedAt = tRes.rows[0].onboarded_at.slice(0, 10);

      const uidPrefix = subdomain.replace(/[^a-z0-9]/gi, '').slice(0, 3).toUpperCase() || 'HSP';
      await client.query(
        `INSERT INTO hms.hospital_profiles (tenant_id, legal_name, address1, address2, city, state, pincode, phones, emails, gstin, uid_prefix, invoice_prefix)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'INV')
         ON CONFLICT (tenant_id) DO UPDATE SET uid_prefix = EXCLUDED.uid_prefix`,
        [
          tenantId,
          name,
          b.address1 || '',
          b.address2 || '',
          b.city || '',
          b.state || 'Maharashtra',
          b.pincode || '',
          b.contactPhone ? [String(b.contactPhone)] : [],
          b.contactEmail ? [String(b.contactEmail)] : [],
          b.gstin || '',
          uidPrefix,
        ],
      );

      await client.query(
        `INSERT INTO hms.branches (tenant_id, code, name, is_default, address, city, state, pincode, phone, status)
         VALUES ($1, 'MAIN', 'Main Campus', true, $2, $3, $4, $5, $6, 'active')`,
        [
          tenantId,
          b.address1 || '',
          b.city || '',
          b.state || 'Maharashtra',
          b.pincode || '',
          b.contactPhone || null,
        ],
      );

      const services = (b.services ?? {}) as Record<string, unknown>;
      for (const mk of MODULE_KEYS) {
        await client.query(
          `INSERT INTO hms.tenant_modules (tenant_id, module_key, enabled)
           VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = EXCLUDED.enabled`,
          [tenantId, mk, readServiceFlag(services, mk, true)],
        );
      }

      await client.query(
        `INSERT INTO hms.tenant_subscriptions (tenant_id, monthly_fee, billing_cycle, payment_terms, payment_status, last_payment_date)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          tenantId,
          Number(b.customMonthlyFee ?? 15000),
          b.billingCycle || 'monthly',
          b.paymentTerms || 'NEFT / Bank Transfer within 10 days',
          b.paymentStatus || 'paid',
          b.lastPaymentDate || null,
        ],
      );

      // Seed standard system roles for the new hospital
      let adminRoleId: string | null = null;
      for (const r of DEFAULT_ROLE_DEFS) {
        const rRes = await client.query<{ id: string }>(
          `INSERT INTO hms.roles (tenant_id, key, name, is_system)
           VALUES ($1, $2, $3, true)
           RETURNING id`,
          [tenantId, r.key, r.name],
        );
        if (r.key === 'admin') adminRoleId = rRes.rows[0].id;
      }

      // Copy RBAC permission matrix from the template tenant (MediCore)
      await client.query(
        `INSERT INTO hms.role_permissions (tenant_id, role_id, module, action)
         SELECT r.tenant_id, r.id, tpl.module, tpl.action
         FROM hms.roles r
         JOIN hms.roles tpl_r
           ON tpl_r.tenant_id = '11111111-1111-1111-1111-111111111111'::uuid
          AND tpl_r.key = r.key
         JOIN hms.role_permissions tpl
           ON tpl.role_id = tpl_r.id
         WHERE r.tenant_id = $1
         ON CONFLICT DO NOTHING`,
        [tenantId],
      );

      // Seed a default General Medicine department
      await client.query(
        `INSERT INTO hms.departments (tenant_id, name, opd_active, ipd_active, status)
         VALUES ($1, 'General Medicine', true, true, 'active')`,
        [tenantId],
      );

      // Create/link Hospital Admin user & membership
      const uRes = await client.query<{ id: string }>(
        `INSERT INTO hms.app_users (email, password_hash, full_name, phone, status, must_change_password)
         VALUES ($1, $2, $3, $4, 'active', true)
         ON CONFLICT (email) DO UPDATE SET
           password_hash = COALESCE(EXCLUDED.password_hash, hms.app_users.password_hash),
           full_name = EXCLUDED.full_name,
           phone = COALESCE(NULLIF(EXCLUDED.phone, ''), hms.app_users.phone),
           must_change_password = true
         RETURNING id`,
        [adminEmail, passwordHash, adminName, adminPhone || null],
      );
      const userId = uRes.rows[0].id;

      const mRes = await client.query<{ id: string }>(
        `INSERT INTO hms.tenant_memberships (tenant_id, user_id, employee_id, status)
         VALUES ($1, $2, 'EMP-001', 'active')
         RETURNING id`,
        [tenantId, userId],
      );
      if (adminRoleId) {
        await client.query(
          `INSERT INTO hms.membership_roles (tenant_id, membership_id, role_id, is_primary)
           VALUES ($1, $2, $3, true)
           ON CONFLICT DO NOTHING`,
          [tenantId, mRes.rows[0].id, adminRoleId],
        );
      }

      return { id: tenantId, onboardedAt };
    });

    return res.status(201).json({
      tenant: {
        ...b,
        id: created.id,
        subdomain,
        onboardedAt: created.onboardedAt,
      },
    });
  } catch (err: unknown) {
    const status = (err as { status?: number })?.status || 500;
    const message = err instanceof Error ? err.message : 'Failed to create hospital';
    console.error('[SuperAdmin] POST /tenants error:', err);
    return res.status(status).json({ error: message });
  }
});

router.patch('/tenants/:id', requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const tenantId = String(req.params.id);
    const b = req.body ?? {};

    await withSystemTx(async (client) => {
      await client.query(
        `UPDATE hms.tenants
         SET name = COALESCE($2, name),
             status = COALESCE($3, status),
             address1 = COALESCE($4, address1),
             address2 = COALESCE($5, address2),
             city = COALESCE($6, city),
             state = COALESCE($7, state),
             pincode = COALESCE($8, pincode),
             gstin = COALESCE($9, gstin),
             contact_person = COALESCE($10, contact_person),
             contact_email = COALESCE($11, contact_email),
             contact_phone = COALESCE($12, contact_phone),
             bed_count = COALESCE($13, bed_count),
             updated_at = now()
         WHERE id = $1`,
        [
          tenantId,
          b.name ?? null,
          b.status ?? null,
          b.address1 ?? null,
          b.address2 ?? null,
          b.city ?? null,
          b.state ?? null,
          b.pincode ?? null,
          b.gstin ?? null,
          b.contactPerson ?? null,
          b.contactEmail ?? null,
          b.contactPhone ?? null,
          b.bedCount !== undefined ? Number(b.bedCount) : null,
        ],
      );

      if (b.services && typeof b.services === 'object') {
        const services = b.services as Record<string, unknown>;
        for (const mk of MODULE_KEYS) {
          if (mk in services || (mk === 'tally_export' && 'tallyExport' in services)) {
            await client.query(
              `INSERT INTO hms.tenant_modules (tenant_id, module_key, enabled)
               VALUES ($1, $2, $3)
               ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
              [tenantId, mk, readServiceFlag(services, mk, true)],
            );
          }
        }
      }

      if (b.customMonthlyFee !== undefined || b.billingCycle !== undefined || b.paymentStatus !== undefined) {
        await client.query(
          `UPDATE hms.tenant_subscriptions
           SET monthly_fee = COALESCE($2, monthly_fee),
               billing_cycle = COALESCE($3, billing_cycle),
               payment_terms = COALESCE($4, payment_terms),
               payment_status = COALESCE($5, payment_status),
               last_payment_date = COALESCE($6, last_payment_date),
               updated_at = now()
           WHERE tenant_id = $1`,
          [
            tenantId,
            b.customMonthlyFee !== undefined ? Number(b.customMonthlyFee) : null,
            b.billingCycle ?? null,
            b.paymentTerms ?? null,
            b.paymentStatus ?? null,
            b.lastPaymentDate ?? null,
          ],
        );
      }

      if (b.adminTempPassword) {
        const plain = String(b.adminTempPassword);
        const hash = await bcrypt.hash(plain, 10);
        const enc = encryptTempPassword(plain);
        await client.query(
          `UPDATE hms.app_users u
           SET password_hash = $2, must_change_password = true, updated_at = now()
           FROM hms.tenant_memberships tm
           JOIN hms.membership_roles mr ON mr.membership_id = tm.id
           JOIN hms.roles r ON r.id = mr.role_id
           WHERE tm.user_id = u.id AND tm.tenant_id = $1 AND r.key = 'admin'`,
          [tenantId, hash],
        );
        await client.query(
          `UPDATE hms.tenants
           SET admin_temp_password_enc = $2, admin_password_reset_at = now(), updated_at = now()
           WHERE id = $1`,
          [tenantId, enc],
        );
      }
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('[SuperAdmin] PATCH /tenants/:id error:', err);
    return res.status(500).json({ error: 'Failed to update hospital' });
  }
});

export default router;
