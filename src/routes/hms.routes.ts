import { Router, Response } from 'express';
import { authenticate, checkModule, requirePermission, AuthRequest } from '../middleware/auth';
import { withTenantTx } from '../config/database';

const router = Router();
router.use(authenticate);

function getPageParams(query: Record<string, unknown>) {
  const page = Math.max(1, Number(query.page) || 1);
  const raw = Number(query.pageSize) || 25;
  const pageSize = [25, 50, 100, 150].includes(raw) ? raw : Math.min(150, Math.max(1, raw));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

// 1. Hospital Bootstrap (Profile, SOP, Modules, Branches, Depts, Doctors, Wards/Beds, Services)
router.get('/bootstrap', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const [profile, sop, branches, departments, doctors, wards, beds, services] = await Promise.all([
          client.query('SELECT * FROM hms.hospital_profiles WHERE tenant_id = $1 LIMIT 1', [u.tenantId]),
          client.query('SELECT * FROM hms.sop_settings WHERE tenant_id = $1 LIMIT 1', [u.tenantId]),
          client.query('SELECT * FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, name', [u.tenantId]),
          client.query('SELECT * FROM hms.departments WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY name', [u.tenantId]),
          client.query('SELECT * FROM hms.doctor_profiles WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY first_name, last_name', [u.tenantId]),
          client.query('SELECT * FROM hms.wards WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY name', [u.tenantId]),
          client.query(
            `SELECT wb.*, w.name AS ward_name, bc.name AS category_name
             FROM hms.ward_beds wb
             JOIN hms.wards w ON w.tenant_id = wb.tenant_id AND w.id = wb.ward_id
             JOIN hms.bed_categories bc ON bc.tenant_id = wb.tenant_id AND bc.id = wb.category_id
             WHERE wb.tenant_id = $1 AND wb.deleted_at IS NULL
             ORDER BY w.name, wb.bed_number`,
            [u.tenantId],
          ),
          client.query('SELECT * FROM hms.services WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY category, name', [u.tenantId]),
        ]);
        return {
          hospitalProfile: profile.rows[0] ?? null,
          sopSettings: sop.rows[0] ?? null,
          branches: branches.rows,
          departments: departments.rows,
          doctors: doctors.rows,
          wards: wards.rows,
          beds: beds.rows,
          services: services.rows,
        };
      },
    );
    return res.json(data);
  } catch (err) {
    console.error('bootstrap error:', err);
    return res.status(500).json({ error: 'Failed to load hospital configuration' });
  }
});

// 2. OPD Appointments & Consultations
router.get('/appointments', checkModule('opd'), requirePermission('appointments', 'view'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const { page, pageSize, offset } = getPageParams(req.query as Record<string, unknown>);
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const countRes = await client.query<{ total: string }>('SELECT count(*) AS total FROM hms.appointments WHERE tenant_id = $1 AND deleted_at IS NULL', [u.tenantId]);
        const rowsRes = await client.query(
          `SELECT a.*, p.uid AS patient_uid, p.full_name AS patient_name,
                  dp.first_name || ' ' || dp.last_name AS doctor_name
           FROM hms.appointments a
           JOIN hms.patients p ON p.tenant_id = a.tenant_id AND p.id = a.patient_id
           JOIN hms.doctor_profiles dp ON dp.tenant_id = a.tenant_id AND dp.id = a.doctor_id
           WHERE a.tenant_id = $1 AND a.deleted_at IS NULL
           ORDER BY a.appt_start DESC
           LIMIT $2 OFFSET $3`,
          [u.tenantId, pageSize, offset],
        );
        return { appointments: rowsRes.rows, total: Number(countRes.rows[0]?.total || 0), page, pageSize };
      },
    );
    return res.json(data);
  } catch (err) {
    console.error('get appointments error:', err);
    return res.status(500).json({ error: 'Failed to load appointments' });
  }
});

router.post('/consultations/:id/sign', checkModule('opd'), requirePermission('opd', 'approve'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const signed = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const r = await client.query('SELECT * FROM hms.sign_consultation($1)', [req.params.id]);
        return r.rows[0];
      },
    );
    return res.json(signed);
  } catch (err: any) {
    return res.status(403).json({ error: err?.message || 'Unable to sign consultation' });
  }
});

