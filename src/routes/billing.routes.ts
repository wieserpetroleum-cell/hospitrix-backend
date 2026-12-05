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
      const [invoices, items, paymentsRes, tpa] = await Promise.all([
        c.query(
          `SELECT i.id, i.invoice_no, p.uid AS patient_uid, i.patient_name_snapshot, i.source_type, i.source_id,
                  i.admission_id, i.subtotal, i.tax_amount, i.total, i.status, i.created_at,
                  COALESCE(b.allocated, 0) AS paid_amount, COALESCE(b.balance, i.total) AS balance
           FROM hms.invoices i
           JOIN hms.patients p ON p.tenant_id = i.tenant_id AND p.id = i.patient_id
           LEFT JOIN hms.invoice_balances b ON b.tenant_id = i.tenant_id AND b.invoice_id = i.id
           WHERE i.tenant_id = $1
           ORDER BY i.created_at DESC LIMIT 200`,
          [u.tenantId],
        ),
        c.query(`SELECT * FROM hms.invoice_items WHERE tenant_id = $1`, [u.tenantId]),
        c.query(
          `SELECT pa.invoice_id, pm.id, pm.paid_at, pm.mode, pa.amount, pm.reference, pm.acted_as_role
           FROM hms.payment_allocations pa
           JOIN hms.payments pm ON pm.tenant_id = pa.tenant_id AND pm.id = pa.payment_id
           WHERE pa.tenant_id = $1
           ORDER BY pm.paid_at ASC`,
          [u.tenantId],
        ),
        c.query(
          `SELECT tc.*, p.uid AS patient_uid, p.full_name AS patient_name, i.invoice_no
           FROM hms.tpa_claims tc
           JOIN hms.patients p ON p.tenant_id = tc.tenant_id AND p.id = tc.patient_id
           LEFT JOIN hms.invoices i ON i.tenant_id = tc.tenant_id AND i.id = tc.invoice_id
           WHERE tc.tenant_id = $1
           ORDER BY tc.created_at DESC LIMIT 200`,
          [u.tenantId],
        ),
      ]);

      const itemsByInv = new Map<string, any[]>();
      for (const it of items.rows) {
        const list = itemsByInv.get(it.invoice_id) ?? [];
        list.push({
          id: it.id,
          category: it.category,
          code: it.code || '',
          description: it.description,
          qty: Number(it.qty),
          unitPrice: Number(it.unit_price),
          amount: Number(it.amount),
          taxable: Boolean(it.taxable),
        });
        itemsByInv.set(it.invoice_id, list);
      }

      const paymentsByInv = new Map<string, any[]>();
      for (const pm of paymentsRes.rows) {
        const list = paymentsByInv.get(pm.invoice_id) ?? [];
        list.push({
          id: pm.id,
          at: pm.paid_at,
          mode: pm.mode,
          amount: Number(pm.amount),
          reference: pm.reference || undefined,
          collectedBy: pm.acted_as_role || 'Billing',
        });
        paymentsByInv.set(pm.invoice_id, list);
      }

      return {
        invoices: invoices.rows.map((inv) => ({
          id: inv.id,
          invoiceNo: inv.invoice_no,
          patientUid: inv.patient_uid,
          patientName: inv.patient_name_snapshot,
          sourceType: inv.source_type,
          sourceId: inv.source_id || undefined,
          admissionId: inv.admission_id || undefined,
          items: itemsByInv.get(inv.id) ?? [],
          subtotal: Number(inv.subtotal),
          discount: 0,
          taxRate: 0,
          taxAmount: Number(inv.tax_amount),
          total: Number(inv.total),
          paid: Number(inv.paid_amount),
          balance: Number(inv.balance),
          status: inv.balance <= 0 ? 'paid' : inv.paid_amount > 0 ? 'partial' : 'pending',
          createdAt: inv.created_at,
          payments: paymentsByInv.get(inv.id) ?? [],
          auditLog: [],
        })),
        tpaClaims: tpa.rows.map((tc) => ({
          id: tc.id,
          provider: tc.insurer_name,
          preAuthNo: tc.preauth_no || undefined,
          claimNo: tc.preauth_no || tc.id.slice(0, 8).toUpperCase(),
          invoiceId: tc.invoice_id || undefined,
          invoiceNo: tc.invoice_no || undefined,
          admissionId: tc.admission_id || undefined,
          patientUid: tc.patient_uid,
          patientName: tc.patient_name,
          tpaName: tc.tpa_name,
          insurerName: tc.insurer_name,
          policyNumber: tc.policy_number,
          claimedAmount: Number(tc.claimed_amount),
          approvedAmount: tc.approved_amount !== null ? Number(tc.approved_amount) : undefined,
          settledAmount: tc.settled_amount !== null ? Number(tc.settled_amount) : undefined,
          status: tc.status,
          lastUpdateAt: tc.last_update_at,
          createdAt: tc.created_at,
        })),
      };
    });
    return res.json(data);
  } catch (err) {
    console.error('[Billing] GET /workspace error:', err);
    return res.status(500).json({ error: 'Failed to load billing workspace' });
  }
});

