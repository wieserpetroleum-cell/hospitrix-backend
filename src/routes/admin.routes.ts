import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import { AuthRequest, authenticate } from '../middleware/auth';
import { withTenantTx } from '../config/database';

const router = Router();
router.use(authenticate);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.put('/hospital', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const cleanUidPrefix = b.uidPrefix
      ? String(b.uidPrefix).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 8)
      : null;
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(
        `UPDATE hms.hospital_profiles
         SET legal_name = COALESCE($2, legal_name),
             tagline = COALESCE($3, tagline),
             uid_prefix = COALESCE($4, uid_prefix),
             invoice_prefix = COALESCE($5, invoice_prefix),
             gstin = COALESCE($6, gstin),
             address1 = COALESCE($7, address1),
             address2 = COALESCE($8, address2),
             city = COALESCE($9, city),
             state = COALESCE($10, state),
             pincode = COALESCE($11, pincode),
             updated_at = now(),
             updated_by = $12
         WHERE tenant_id = $1`,
        [
          u.tenantId,
          b.name ?? b.legalName ?? null,
          b.tagline ?? null,
          cleanUidPrefix,
          b.invoicePrefix ?? null,
          b.gstin ?? null,
          b.address1 ?? null,
          b.address2 ?? null,
          b.city ?? null,
          b.state ?? null,
          b.pincode ?? null,
          u.userId,
        ],
      );
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[Admin] PUT /hospital error:', err);
    return res.status(500).json({ error: 'Failed to update hospital profile' });
  }
});

