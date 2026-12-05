import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { withSystemTx, withTenantTx } from '../config/database';
import { AuthRequest } from '../middleware/auth';

const DEMO_PASSWORDS: Record<string, string> = {
  'admin@medicore.os': 'admin123',
  'doctor@medicore.os': 'doctor123',
  'reception@medicore.os': 'reception123',
  'nurse@medicore.os': 'nurse123',
  'billing@medicore.os': 'billing123',
  'tpa@medicore.os': 'tpa123',
  'radiologist@medicore.os': 'radio123',
  'radtech@medicore.os': 'radtech123',
  'pos@medicore.os': 'pos123',
  'storemanager@medicore.os': 'store123',
};

export const login = async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const subdomain = String(req.body?.tenantSubdomain || req.body?.hospitalCode || '')
      .trim()
      .toLowerCase();

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const authResult = await withSystemTx(async (client) => {
      const userRes = await client.query<{
        id: string;
        email: string;
        full_name: string;
        password_hash: string | null;
        status: string;
        must_change_password: boolean;
      }>(
        `SELECT id, email::text, full_name, password_hash, status, COALESCE(must_change_password, false) AS must_change_password
         FROM hms.app_users
         WHERE email = $1 AND deleted_at IS NULL`,
        [email],
      );

      const appUser = userRes.rows[0];
      if (!appUser || appUser.status !== 'active') {
        return { error: 'Invalid credentials', status: 401 as const };
      }

      const validPassword = appUser.password_hash
        ? await bcrypt.compare(password, appUser.password_hash)
        : DEMO_PASSWORDS[email] === password;

      if (!validPassword) {
        return { error: 'Invalid credentials', status: 401 as const };
      }

      const memberRes = await client.query<{
        membership_id: string;
        tenant_id: string;
        tenant_name: string;
        subdomain: string;
        tenant_status: string;
      }>(
        `SELECT tm.id AS membership_id,
                t.id AS tenant_id,
                t.name AS tenant_name,
                t.subdomain::text AS subdomain,
                t.status AS tenant_status
         FROM hms.tenant_memberships tm
         JOIN hms.tenants t ON t.id = tm.tenant_id
         WHERE tm.user_id = $1
           AND tm.status = 'active'
           AND tm.deleted_at IS NULL
           AND t.deleted_at IS NULL
           AND ($2 = '' OR lower(t.subdomain::text) = $2)
         ORDER BY tm.created_at ASC
         LIMIT 1`,
        [appUser.id, subdomain],
      );

      const member = memberRes.rows[0];
      if (!member) {
        return { error: 'No active hospital membership found for this user', status: 403 as const };
      }
      if (member.tenant_status === 'suspended') {
        return { error: `${member.tenant_name} is currently suspended`, status: 403 as const };
      }

      return { appUser, member };
    });

    if ('error' in authResult) {
      return res.status(authResult.status).json({ error: authResult.error });
    }

    const { appUser, member } = authResult;

    const details = await withTenantTx(
      {
        tenantId: member.tenant_id,
        membershipId: member.membership_id,
        userId: appUser.id,
      },
      async (client) => {
        const rolesRes = await client.query<{ key: string; name: string; is_primary: boolean }>(
          `SELECT r.key, r.name, mr.is_primary
           FROM hms.membership_roles mr
           JOIN hms.roles r ON r.tenant_id = mr.tenant_id AND r.id = mr.role_id
           WHERE mr.membership_id = $1 AND r.deleted_at IS NULL
           ORDER BY mr.is_primary DESC, r.name ASC`,
          [member.membership_id],
        );

        const modRes = await client.query<{ module_key: string; enabled: boolean }>(
          'SELECT module_key, enabled FROM hms.tenant_modules',
        );

        const roles = rolesRes.rows.map((r) => r.key);
        const activeRole = rolesRes.rows[0]?.key || 'receptionist';
        const activeRoleName = rolesRes.rows[0]?.name || activeRole;

        await client.query(
          `UPDATE hms.tenant_memberships SET last_login = now() WHERE id = $1`,
          [member.membership_id],
        );

        await client.query(
          `INSERT INTO hms.audit_records (
            tenant_id, membership_id, user_name_snapshot, acted_as_role,
            action, module, record_type, record_id, ip, user_agent
          ) VALUES ($1, $2, $3, $4, 'login', 'admin', 'Session', $5, $6, $7)`,
          [
            member.tenant_id,
            member.membership_id,
            appUser.full_name,
            activeRoleName,
            appUser.id,
            req.ip || '',
            req.headers['user-agent'] || '',
          ],
        );

        const modules: Record<string, boolean> = {};
        for (const m of modRes.rows) {
          modules[m.module_key] = m.enabled;
        }

        return { roles, activeRole, activeRoleName, modules };
      },
    );

    const token = jwt.sign(
      {
        userId: appUser.id,
        tenantId: member.tenant_id,
        membershipId: member.membership_id,
        email: appUser.email,
        name: appUser.full_name,
        roles: details.roles,
        activeRole: details.activeRole,
        actedAsRole: details.activeRoleName,
      },
      env.JWT_SECRET,
      { expiresIn: env.JWT_EXPIRES_IN } as jwt.SignOptions,
    );

    return res.json({
      token,
      user: {
        id: appUser.id,
        membershipId: member.membership_id,
        name: appUser.full_name,
        email: appUser.email,
        role: details.activeRole,
        roles: details.roles,
        actedAsRole: details.activeRole,
        tenantId: member.tenant_id,
        hospitalName: member.tenant_name,
        subdomain: member.subdomain,
        modules: details.modules,
        mustChangePassword: Boolean(appUser.must_change_password),
      },
    });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: 'Authentication failed' });
  }
};

