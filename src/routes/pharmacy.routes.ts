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
      const [meds, batches, sales, saleItems, returns, returnItems] = await Promise.all([
        c.query(
          `SELECT id, name, generic_name, strength, dosage_form, manufacturer, hsn_code, category, gst_rate, min_stock_level, unit
           FROM hms.medicines WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY name`,
          [u.tenantId],
        ),
        c.query(
          `SELECT id, medicine_id, batch_number, expiry_date::text, quantity, purchase_rate, mrp, sale_price, quarantined
           FROM hms.medicine_batches WHERE tenant_id = $1 ORDER BY expiry_date ASC`,
          [u.tenantId],
        ),
        c.query(
          `SELECT id, bill_no, sale_type, patient_id, patient_name_snapshot, patient_phone, doctor_name_snapshot,
                  subtotal, discount, gst_total, grand_total, payment_mode, amount_paid, status, sold_at
           FROM hms.pharmacy_sales WHERE tenant_id = $1 ORDER BY sold_at DESC LIMIT 200`,
          [u.tenantId],
        ),
        c.query(
          `SELECT sale_id, medicine_id, batch_id, medicine_name_snapshot, batch_number_snapshot, qty, unit_price, gst_rate, line_total
           FROM hms.pharmacy_sale_items WHERE tenant_id = $1`,
          [u.tenantId],
        ),
        c.query(
          `SELECT id, return_no, sale_id, patient_name_snapshot, total_refund, returned_at
           FROM hms.pharmacy_returns WHERE tenant_id = $1 ORDER BY returned_at DESC LIMIT 200`,
          [u.tenantId],
        ),
        c.query(
          `SELECT return_id, medicine_id, batch_id, qty, unit_price, reason
           FROM hms.pharmacy_return_items WHERE tenant_id = $1`,
          [u.tenantId],
        ),
      ]);

      const batchesByMed = new Map<string, any[]>();
      for (const b of batches.rows) {
        const list = batchesByMed.get(b.medicine_id) ?? [];
        list.push({
          id: b.id,
          batchNumber: b.batch_number,
          expiryDate: String(b.expiry_date).slice(0, 10),
          quantity: Number(b.quantity),
          purchaseRate: Number(b.purchase_rate),
          mrp: Number(b.mrp),
          salePrice: Number(b.sale_price),
          quarantined: Boolean(b.quarantined),
        });
        batchesByMed.set(b.medicine_id, list);
      }

      const itemsBySale = new Map<string, any[]>();
      for (const it of saleItems.rows) {
        const list = itemsBySale.get(it.sale_id) ?? [];
        list.push({
          medicineId: it.medicine_id,
          medicineName: it.medicine_name_snapshot,
          batchId: it.batch_id,
          batchNumber: it.batch_number_snapshot,
          expiryDate: '',
          quantity: Number(it.qty),
          unitPrice: Number(it.unit_price),
          gstRate: Number(it.gst_rate),
          totalAmount: Number(it.line_total),
        });
        itemsBySale.set(it.sale_id, list);
      }

      const saleBillById = new Map(sales.rows.map((s) => [s.id, s.bill_no]));
      const itemsByReturn = new Map<string, any[]>();
      for (const it of returnItems.rows) {
        const list = itemsByReturn.get(it.return_id) ?? [];
        list.push({
          medicineId: it.medicine_id,
          medicineName: meds.rows.find((m) => m.id === it.medicine_id)?.name || 'Medicine',
          batchNumber: batches.rows.find((b) => b.id === it.batch_id)?.batch_number || '',
          quantity: Number(it.qty),
          unitPrice: Number(it.unit_price),
          refundAmount: Number(it.qty) * Number(it.unit_price),
          reason: it.reason,
        });
        itemsByReturn.set(it.return_id, list);
      }

      return {
        medicines: meds.rows.map((m) => ({
          id: m.id,
          name: m.name,
          genericName: m.generic_name,
          strength: m.strength || '',
          manufacturer: m.manufacturer || '',
          hsnCode: m.hsn_code,
          category: m.dosage_form || m.category || 'Tablet',
          gstRate: Number(m.gst_rate),
          minStockLevel: Number(m.min_stock_level),
          unit: m.unit || 'Strip',
          batches: batchesByMed.get(m.id) ?? [],
        })),
        sales: sales.rows.map((s) => ({
          id: s.id,
          invoiceNo: s.bill_no,
          patientName: s.patient_name_snapshot,
          patientPhone: s.patient_phone || '',
          patientUid: '',
          doctorName: s.doctor_name_snapshot || '',
          saleDate: s.sold_at,
          items: itemsBySale.get(s.id) ?? [],
          subtotal: Number(s.subtotal),
          taxAmount: Number(s.gst_total),
          grandTotal: Number(s.grand_total),
          paymentMode:
            s.payment_mode === 'upi' ? 'UPI' :
            s.payment_mode === 'card' ? 'Card' :
            s.payment_mode === 'credit_ipd' ? 'Credit' : 'Cash',
          status: s.status,
        })),
        returns: returns.rows.map((r) => ({
          id: r.id,
          returnNo: r.return_no,
          saleInvoiceNo: r.sale_id ? saleBillById.get(r.sale_id) || 'RETURN' : 'SUPPLIER-RETURN',
          patientName: r.patient_name_snapshot,
          returnDate: r.returned_at,
          items: itemsByReturn.get(r.id) ?? [],
          totalRefund: Number(r.total_refund),
        })),
      };
    });
    return res.json(data);
  } catch (err) {
    console.error('[Pharmacy] GET /workspace error:', err);
    return res.status(500).json({ error: 'Failed to load pharmacy workspace' });
  }
});