router.get('/workspace', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const [depts, docs, wards, cats, beds, roles, users] = await Promise.all([
          client.query(
            `SELECT id, name, head_doctor_id, opd_active, ipd_active, status
             FROM hms.departments WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY name`,
            [u.tenantId],
          ),
          client.query(
            `SELECT id, department_id, first_name, last_name, speciality, doctor_type, registration_no,
                    registration_expiry::text, qualification, mobile, email::text, revenue_share_model,
                    revenue_share_pct, status, schedule, leaves
             FROM hms.doctor_profiles WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY first_name, last_name`,
            [u.tenantId],
          ),
          client.query(
            `SELECT id, name, floor, gender, status FROM hms.wards WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY name`,
            [u.tenantId],
          ),
          client.query(
            `SELECT id, name, default_daily_rate FROM hms.bed_categories WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY name`,
            [u.tenantId],
          ),
          client.query(
            `SELECT id, ward_id, category_id, bed_number, daily_rate, equipment, active
             FROM hms.ward_beds WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY bed_number`,
            [u.tenantId],
          ),
          client.query(
            `SELECT id, key, name, is_system FROM hms.roles WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_system DESC, name`,
            [u.tenantId],
          ),
          client.query(
            `SELECT tm.id, u.full_name, u.email::text, u.phone, tm.employee_id, tm.department_id,
                    tm.status, tm.created_at::text, tm.last_login::text,
                    COALESCE(MAX(r.key) FILTER (WHERE mr.is_primary), 'receptionist') AS primary_role_key,
                    COALESCE(array_agg(DISTINCT r.key) FILTER (WHERE r.key IS NOT NULL), ARRAY[]::text[]) AS role_keys
             FROM hms.tenant_memberships tm
             JOIN hms.app_users u ON u.id = tm.user_id
             LEFT JOIN hms.membership_roles mr ON mr.membership_id = tm.id
             LEFT JOIN hms.roles r ON r.id = mr.role_id
             WHERE tm.tenant_id = $1 AND tm.deleted_at IS NULL AND u.deleted_at IS NULL
             GROUP BY tm.id, u.full_name, u.email, u.phone, tm.employee_id, tm.department_id, tm.status, tm.created_at, tm.last_login
             ORDER BY tm.created_at DESC`,
            [u.tenantId],
          ),
        ]);

        return {
          departments: depts.rows.map((d) => ({
            id: d.id,
            name: d.name,
            headDoctorId: d.head_doctor_id ?? undefined,
            opdActive: Boolean(d.opd_active),
            ipdActive: Boolean(d.ipd_active),
            status: d.status,
          })),
          doctors: docs.rows.map((d) => ({
            id: d.id,
            firstName: d.first_name,
            lastName: d.last_name,
            speciality: d.speciality || '',
            departmentId: d.department_id || '',
            type: d.doctor_type || 'full-time',
            mciNumber: d.registration_no || '',
            mciExpiry: d.registration_expiry ? d.registration_expiry.slice(0, 10) : undefined,
            qualification: d.qualification || '',
            mobile: d.mobile || undefined,
            email: d.email || undefined,
            revenueShareModel: d.revenue_share_model || 'pct-opd',
            revenueSharePct: Number(d.revenue_share_pct ?? 30),
            isRadiologist: Boolean(d.schedule?.isRadiologist),
            isPathologist: Boolean(d.schedule?.isPathologist),
            status: d.status || 'active',
            schedule: d.schedule || {
              daysActive: [1, 2, 3, 4, 5],
              startTime: '09:00',
              endTime: '17:00',
              slotMinutes: 15,
              opdLocation: 'OPD Block A',
              maxPatients: 30,
              bufferMinutes: 5,
            },
            leaves: Array.isArray(d.leaves) ? d.leaves : [],
          })),
          wards: wards.rows.map((w) => ({
            id: w.id,
            name: w.name,
            floor: Number(w.floor) || 1,
            gender: w.gender || 'mixed',
            status: w.status || 'active',
          })),
          bedCategories: cats.rows.map((c) => ({
            id: c.id,
            name: c.name,
            defaultDailyRate: Number(c.default_daily_rate ?? 0),
          })),
          beds: beds.rows.map((b) => ({
            id: b.id,
            wardId: b.ward_id,
            categoryId: b.category_id,
            bedNumber: b.bed_number,
            dailyRate: Number(b.daily_rate ?? 0),
            equipment: Array.isArray(b.equipment) ? b.equipment : [],
            active: Boolean(b.active),
          })),
          users: users.rows.map((usr) => {
            const parts = String(usr.full_name || '').trim().split(/\s+/);
            const firstName = parts[0] || '';
            const lastName = parts.slice(1).join(' ');
            const primaryKey = usr.primary_role_key || 'receptionist';
            const extraKeys = (usr.role_keys || []).filter((k: string) => k !== primaryKey);
            return {
              id: usr.id,
              firstName,
              lastName,
              email: usr.email,
              phone: usr.phone || undefined,
              employeeId: usr.employee_id || undefined,
              departmentId: usr.department_id || undefined,
              role: `r_${primaryKey}`,
              roles: extraKeys.length > 0 ? extraKeys.map((k: string) => `r_${k}`) : undefined,
              status: usr.status || 'active',
              createdAt: usr.created_at,
              lastLogin: usr.last_login || undefined,
            };
          }),
        };
      },
    );

    return res.json(data);
  } catch (err) {
    console.error('[Admin] GET /workspace error:', err);
    return res.status(500).json({ error: 'Failed to load admin workspace' });
  }
});