export const getMe = async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const profile = await client.query(
          'SELECT legal_name, uid_prefix, invoice_prefix, gstin, city, state FROM hms.hospital_profiles LIMIT 1',
        );
        const mods = await client.query<{ module_key: string; enabled: boolean }>(
          'SELECT module_key, enabled FROM hms.tenant_modules',
        );
        const modules: Record<string, boolean> = {};
        for (const m of mods.rows) modules[m.module_key] = m.enabled;

        return {
          user: {
            id: u.userId,
            membershipId: u.membershipId,
            name: u.name,
            email: u.email,
            role: u.activeRole,
            roles: u.roles,
            tenantId: u.tenantId,
          },
          hospital: profile.rows[0] ?? null,
          modules,
        };
      },
    );
    return res.json(data);
  } catch (error) {
    console.error('getMe error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
};

export const logout = async (_req: AuthRequest, res: Response) => {
  return res.json({ ok: true });
};

export const changePassword = async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const oldPassword = String(req.body?.oldPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (!oldPassword || newPassword.length < 6) {
      return res.status(400).json({ error: 'Old password and a new password (min 6 characters) are required' });
    }

    const result = await withSystemTx(async (client) => {
      const userRes = await client.query<{ id: string; email: string; password_hash: string | null }>(
        `SELECT id, email::text, password_hash FROM hms.app_users WHERE id = $1 AND deleted_at IS NULL`,
        [u.userId],
      );
      const row = userRes.rows[0];
      if (!row) return { error: 'User not found', status: 404 as const };

      const validOld = row.password_hash
        ? await bcrypt.compare(oldPassword, row.password_hash)
        : DEMO_PASSWORDS[row.email.toLowerCase()] === oldPassword;
      if (!validOld) return { error: 'Current password is incorrect', status: 401 as const };

      const newHash = await bcrypt.hash(newPassword, 10);
      await client.query(
        `UPDATE hms.app_users SET password_hash = $2, must_change_password = false, updated_at = now() WHERE id = $1`,
        [u.userId, newHash],
      );

      // Clear SuperAdmin-visible temporary password once Hospital Admin sets their own password
      if (u.roles?.includes('admin')) {
        await client.query(
          `UPDATE hms.tenants SET admin_temp_password_enc = NULL, updated_at = now() WHERE id = $1`,
          [u.tenantId],
        );
      }
      return { ok: true };
    });

    if ('error' in result) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ ok: true });
  } catch (error) {
    console.error('changePassword error:', error);
    return res.status(500).json({ error: 'Failed to update password' });
  }
};