router.post('/medicines', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const br = await c.query(
        `SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC LIMIT 1`,
        [u.tenantId],
      );
      const branchId = br.rows[0]?.id;
      if (!branchId) throw new Error('Default branch not found');

      const dosage = ['Tablet', 'Capsule', 'Syrup', 'Injection', 'Ointment', 'Drops', 'Inhaler', 'Other'].includes(String(b.category))
        ? String(b.category)
        : 'Other';
      const gst = [0, 5, 12, 18].includes(Number(b.gstRate)) ? Number(b.gstRate) : 12;

      const medRes = await c.query<{ id: string }>(
        `INSERT INTO hms.medicines (tenant_id, name, generic_name, strength, dosage_form, manufacturer, hsn_code, category, gst_rate, min_stock_level, unit)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [
          u.tenantId,
          String(b.name || 'Medicine'),
          String(b.genericName || b.name || 'Generic'),
          b.strength || null,
          dosage,
          b.manufacturer || null,
          String(b.hsnCode || '3004'),
          String(b.category || 'Tablet'),
          gst,
          Number(b.minStockLevel ?? 10),
          String(b.unit || 'Strip'),
        ],
      );
      const medId = medRes.rows[0].id;
      let batchId: string | null = null;
      if (b.initialBatch && b.initialBatch.batchNumber) {
        const ib = b.initialBatch;
        const bRes = await c.query<{ id: string }>(
          `INSERT INTO hms.medicine_batches
           (tenant_id, branch_id, medicine_id, batch_number, expiry_date, quantity, purchase_rate, mrp, sale_price, quarantined)
           VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10) RETURNING id`,
          [
            u.tenantId, branchId, medId, String(ib.batchNumber), String(ib.expiryDate || '2027-12-31'),
            Math.max(0, Number(ib.quantity ?? 0)), Math.max(0, Number(ib.purchaseRate ?? 0)),
            Math.max(0, Number(ib.mrp ?? ib.salePrice ?? 0)), Math.max(0, Number(ib.salePrice ?? 0)),
            Boolean(ib.quarantined),
          ],
        );
        batchId = bRes.rows[0].id;
      }
      return { id: medId, batchId };
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    console.error('[Pharmacy] POST /medicines error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to save medicine' });
  }
});

router.post('/medicines/:id/batches', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const medId = String(req.params.id);
    if (!UUID_RE.test(medId)) return res.json({ id: null });
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const br = await c.query(`SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC LIMIT 1`, [u.tenantId]);
      const branchId = br.rows[0]?.id;
      if (!branchId) throw new Error('Default branch not found');
      const r = await c.query<{ id: string }>(
        `INSERT INTO hms.medicine_batches
         (tenant_id, branch_id, medicine_id, batch_number, expiry_date, quantity, purchase_rate, mrp, sale_price, quarantined)
         VALUES ($1,$2,$3::uuid,$4,$5::date,$6,$7,$8,$9,$10) RETURNING id`,
        [
          u.tenantId, branchId, medId, String(b.batchNumber), String(b.expiryDate || '2027-12-31'),
          Math.max(0, Number(b.quantity ?? 0)), Math.max(0, Number(b.purchaseRate ?? 0)),
          Math.max(0, Number(b.mrp ?? b.salePrice ?? 0)), Math.max(0, Number(b.salePrice ?? 0)),
          Boolean(b.quarantined),
        ],
      );
      return r.rows[0];
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to add batch' });
  }
});

router.patch('/batches/:id/quarantine', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    if (!UUID_RE.test(String(req.params.id))) return res.json({ ok: true });
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(`UPDATE hms.medicine_batches SET quarantined = $2, updated_at = now() WHERE tenant_id = $1 AND id = $3::uuid`, [
        u.tenantId, Boolean(req.body?.quarantined ?? true), req.params.id,
      ]);
    });
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: 'Failed to update quarantine status' });
  }
});

router.post('/sales', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const br = await c.query(`SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC LIMIT 1`, [u.tenantId]);
      const branchId = br.rows[0]?.id;
      if (!branchId) throw new Error('Default branch not found');

      let patientId: string | null = null;
      if (b.patientUid && !['WALK-IN', 'GENERAL-OTC'].includes(String(b.patientUid))) {
        const pRes = await c.query(`SELECT id FROM hms.patients WHERE tenant_id = $1 AND uid = $2 AND deleted_at IS NULL LIMIT 1`, [u.tenantId, String(b.patientUid)]);
        patientId = pRes.rows[0]?.id ?? null;
      }

      const rawMode = String(b.paymentMode || 'cash').toLowerCase();
      const paymentMode = ['cash', 'upi', 'card', 'credit_ipd'].includes(rawMode) ? rawMode : 'cash';
      const billNo = String(b.invoiceNo || `PH-${new Date().getFullYear()}-${Date.now().toString().slice(-5)}`);
      const idemKey = `phsale_${u.tenantId}_${billNo}`;

      const sRes = await c.query<{ id: string }>(
        `INSERT INTO hms.pharmacy_sales
         (tenant_id, branch_id, sale_type, bill_no, patient_id, patient_name_snapshot, patient_phone, doctor_name_snapshot,
          subtotal, discount, gst_total, grand_total, payment_mode, amount_paid, idempotency_key, status, sold_by)
         VALUES ($1,$2,'counter',$3,$4,$5,$6,$7,$8,0,$9,$10,$11,$10,$12,'completed',$13)
         RETURNING id`,
        [
          u.tenantId, branchId, billNo, patientId, String(b.patientName || 'Walk-in'),
          b.patientPhone || null, b.doctorName || null,
          Number(b.subtotal ?? 0), Number(b.taxAmount ?? 0), Number(b.grandTotal ?? 0),
          paymentMode, idemKey, u.membershipId,
        ],
      );
      const saleId = sRes.rows[0].id;

      for (const it of Array.isArray(b.items) ? b.items : []) {
        if (!UUID_RE.test(String(it.medicineId)) || !UUID_RE.test(String(it.batchId))) continue;
        await c.query(
          `INSERT INTO hms.pharmacy_sale_items
           (tenant_id, sale_id, medicine_id, batch_id, medicine_name_snapshot, batch_number_snapshot, qty, unit_price, gst_rate, line_total)
           VALUES ($1,$2,$3::uuid,$4::uuid,$5,$6,$7,$8,$9,$10)`,
          [
            u.tenantId, saleId, it.medicineId, it.batchId,
            String(it.medicineName || 'Medicine'), String(it.batchNumber || ''),
            Number(it.quantity ?? 1), Number(it.unitPrice ?? 0), Number(it.gstRate ?? 0), Number(it.totalAmount ?? 0),
          ],
        );
        await c.query(
          `UPDATE hms.medicine_batches SET quantity = GREATEST(0, quantity - $3), updated_at = now()
           WHERE tenant_id = $1 AND id = $2::uuid`,
          [u.tenantId, it.batchId, Number(it.quantity ?? 1)],
        );
      }
      return { id: saleId, invoiceNo: billNo };
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    console.error('[Pharmacy] POST /sales error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to record pharmacy sale' });
  }
});

router.post('/returns', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const br = await c.query(`SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC LIMIT 1`, [u.tenantId]);
      const branchId = br.rows[0]?.id;
      if (!branchId) throw new Error('Default branch not found');

      const isSupplier = b.saleInvoiceNo === 'SUPPLIER-RETURN';
      let saleId: string | null = null;
      if (!isSupplier && b.saleInvoiceNo) {
        const sr = await c.query(`SELECT id FROM hms.pharmacy_sales WHERE tenant_id = $1 AND bill_no = $2 LIMIT 1`, [u.tenantId, String(b.saleInvoiceNo)]);
        saleId = sr.rows[0]?.id ?? null;
      }

      const returnNo = String(b.returnNo || `RET-${Date.now().toString().slice(-5)}`);
      const rRes = await c.query<{ id: string }>(
        `INSERT INTO hms.pharmacy_returns (tenant_id, branch_id, return_no, sale_id, patient_name_snapshot, total_refund, returned_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [u.tenantId, branchId, returnNo, saleId, String(b.patientName || 'Customer'), Number(b.totalRefund ?? 0), u.membershipId],
      );
      const returnId = rRes.rows[0].id;

      for (const it of Array.isArray(b.items) ? b.items : []) {
        if (!UUID_RE.test(String(it.medicineId))) continue;
        const bRes = await c.query<{ id: string }>(
          `SELECT id FROM hms.medicine_batches WHERE tenant_id = $1 AND medicine_id = $2::uuid AND batch_number = $3 LIMIT 1`,
          [u.tenantId, it.medicineId, String(it.batchNumber || '')],
        );
        const batchId = bRes.rows[0]?.id;
        if (!batchId) continue;
        await c.query(
          `INSERT INTO hms.pharmacy_return_items (tenant_id, return_id, medicine_id, batch_id, qty, unit_price, reason)
           VALUES ($1,$2,$3::uuid,$4::uuid,$5,$6,$7)`,
          [u.tenantId, returnId, it.medicineId, batchId, Number(it.quantity ?? 1), Number(it.unitPrice ?? 0), String(it.reason || 'Return')],
        );
        await c.query(
          `UPDATE hms.medicine_batches
           SET quantity = GREATEST(0, quantity ${isSupplier ? '-' : '+'} $3), updated_at = now()
           WHERE tenant_id = $1 AND id = $2::uuid`,
          [u.tenantId, batchId, Number(it.quantity ?? 1)],
        );
      }
      return { id: returnId, returnNo };
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    console.error('[Pharmacy] POST /returns error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to record return' });
  }
});

export default router;