router.post('/departments', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const id = UUID_RE.test(String(b.id || '')) ? String(b.id) : null;
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      if (id) {
        const r = await c.query(
          `UPDATE hms.departments SET name=$2, head_doctor_id=$3, opd_active=$4, ipd_active=$5, status=$6, updated_at=now()
           WHERE id=$1 RETURNING id`,
          [id, b.name, UUID_RE.test(String(b.headDoctorId || '')) ? b.headDoctorId : null, b.opdActive ?? true, b.ipdActive ?? false, b.status || 'active'],
        );
        if (r.rows[0]) return r.rows[0].id;
      }
      const r = await c.query(
        `INSERT INTO hms.departments (tenant_id, name, head_doctor_id, opd_active, ipd_active, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [u.tenantId, b.name, UUID_RE.test(String(b.headDoctorId || '')) ? b.headDoctorId : null, b.opdActive ?? true, b.ipdActive ?? false, b.status || 'active', u.userId],
      );
      return r.rows[0].id;
    });
    return res.json({ id: saved });
  } catch (err) {
    console.error('[Admin] POST /departments error:', err);
    return res.status(500).json({ error: 'Failed to save department' });
  }
});

router.delete('/departments/:id', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    if (!UUID_RE.test(String(req.params.id))) return res.json({ ok: true });
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(`UPDATE hms.departments SET deleted_at = now() WHERE id = $1`, [req.params.id]);
    });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to remove department' });
  }
});

router.post('/doctors', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const id = UUID_RE.test(String(b.id || '')) ? String(b.id) : null;
    const deptId = UUID_RE.test(String(b.departmentId || '')) ? b.departmentId : null;
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const schedulePayload = {
        ...(b.schedule || {}),
        isRadiologist: Boolean(b.isRadiologist),
        isPathologist: Boolean(b.isPathologist),
      };
      if (id) {
        const r = await c.query(
          `UPDATE hms.doctor_profiles
           SET first_name=$2, last_name=$3, speciality=$4, department_id=$5, doctor_type=$6,
               registration_no=$7, registration_expiry=$8, qualification=$9, mobile=$10, email=$11,
               revenue_share_model=$12, revenue_share_pct=$13, status=$14, schedule=$15, leaves=$16, updated_at=now()
           WHERE id=$1 RETURNING id`,
          [
            id, b.firstName, b.lastName || '', b.speciality || '', deptId, b.type || 'full-time',
            b.mciNumber || '', b.mciExpiry || null, b.qualification || '', b.mobile || null, b.email || null,
            b.revenueShareModel || 'pct-opd', Number(b.revenueSharePct ?? 30), b.status || 'active',
            JSON.stringify(schedulePayload), JSON.stringify(b.leaves || []),
          ],
        );
        if (r.rows[0]) return r.rows[0].id;
      }
      const r = await c.query(
        `INSERT INTO hms.doctor_profiles
         (tenant_id, department_id, first_name, last_name, speciality, doctor_type, registration_no,
          registration_expiry, qualification, mobile, email, revenue_share_model, revenue_share_pct, status, schedule, leaves)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [
          u.tenantId, deptId, b.firstName, b.lastName || '', b.speciality || '', b.type || 'full-time',
          b.mciNumber || '', b.mciExpiry || null, b.qualification || '', b.mobile || null, b.email || null,
          b.revenueShareModel || 'pct-opd', Number(b.revenueSharePct ?? 30), b.status || 'active',
          JSON.stringify(schedulePayload), JSON.stringify(b.leaves || []),
        ],
      );
      return r.rows[0].id;
    });
    return res.json({ id: saved });
  } catch (err) {
    console.error('[Admin] POST /doctors error:', err);
    return res.status(500).json({ error: 'Failed to save doctor' });
  }
});

router.delete('/doctors/:id', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    if (!UUID_RE.test(String(req.params.id))) return res.json({ ok: true });
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(`UPDATE hms.doctor_profiles SET deleted_at = now() WHERE id = $1`, [req.params.id]);
    });
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: 'Failed to remove doctor' });
  }
});

