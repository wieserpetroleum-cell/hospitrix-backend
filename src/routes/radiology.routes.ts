import { Router, Response } from 'express';
import { AuthRequest, authenticate } from '../middleware/auth';
import { withTenantTx } from '../config/database';

const router = Router();
router.use(authenticate);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get('/workspace', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const data = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const [orders, studies, reports] = await Promise.all([
        c.query(
          `SELECT ro.*, p.uid AS patient_uid, p.full_name AS patient_name
           FROM hms.radiology_orders ro
           JOIN hms.patients p ON p.tenant_id = ro.tenant_id AND p.id = ro.patient_id
           WHERE ro.tenant_id = $1
           ORDER BY ro.ordered_at DESC`,
          [u.tenantId],
        ),
        c.query(`SELECT * FROM hms.radiology_studies WHERE tenant_id = $1 ORDER BY started_at DESC`, [u.tenantId]),
        c.query(`SELECT * FROM hms.radiology_reports WHERE tenant_id = $1 ORDER BY created_at DESC`, [u.tenantId]),
      ]);

      return {
        orders: orders.rows.map((o) => ({
          id: o.id,
          orderNo: o.order_no,
          patientUid: o.patient_uid,
          patientName: o.patient_name,
          sourceType: 'opd',
          modality: o.modality,
          studyCode: o.study_code,
          studyName: o.study_name,
          bodyPart: o.body_part || '',
          clinicalIndication: o.clinical_indication || '',
          priority: o.priority,
          contrast: Boolean(o.contrast),
          pregnancy: Boolean(o.pregnancy_flag),
          orderedBy: 'Physician',
          orderedAt: o.ordered_at,
          scheduledAt: o.scheduled_at || undefined,
          status: o.status,
        })),
        studies: studies.rows.map((s) => ({
          id: s.id,
          orderId: s.order_id,
          accessionNo: s.study_instance_uid || s.id.slice(0, 8),
          acquiredAt: s.completed_at || s.started_at || undefined,
          series: [],
        })),
        reports: reports.rows.map((r) => ({
          id: r.id,
          studyId: r.study_id,
          version: Number(r.version),
          templateId: r.template_id || undefined,
          sections: Array.isArray(r.sections) ? r.sections : [],
          criticalFinding: Boolean(r.critical_finding),
          criticalAcknowledgedAt: r.critical_acknowledged_at || undefined,
          draftedBy: 'Radiologist',
          draftedAt: r.created_at,
          verifiedBy: r.verified_by ? 'Radiologist' : undefined,
          verifiedAt: r.verified_at || undefined,
          amendmentReason: r.amendment_reason || undefined,
        })),
      };
    });
    return res.json(data);
  } catch (err) {
    console.error('[Radiology] GET /workspace error:', err);
    return res.status(500).json({ error: 'Failed to load radiology workspace' });
  }
});