router.post('/invoices', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const br = await c.query(`SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC LIMIT 1`, [u.tenantId]);
      const branchId = br.rows[0]?.id;
      if (!branchId) throw new Error('Default branch not found');

      const pRes = await c.query(`SELECT id, full_name FROM hms.patients WHERE tenant_id = $1 AND uid = $2 AND deleted_at IS NULL LIMIT 1`, [u.tenantId, String(b.patientUid || '')]);
      if (!pRes.rows[0]) throw new Error('Patient not found');
      const patientId = pRes.rows[0].id;

      const sourceType = ['opd', 'ipd', 'walkin'].includes(String(b.sourceType)) ? String(b.sourceType) : 'opd';
      const admId = UUID_RE.test(String(b.admissionId || '')) ? String(b.admissionId) : null;
      const invoiceNo = String(b.invoiceNo || `INV-${new Date().getFullYear()}-${Date.now().toString().slice(-5)}`);
      const invRes = await c.query<{ id: string }>(
        `INSERT INTO hms.invoices
         (tenant_id, branch_id, invoice_no, patient_id, patient_name_snapshot, source_type, admission_id, subtotal, tax_amount, total, status, finalized_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'finalized',now(),$11) RETURNING id`,
        [
          u.tenantId, branchId, invoiceNo, patientId, String(b.patientName || pRes.rows[0].full_name),
          sourceType, admId, Number(b.subtotal ?? 0), Number(b.taxAmount ?? b.taxTotal ?? 0), Number(b.total ?? 0), u.membershipId,
        ],
      );
      const invoiceId = invRes.rows[0].id;

      for (const it of Array.isArray(b.items) ? b.items : []) {
        await c.query(
          `INSERT INTO hms.invoice_items (tenant_id, invoice_id, category, code, description, qty, unit_price, amount, taxable)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            u.tenantId, invoiceId, String(it.category || 'misc'), it.code || null,
            String(it.description || 'Service'), Number(it.qty ?? 1), Number(it.unitPrice ?? 0),
            Number(it.amount ?? 0), Boolean(it.taxable),
          ],
        );
      }

      const incomingPayments = Array.isArray(b.payments) && b.payments.length > 0
        ? b.payments
        : Number(b.paid ?? 0) > 0
          ? [{ amount: Number(b.paid), mode: b.paymentMode || 'cash' }]
          : [];

      for (let idx = 0; idx < incomingPayments.length; idx++) {
        const pmt = incomingPayments[idx];
        const amt = Number(pmt.amount ?? 0);
        if (amt <= 0) continue;
        const payModeRaw = String(pmt.mode || b.paymentMode || 'cash').toLowerCase();
        const mode = ['cash', 'upi', 'card', 'bank', 'tpa'].includes(payModeRaw) ? payModeRaw : 'cash';
        const pmtRes = await c.query<{ id: string }>(
          `INSERT INTO hms.payments (tenant_id, branch_id, patient_id, admission_id, kind, amount, mode, reference, receipt_no, idempotency_key, collected_by, acted_as_role)
           VALUES ($1,$2,$3,$4,'receipt',$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [
            u.tenantId, branchId, patientId, admId, amt, mode, pmt.reference || null,
            `RCP-${Date.now().toString().slice(-6)}-${idx + 1}`, `invpay_${invoiceId}_${idx}`, u.membershipId, u.actedAsRole || 'billing',
          ],
        );
        await c.query(
          `INSERT INTO hms.payment_allocations (tenant_id, payment_id, invoice_id, amount) VALUES ($1,$2,$3,$4)`,
          [u.tenantId, pmtRes.rows[0].id, invoiceId, amt],
        );
      }

      return { id: invoiceId, invoiceNo };
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    console.error('[Billing] POST /invoices error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to save invoice' });
  }
});