router.post('/wards', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const id = UUID_RE.test(String(b.id || '')) ? String(b.id) : null;
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      if (id) {
        const r = await c.query(
          `UPDATE hms.wards SET name=$2, floor=$3, gender=$4, status=$5, updated_at=now() WHERE id=$1 RETURNING id`,
          [id, b.name, String(b.floor ?? 1), b.gender || 'mixed', b.status || 'active'],
        );
        if (r.rows[0]) return r.rows[0].id;
      }
      const br = await c.query<{ id: string }>(
        `SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at ASC LIMIT 1`,
        [u.tenantId],
      );
      const branchId = br.rows[0]?.id;
      if (!branchId) throw new Error('Default branch not found');
      const r = await c.query(
        `INSERT INTO hms.wards (tenant_id, branch_id, name, floor, gender, status) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [u.tenantId, branchId, b.name, String(b.floor ?? 1), b.gender || 'mixed', b.status || 'active'],
      );
      return r.rows[0].id;
    });
    return res.json({ id: saved });
  } catch (err) {
    console.error('[Admin] POST /wards error:', err);
    return res.status(500).json({ error: 'Failed to save ward' });
  }
});

router.delete('/wards/:id', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    if (!UUID_RE.test(String(req.params.id))) return res.json({ ok: true });
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(`UPDATE hms.wards SET deleted_at = now() WHERE id = $1`, [req.params.id]);
    });
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: 'Failed to remove ward' });
  }
});

router.post('/bed-categories', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const id = UUID_RE.test(String(b.id || '')) ? String(b.id) : null;
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      if (id) {
        const r = await c.query(
          `UPDATE hms.bed_categories SET name=$2, default_daily_rate=$3, updated_at=now() WHERE id=$1 RETURNING id`,
          [id, b.name, Number(b.defaultDailyRate ?? 0)],
        );
        if (r.rows[0]) return r.rows[0].id;
      }
      const r = await c.query(
        `INSERT INTO hms.bed_categories (tenant_id, name, default_daily_rate) VALUES ($1,$2,$3) RETURNING id`,
        [u.tenantId, b.name, Number(b.defaultDailyRate ?? 0)],
      );
      return r.rows[0].id;
    });
    return res.json({ id: saved });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to save bed category' });
  }
});

router.post('/beds', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    if (!UUID_RE.test(String(b.wardId || '')) || !UUID_RE.test(String(b.categoryId || ''))) {
      return res.status(400).json({ error: 'Valid wardId and categoryId are required' });
    }
    const id = UUID_RE.test(String(b.id || '')) ? String(b.id) : null;
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      if (id) {
        const r = await c.query(
          `UPDATE hms.ward_beds SET ward_id=$2, category_id=$3, bed_number=$4, daily_rate=$5, equipment=$6, active=$7, updated_at=now()
           WHERE id=$1 RETURNING id`,
          [id, b.wardId, b.categoryId, b.bedNumber, Number(b.dailyRate ?? 0), b.equipment || [], b.active ?? true],
        );
        if (r.rows[0]) return r.rows[0].id;
      }
      const capRes = await c.query<{ bed_count: number; used: string }>(
        `SELECT t.bed_count, (SELECT count(*) FROM hms.ward_beds WHERE deleted_at IS NULL) AS used
         FROM hms.tenants t WHERE t.id = $1`,
        [u.tenantId],
      );
      const cap = capRes.rows[0];
      if (cap && cap.bed_count > 0 && Number(cap.used) >= cap.bed_count) {
        throw Object.assign(new Error(`Bed capacity limit (${cap.bed_count}) reached`), { status: 400 });
      }
      const br = await c.query<{ id: string }>(
        `SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at ASC LIMIT 1`,
        [u.tenantId],
      );
      const branchId = br.rows[0]?.id;
      if (!branchId) throw new Error('Default branch not found');
      const r = await c.query(
        `INSERT INTO hms.ward_beds (tenant_id, branch_id, ward_id, category_id, bed_number, daily_rate, equipment, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [u.tenantId, branchId, b.wardId, b.categoryId, b.bedNumber, Number(b.dailyRate ?? 0), b.equipment || [], b.active ?? true],
      );
      return r.rows[0].id;
    });
    return res.json({ id: saved });
  } catch (err: unknown) {
    const status = (err as { status?: number })?.status || 500;
    return res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to save bed' });
  }
});