router.post('/orders', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const br = await c.query(`SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC LIMIT 1`, [u.tenantId]);
      const branchId = br.rows[0]?.id;
      if (!branchId) throw new Error('Default branch not found');

      const pRes = await c.query(`SELECT id FROM hms.patients WHERE tenant_id = $1 AND uid = $2 AND deleted_at IS NULL LIMIT 1`, [u.tenantId, String(b.patientUid || '')]);
      const patientId = pRes.rows[0]?.id;
      if (!patientId) throw new Error('Patient not found');

      const modality = ['xray', 'ct', 'mri', 'usg', 'mammo', 'dexa'].includes(String(b.modality)) ? String(b.modality) : 'xray';
      const priority = ['routine', 'urgent', 'stat'].includes(String(b.priority)) ? String(b.priority) : 'routine';
      const status = ['advised', 'ordered', 'scheduled'].includes(String(b.status)) ? String(b.status) : 'ordered';
      const orderNo = String(b.orderNo || `RAD-${new Date().getFullYear()}-${Date.now().toString().slice(-5)}`);

      const ins = await c.query<{ id: string }>(
        `INSERT INTO hms.radiology_orders
         (tenant_id, branch_id, order_no, patient_id, modality, study_code, study_name, body_part, clinical_indication, priority, contrast, pregnancy_flag, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [
          u.tenantId, branchId, orderNo, patientId, modality,
          String(b.studyCode || 'RAD'), String(b.studyName || 'Imaging Study'),
          b.bodyPart || null, b.indication || null, priority,
          Boolean(b.contrast), Boolean(b.pregnancyConfirmed), status,
        ],
      );
      return { id: ins.rows[0].id, orderNo };
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    console.error('[Radiology] POST /orders error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to create radiology order' });
  }
});

router.patch('/orders/:id/status', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const orderId = String(req.params.id);
    if (!UUID_RE.test(orderId)) return res.json({ ok: true });
    const status = String(req.body?.status || 'ordered');
    const studyResult = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(`UPDATE hms.radiology_orders SET status = $2, updated_at = now() WHERE tenant_id = $1 AND id = $3::uuid`, [
        u.tenantId, status, orderId,
      ]);
      if (status === 'in-acquisition' || status === 'acquired') {
        const ex = await c.query(`SELECT id FROM hms.radiology_studies WHERE tenant_id = $1 AND order_id = $2::uuid LIMIT 1`, [u.tenantId, orderId]);
        if (!ex.rows[0]) {
          const st = await c.query<{ id: string }>(
            `INSERT INTO hms.radiology_studies (tenant_id, order_id, study_instance_uid, started_at, completed_at, technologist_membership_id)
             VALUES ($1,$2::uuid,$3,now(),$4,$5) RETURNING id`,
            [u.tenantId, orderId, `ACC-${Date.now().toString().slice(-6)}`, status === 'acquired' ? new Date().toISOString() : null, u.membershipId],
          );
          return { studyId: st.rows[0].id };
        }
        if (status === 'acquired') {
          await c.query(`UPDATE hms.radiology_studies SET completed_at = COALESCE(completed_at, now()) WHERE id = $1`, [ex.rows[0].id]);
        }
        return { studyId: ex.rows[0].id };
      }
      return {};
    });
    return res.json({ ok: true, ...studyResult });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update radiology order status' });
  }
});

router.post('/studies/:id/report', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const studyId = String(req.params.id);
    if (!UUID_RE.test(studyId)) return res.json({ id: null });
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const stRes = await c.query<{ order_id: string }>(
        `SELECT order_id FROM hms.radiology_studies WHERE tenant_id = $1 AND id = $2::uuid LIMIT 1`,
        [u.tenantId, studyId],
      );
      const orderId = stRes.rows[0]?.order_id ?? null;
      const nextOrderStatus = b.verify || b.amendmentReason ? 'verified' : 'reporting';
      if (orderId) {
        await c.query(
          `UPDATE hms.radiology_orders SET status = $2, updated_at = now() WHERE tenant_id = $1 AND id = $3::uuid`,
          [u.tenantId, nextOrderStatus, orderId],
        );
      }

      const ex = await c.query<{ id: string; version: number }>(
        `SELECT id, version FROM hms.radiology_reports WHERE tenant_id = $1 AND study_id = $2::uuid ORDER BY version DESC LIMIT 1`,
        [u.tenantId, studyId],
      );
      if (ex.rows[0] && !b.amendmentReason) {
        await c.query(
          `UPDATE hms.radiology_reports
           SET sections = $2, critical_finding = COALESCE($3, critical_finding),
               verified_by = CASE WHEN $4 THEN $5 ELSE verified_by END,
               verified_at = CASE WHEN $4 THEN COALESCE(verified_at, now()) ELSE verified_at END
           WHERE id = $1`,
          [ex.rows[0].id, JSON.stringify(b.sections || []), b.criticalFinding ?? null, Boolean(b.verify), u.membershipId],
        );
        return { id: ex.rows[0].id };
      }
      const nextVer = ex.rows[0] ? ex.rows[0].version + 1 : 1;
      const ins = await c.query<{ id: string }>(
        `INSERT INTO hms.radiology_reports
         (tenant_id, study_id, version, template_id, sections, critical_finding, drafted_by, verified_by, verified_at, amended_from_id, amendment_reason)
         VALUES ($1,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [
          u.tenantId, studyId, nextVer, b.templateId || null, JSON.stringify(b.sections || []),
          Boolean(b.criticalFinding), u.membershipId,
          b.verify || b.amendmentReason ? u.membershipId : null,
          b.verify || b.amendmentReason ? new Date().toISOString() : null,
          ex.rows[0]?.id ?? null, b.amendmentReason || null,
        ],
      );
      return { id: ins.rows[0].id };
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to save radiology report' });
  }
});

router.post('/reports/:id/acknowledge', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    if (!UUID_RE.test(String(req.params.id))) return res.json({ ok: true });
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(
        `UPDATE hms.radiology_reports SET critical_acknowledged_by = $2, critical_acknowledged_at = now() WHERE tenant_id = $1 AND id = $3::uuid`,
        [u.tenantId, u.membershipId, req.params.id],
      );
    });
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: 'Failed to acknowledge critical finding' });
  }
});

export default router;