router.post('/invoices/:id/payments', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const invoiceId = String(req.params.id);
    if (!UUID_RE.test(invoiceId)) return res.json({ ok: true });
    const b = req.body ?? {};
    const amount = Number(b.amount ?? 0);
    if (amount <= 0) return res.status(400).json({ error: 'Payment amount must be positive' });

    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const invRes = await c.query<{ branch_id: string; patient_id: string; admission_id: string | null }>(
        `SELECT branch_id, patient_id, admission_id FROM hms.invoices WHERE tenant_id = $1 AND id = $2::uuid LIMIT 1`,
        [u.tenantId, invoiceId],
      );
      if (!invRes.rows[0]) throw new Error('Invoice not found');
      const inv = invRes.rows[0];
      const rawMode = String(b.mode || 'cash').toLowerCase();
      const mode = ['cash', 'upi', 'card', 'bank', 'tpa'].includes(rawMode) ? rawMode : 'cash';
      const pmtRes = await c.query<{ id: string }>(
        `INSERT INTO hms.payments (tenant_id, branch_id, patient_id, admission_id, kind, amount, mode, reference, receipt_no, idempotency_key, collected_by, acted_as_role)
         VALUES ($1,$2,$3,$4,'receipt',$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [
          u.tenantId, inv.branch_id, inv.patient_id, inv.admission_id, amount, mode, b.reference || null,
          `RCP-${Date.now().toString().slice(-6)}`, `invpay_${invoiceId}_${Date.now()}`, u.membershipId, u.actedAsRole || 'billing',
        ],
      );
      await c.query(
        `INSERT INTO hms.payment_allocations (tenant_id, payment_id, invoice_id, amount) VALUES ($1,$2,$3,$4)`,
        [u.tenantId, pmtRes.rows[0].id, invoiceId, amount],
      );
    });
    return res.status(201).json({ ok: true });
  } catch (err: any) {
    console.error('[Billing] POST /invoices/:id/payments error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to record payment' });
  }
});

router.post('/tpa-claims', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const pRes = await c.query(`SELECT id FROM hms.patients WHERE tenant_id = $1 AND uid = $2 AND deleted_at IS NULL LIMIT 1`, [u.tenantId, String(b.patientUid || '')]);
      if (!pRes.rows[0]) throw new Error('Patient not found');
      const invId = UUID_RE.test(String(b.invoiceId || '')) ? String(b.invoiceId) : null;
      const admId = UUID_RE.test(String(b.admissionId || '')) ? String(b.admissionId) : null;
      if (!invId && !admId) return { id: null };

      const status = ['preauth-requested', 'query-raised', 'approved', 'partially-approved', 'settled', 'rejected'].includes(String(b.status))
        ? String(b.status)
        : 'preauth-requested';
      const ins = await c.query<{ id: string }>(
        `INSERT INTO hms.tpa_claims (tenant_id, invoice_id, admission_id, patient_id, tpa_name, insurer_name, policy_number, preauth_no, claimed_amount, approved_amount, settled_amount, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [
          u.tenantId, invId, admId, pRes.rows[0].id, String(b.tpaName || 'TPA'),
          String(b.insurerName || 'Insurer'), String(b.policyNumber || 'POL'), b.claimNumber || null,
          Number(b.claimedAmount ?? 0), b.approvedAmount !== undefined ? Number(b.approvedAmount) : null,
          b.settledAmount !== undefined ? Number(b.settledAmount) : null, status,
        ],
      );
      return { id: ins.rows[0].id };
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to save TPA claim' });
  }
});

export default router;