router.post('/users', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const email = String(b.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'Email is required' });

    const fullName = `${String(b.firstName || '').trim()} ${String(b.lastName || '').trim()}`.trim() || email;
    const primaryKey = String(b.role || 'receptionist').replace(/^r_/, '');
    const extraKeys: string[] = Array.isArray(b.roles) ? b.roles.map((r: string) => String(r).replace(/^r_/, '')) : [];
    const deptId = UUID_RE.test(String(b.departmentId || '')) ? b.departmentId : null;
    const passwordHash = b.tempPassword ? await bcrypt.hash(String(b.tempPassword), 10) : null;

    const savedId = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const uRes = await c.query<{ id: string }>(
        `INSERT INTO hms.app_users (email, password_hash, full_name, phone, status)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE SET
           full_name = EXCLUDED.full_name,
           phone = COALESCE(EXCLUDED.phone, hms.app_users.phone),
           password_hash = COALESCE(EXCLUDED.password_hash, hms.app_users.password_hash),
           updated_at = now()
         RETURNING id`,
        [email, passwordHash, fullName, b.phone || null, b.status || 'active'],
      );
      const userId = uRes.rows[0].id;

      let membershipId: string;
      const existingMem = await c.query<{ id: string }>(
        `SELECT id FROM hms.tenant_memberships WHERE tenant_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
        [u.tenantId, userId],
      );
      if (existingMem.rows[0]) {
        membershipId = existingMem.rows[0].id;
        await c.query(
          `UPDATE hms.tenant_memberships SET employee_id=$2, department_id=$3, status=$4, updated_at=now() WHERE id=$1`,
          [membershipId, b.employeeId || null, deptId, b.status || 'active'],
        );
      } else {
        const insMem = await c.query<{ id: string }>(
          `INSERT INTO hms.tenant_memberships (tenant_id, user_id, employee_id, department_id, status)
           VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [u.tenantId, userId, b.employeeId || null, deptId, b.status || 'active'],
        );
        membershipId = insMem.rows[0].id;
      }

      await c.query(`DELETE FROM hms.membership_roles WHERE membership_id = $1`, [membershipId]);
      const allKeys = Array.from(new Set([primaryKey, ...extraKeys]));
      for (const key of allKeys) {
        const rRes = await c.query<{ id: string }>(
          `SELECT id FROM hms.roles WHERE tenant_id = $1 AND key = $2 AND deleted_at IS NULL LIMIT 1`,
          [u.tenantId, key],
        );
        if (rRes.rows[0]) {
          await c.query(
            `INSERT INTO hms.membership_roles (tenant_id, membership_id, role_id, is_primary) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
            [u.tenantId, membershipId, rRes.rows[0].id, key === primaryKey],
          );
        }
      }

      return membershipId;
    });

    return res.json({ id: savedId });
  } catch (err) {
    console.error('[Admin] POST /users error:', err);
    return res.status(500).json({ error: 'Failed to save user' });
  }
});

router.post('/users/:id/reset-password', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const newPassword = String(req.body?.password || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!newPassword || newPassword.length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters' });
    }
    const hash = await bcrypt.hash(newPassword, 10);
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      if (UUID_RE.test(String(req.params.id))) {
        await c.query(
          `UPDATE hms.app_users au
           SET password_hash = $1, updated_at = now()
           FROM hms.tenant_memberships tm
           WHERE tm.user_id = au.id AND tm.tenant_id = $2 AND tm.id = $3`,
          [hash, u.tenantId, req.params.id],
        );
      } else if (email) {
        await c.query(
          `UPDATE hms.app_users au
           SET password_hash = $1, updated_at = now()
           FROM hms.tenant_memberships tm
           WHERE tm.user_id = au.id AND tm.tenant_id = $2 AND au.email = $3`,
          [hash, u.tenantId, email],
        );
      }
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[Admin] POST /users/:id/reset-password error:', err);
    return res.status(500).json({ error: 'Failed to reset password' });
  }
});

router.post('/roles', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Role name is required' });
    const key = String(b.id || name).toLowerCase().replace(/^r_/, '').replace(/[^a-z0-9_]/g, '_') || `custom_${Date.now()}`;
    const savedId = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const existing = await c.query<{ id: string }>(
        `SELECT id FROM hms.roles WHERE tenant_id = $1 AND key = $2 AND deleted_at IS NULL LIMIT 1`,
        [u.tenantId, key],
      );
      let roleId: string;
      if (existing.rows[0]) {
        roleId = existing.rows[0].id;
        await c.query(`UPDATE hms.roles SET name = $2, updated_at = now() WHERE id = $1`, [roleId, name]);
      } else {
        const ins = await c.query<{ id: string }>(
          `INSERT INTO hms.roles (tenant_id, key, name, is_system) VALUES ($1, $2, $3, false) RETURNING id`,
          [u.tenantId, key, name],
        );
        roleId = ins.rows[0].id;
      }

      if (b.permissions && typeof b.permissions === 'object') {
        const ALLOWED_MODS = new Set(['patient', 'appointments', 'opd', 'ipd', 'billing', 'tpa', 'pharmacy', 'radiology', 'notifications', 'admin']);
        const ALLOWED_ACTS = new Set(['view', 'create', 'edit', 'delete', 'approve', 'export']);
        await c.query(`DELETE FROM hms.role_permissions WHERE tenant_id = $1 AND role_id = $2`, [u.tenantId, roleId]);
        for (const [rawMod, actions] of Object.entries(b.permissions as Record<string, Record<string, boolean>>)) {
          if (!actions || typeof actions !== 'object') continue;
          const mod = rawMod === 'patients' ? 'patient' : rawMod;
          if (!ALLOWED_MODS.has(mod)) continue;
          for (const [act, allowed] of Object.entries(actions)) {
            if (allowed && ALLOWED_ACTS.has(act)) {
              await c.query(
                `INSERT INTO hms.role_permissions (tenant_id, role_id, module, action) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
                [u.tenantId, roleId, mod, act],
              );
            }
          }
        }
      }
      return roleId;
    });
    return res.json({ id: savedId });
  } catch (err) {
    console.error('[Admin] POST /roles error:', err);
    return res.status(500).json({ error: 'Failed to save role' });
  }
});