// 3. IPD Admissions, Clinical Discharge & Accounts-Only Gate Pass
router.get('/admissions', checkModule('ipd'), requirePermission('ipd', 'view'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const { page, pageSize, offset } = getPageParams(req.query as Record<string, unknown>);
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const countRes = await client.query<{ total: string }>('SELECT count(*) AS total FROM hms.admissions WHERE tenant_id = $1', [u.tenantId]);
        const rowsRes = await client.query(
          `SELECT adm.*, p.uid AS patient_uid, p.full_name AS patient_name,
                  ds.signed_at AS clinical_signed_at, gp.pass_no AS gate_pass_no, gp.issued_at AS gate_pass_issued_at,
                  abs_cur.bed_id, wb.bed_number, w.name AS ward
           FROM hms.admissions adm
           JOIN hms.patients p ON p.tenant_id = adm.tenant_id AND p.id = adm.patient_id
           LEFT JOIN hms.discharge_summaries ds ON ds.tenant_id = adm.tenant_id AND ds.admission_id = adm.id
           LEFT JOIN hms.gate_passes gp ON gp.tenant_id = adm.tenant_id AND gp.admission_id = adm.id
           LEFT JOIN LATERAL (
             SELECT bed_id FROM hms.admission_bed_stays
             WHERE tenant_id = adm.tenant_id AND admission_id = adm.id
             ORDER BY lower(during) DESC LIMIT 1
           ) abs_cur ON true
           LEFT JOIN hms.ward_beds wb ON wb.tenant_id = adm.tenant_id AND wb.id = abs_cur.bed_id
           LEFT JOIN hms.wards w ON w.tenant_id = adm.tenant_id AND w.id = wb.ward_id
           WHERE adm.tenant_id = $1
           ORDER BY adm.admitted_at DESC
           LIMIT $2 OFFSET $3`,
          [u.tenantId, pageSize, offset],
        );
        return { admissions: rowsRes.rows, total: Number(countRes.rows[0]?.total || 0), page, pageSize };
      },
    );
    return res.json(data);
  } catch (err) {
    console.error('get admissions error:', err);
    return res.status(500).json({ error: 'Failed to load admissions' });
  }
});

router.post('/admissions', checkModule('ipd'), requirePermission('ipd', 'create'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const saved = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const br = await client.query<{ id: string }>(
          `SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at ASC LIMIT 1`,
          [u.tenantId],
        );
        const branchId = br.rows[0]?.id;
        if (!branchId) throw new Error('Default branch not found');

        let patientId = UUID_RE.test(String(b.patientId || '')) ? String(b.patientId) : null;
        if (!patientId && b.patientUid) {
          const pRes = await client.query<{ id: string }>(
            `SELECT id FROM hms.patients WHERE tenant_id = $1 AND uid = $2 AND deleted_at IS NULL LIMIT 1`,
            [u.tenantId, String(b.patientUid)],
          );
          patientId = pRes.rows[0]?.id ?? null;
        }
        if (!patientId) throw new Error('Patient not found in database');

        let primaryDoctorId = UUID_RE.test(String(b.primaryDoctorId || '')) ? String(b.primaryDoctorId) : null;
        if (!primaryDoctorId) {
          const dRes = await client.query<{ id: string }>(
            `SELECT id FROM hms.doctor_profiles WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`,
            [u.tenantId],
          );
          primaryDoctorId = dRes.rows[0]?.id ?? null;
        }
        if (!primaryDoctorId) throw new Error('Primary doctor not found in database');

        const admNo = String(b.admissionNo || `ADM-${Date.now().toString().slice(-6)}`);
        const r = await client.query(
          `INSERT INTO hms.admissions (tenant_id, branch_id, admission_no, patient_id, primary_doctor_id, allocated_by, reason, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'active')
           RETURNING *`,
          [u.tenantId, branchId, admNo, patientId, primaryDoctorId, u.membershipId, String(b.reason || 'Inpatient admission')],
        );
        const createdAdm = r.rows[0];
        if (b.bedId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(b.bedId))) {
          await client.query(
            `INSERT INTO hms.admission_bed_stays (tenant_id, admission_id, bed_id, during, transfer_reason, transferred_by)
             VALUES ($1, $2, $3::uuid, tstzrange(now(), 'infinity', '[)'), 'Initial admission', $4)`,
            [u.tenantId, createdAdm.id, String(b.bedId), u.membershipId],
          );
        }
        return createdAdm;
      },
    );
    return res.status(201).json(saved);
  } catch (err: any) {
    console.error('create admission error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to create admission' });
  }
});

router.post('/admissions/:id/discharge/clinical', checkModule('ipd'), requirePermission('ipd', 'approve'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const { hospitalCourse, condition = 'stable', followUpInstructions } = req.body;
    const summary = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const r = await client.query(
          'SELECT * FROM hms.sign_clinical_discharge($1, $2, $3, $4)',
          [req.params.id, hospitalCourse || 'Stable course', condition, followUpInstructions || null],
        );
        return r.rows[0];
      },
    );
    return res.json(summary);
  } catch (err: any) {
    return res.status(403).json({ error: err?.message || 'Unable to sign clinical discharge' });
  }
});

router.post('/admissions/:id/gate-pass', checkModule('ipd'), requirePermission('billing', 'approve'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const gp = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const r = await client.query('SELECT * FROM hms.issue_gate_pass($1)', [req.params.id]);
        return r.rows[0];
      },
    );
    return res.status(201).json(gp);
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Unable to issue Gate Pass' });
  }
});