router.get('/audit', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const rows = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const r = await c.query(
        `SELECT id, at, membership_id AS "userId", user_name_snapshot AS "userName",
                acted_as_role AS role, acted_as_role AS "actedAsRole", action, module,
                record_type AS "recordType", record_id AS "recordId",
                patient_name_snapshot AS "patientName", ip, COALESCE(user_agent, 'browser') AS "userAgent",
                before_json AS "beforeJson", after_json AS "afterJson"
         FROM hms.audit_records
         WHERE tenant_id = $1
         ORDER BY at DESC
         LIMIT 200`,
        [u.tenantId],
      );
      return r.rows;
    });
    return res.json({ records: rows });
  } catch (err) {
    console.error('[Admin] GET /audit error:', err);
    return res.status(500).json({ error: 'Failed to load audit records' });
  }
});

router.post('/audit', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(
        `INSERT INTO hms.audit_records
         (tenant_id, membership_id, user_name_snapshot, acted_as_role, action, module, record_type, record_id, patient_name_snapshot, before_json, after_json, ip)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          u.tenantId,
          u.membershipId,
          String(b.userName || u.name || 'Staff'),
          String(b.actedAsRole || u.actedAsRole || 'admin'),
          String(b.action || 'edited'),
          String(b.module || 'admin'),
          String(b.recordType || 'Record'),
          String(b.recordId || 'local'),
          b.patientName || null,
          b.beforeJson ? JSON.stringify(b.beforeJson) : null,
          b.afterJson ? JSON.stringify(b.afterJson) : null,
          req.ip || 'web',
        ],
      );
    });
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('[Admin] POST /audit error:', err);
    return res.status(500).json({ error: 'Failed to write audit log' });
  }
});

export default router;