// 4. Billing & Revenue Ledger (with derived hms.invoice_balances)
router.get('/billing/ledger', requirePermission('billing', 'view'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const { page, pageSize, offset } = getPageParams(req.query as Record<string, unknown>);
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const countRes = await client.query<{ total: string }>('SELECT count(*) AS total FROM hms.invoices WHERE tenant_id = $1', [u.tenantId]);
        const rowsRes = await client.query(
          `SELECT i.id, i.invoice_no, i.patient_name_snapshot, p.uid AS patient_uid,
                  i.source_type, i.subtotal, i.tax_amount, i.total, i.status, i.created_at,
                  b.allocated AS paid, b.adjusted, b.credited, b.balance
           FROM hms.invoices i
           JOIN hms.patients p ON p.tenant_id = i.tenant_id AND p.id = i.patient_id
           JOIN hms.invoice_balances b ON b.tenant_id = i.tenant_id AND b.invoice_id = i.id
           WHERE i.tenant_id = $1
           ORDER BY i.created_at DESC, i.id DESC
           LIMIT $2 OFFSET $3`,
          [u.tenantId, pageSize, offset],
        );
        return { invoices: rowsRes.rows, total: Number(countRes.rows[0]?.total || 0), page, pageSize };
      },
    );
    return res.json(data);
  } catch (err) {
    console.error('billing ledger error:', err);
    return res.status(500).json({ error: 'Failed to load billing ledger' });
  }
});

// 5. Radiology
router.get('/radiology/orders', checkModule('radiology'), requirePermission('radiology', 'view'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const { page, pageSize, offset } = getPageParams(req.query as Record<string, unknown>);
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const countRes = await client.query<{ total: string }>('SELECT count(*) AS total FROM hms.radiology_orders WHERE tenant_id = $1', [u.tenantId]);
        const rowsRes = await client.query(
          `SELECT ro.*, p.uid AS patient_uid, p.full_name AS patient_name
           FROM hms.radiology_orders ro
           JOIN hms.patients p ON p.tenant_id = ro.tenant_id AND p.id = ro.patient_id
           WHERE ro.tenant_id = $1
           ORDER BY ro.ordered_at DESC, ro.id DESC
           LIMIT $2 OFFSET $3`,
          [u.tenantId, pageSize, offset],
        );
        return { orders: rowsRes.rows, total: Number(countRes.rows[0]?.total || 0), page, pageSize };
      },
    );
    return res.json(data);
  } catch (err) {
    console.error('radiology orders error:', err);
    return res.status(500).json({ error: 'Failed to load radiology orders' });
  }
});

router.post('/radiology/reports/:id/verify', checkModule('radiology'), requirePermission('radiology', 'approve'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const report = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const r = await client.query('SELECT * FROM hms.verify_radiology_report($1)', [req.params.id]);
        return r.rows[0];
      },
    );
    return res.json(report);
  } catch (err: any) {
    return res.status(403).json({ error: err?.message || 'Unable to verify report' });
  }
});

// 6. Pharmacy
router.get('/pharmacy/medicines', checkModule('pharmacy'), requirePermission('pharmacy', 'view'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const { page, pageSize, offset } = getPageParams(req.query as Record<string, unknown>);
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const countRes = await client.query<{ total: string }>('SELECT count(*) AS total FROM hms.medicines WHERE tenant_id = $1 AND deleted_at IS NULL', [u.tenantId]);
        const medsRes = await client.query(
          `SELECT m.*,
                  coalesce(json_agg(mb ORDER BY mb.expiry_date ASC) FILTER (WHERE mb.id IS NOT NULL), '[]'::json) AS batches
           FROM hms.medicines m
           LEFT JOIN hms.medicine_batches mb ON mb.tenant_id = m.tenant_id AND mb.medicine_id = m.id
           WHERE m.tenant_id = $1 AND m.deleted_at IS NULL
           GROUP BY m.id
           ORDER BY m.name ASC
           LIMIT $2 OFFSET $3`,
          [u.tenantId, pageSize, offset],
        );
        return { medicines: medsRes.rows, total: Number(countRes.rows[0]?.total || 0), page, pageSize };
      },
    );
    return res.json(data);
  } catch (err) {
    console.error('pharmacy medicines error:', err);
    return res.status(500).json({ error: 'Failed to load medicines' });
  }
});

// 7. Admin Audit Log
router.get('/admin/audit', requirePermission('admin', 'view'), async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const { page, pageSize, offset } = getPageParams(req.query as Record<string, unknown>);
    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const countRes = await client.query<{ total: string }>('SELECT count(*) AS total FROM hms.audit_records WHERE tenant_id = $1', [u.tenantId]);
        const rowsRes = await client.query(
          `SELECT * FROM hms.audit_records WHERE tenant_id = $1 ORDER BY at DESC, id DESC LIMIT $2 OFFSET $3`,
          [u.tenantId, pageSize, offset],
        );
        return { records: rowsRes.rows, total: Number(countRes.rows[0]?.total || 0), page, pageSize };
      },
    );
    return res.json(data);
  } catch (err) {
    console.error('audit log error:', err);
    return res.status(500).json({ error: 'Failed to load audit records' });
  }
});

export default router;
