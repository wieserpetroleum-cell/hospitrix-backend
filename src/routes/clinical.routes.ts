import { Router, Response } from 'express';
import { AuthRequest, authenticate } from '../middleware/auth';
import { withTenantTx } from '../config/database';

const router = Router();
router.use(authenticate);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveDefaultBranchId(client: { query: Function }, tenantId: string): Promise<string> {
  const br = await client.query(
    `SELECT id FROM hms.branches WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at ASC LIMIT 1`,
    [tenantId],
  );
  const id = br.rows[0]?.id;
  if (!id) throw new Error('Default branch not found');
  return id;
}

async function resolvePatientId(client: { query: Function }, tenantId: string, idOrUid: string): Promise<string | null> {
  if (UUID_RE.test(idOrUid)) {
    const r = await client.query(`SELECT id FROM hms.patients WHERE tenant_id = $1 AND id = $2::uuid AND deleted_at IS NULL`, [tenantId, idOrUid]);
    if (r.rows[0]) return r.rows[0].id;
  }
  const r = await client.query(`SELECT id FROM hms.patients WHERE tenant_id = $1 AND uid = $2 AND deleted_at IS NULL LIMIT 1`, [tenantId, idOrUid]);
  return r.rows[0]?.id ?? null;
}

async function resolveDoctorId(client: { query: Function }, tenantId: string, doctorNameOrId?: string): Promise<string | null> {
  if (doctorNameOrId && UUID_RE.test(doctorNameOrId)) {
    const r = await client.query(`SELECT id FROM hms.doctor_profiles WHERE tenant_id = $1 AND id = $2::uuid AND deleted_at IS NULL`, [tenantId, doctorNameOrId]);
    if (r.rows[0]) return r.rows[0].id;
  }
  if (doctorNameOrId) {
    const clean = doctorNameOrId.replace(/^Dr\.?\s+/i, '').trim().toLowerCase();
    const r = await client.query(
      `SELECT id FROM hms.doctor_profiles
       WHERE tenant_id = $1 AND deleted_at IS NULL
         AND lower(trim(first_name || ' ' || last_name)) = $2
       LIMIT 1`,
      [tenantId, clean],
    );
    if (r.rows[0]) return r.rows[0].id;
  }
  const fallback = await client.query(
    `SELECT id FROM hms.doctor_profiles WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`,
    [tenantId],
  );
  return fallback.rows[0]?.id ?? null;
}

// ─── APPOINTMENTS ───────────────────────────────────────
router.get('/appointments/workspace', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const rows = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const r = await c.query(
        `SELECT a.id, a.patient_id AS "patientId", p.uid AS "patientUid", p.full_name AS "patientName",
                COALESCE('Dr. ' || dp.first_name || ' ' || dp.last_name, 'Doctor') AS doctor,
                COALESCE(d.name, 'General Medicine') AS department,
                COALESCE(a.room, 'OPD-1') AS room,
                to_char(a.appt_start AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date,
                to_char(a.appt_start AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS time,
                a.status, a.visit_type AS type, a.complaint, a.is_emergency AS emergency,
                a.cancel_reason AS "cancelReason", a.checked_in_at AS "checkedInAt",
                a.ready_at AS "readyAt", a.started_at AS "startedAt", a.completed_at AS "completedAt"
         FROM hms.appointments a
         JOIN hms.patients p ON p.tenant_id = a.tenant_id AND p.id = a.patient_id
         LEFT JOIN hms.doctor_profiles dp ON dp.tenant_id = a.tenant_id AND dp.id = a.doctor_id
         LEFT JOIN hms.departments d ON d.tenant_id = a.tenant_id AND d.id = a.department_id
         WHERE a.tenant_id = $1 AND a.deleted_at IS NULL
         ORDER BY a.appt_start DESC`,
        [u.tenantId],
      );
      return r.rows;
    });
    return res.json({ appointments: rows });
  } catch (err) {
    console.error('[Clinical] GET /appointments/workspace error:', err);
    return res.status(500).json({ error: 'Failed to load appointments' });
  }
});

router.post('/appointments', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const branchId = await resolveDefaultBranchId(c, u.tenantId);
      const patientId = await resolvePatientId(c, u.tenantId, String(b.patientUid || b.patientId || ''));
      if (!patientId) throw new Error('Patient not found');
      const doctorId = await resolveDoctorId(c, u.tenantId, b.doctorId || b.doctor);
      if (!doctorId) throw new Error('No active doctor profile found in database');

      let deptId: string | null = null;
      if (b.department) {
        const dRes = await c.query(
          `SELECT id FROM hms.departments WHERE tenant_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL LIMIT 1`,
          [u.tenantId, String(b.department)],
        );
        deptId = dRes.rows[0]?.id ?? null;
      }

      const dateStr = String(b.date || new Date().toISOString().slice(0, 10));
      const timeStr = String(b.time || '09:00');
      const apptStart = `${dateStr}T${timeStr}:00+05:30`;
      const visitType = ['OPD', 'Follow-up', 'Walk-in', 'Emergency'].includes(String(b.type)) ? String(b.type) : 'OPD';
      const status = ['scheduled', 'checked-in', 'ready-for-doctor', 'in-consultation', 'awaiting-payment', 'completed', 'cancelled', 'no-show'].includes(String(b.status))
        ? String(b.status)
        : 'scheduled';

      const ins = await c.query(
        `INSERT INTO hms.appointments
         (tenant_id, branch_id, patient_id, doctor_id, department_id, room, appt_start, status, visit_type, complaint, is_emergency, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9,$10,$11,$12)
         RETURNING id`,
        [u.tenantId, branchId, patientId, doctorId, deptId, b.room || 'OPD-1', apptStart, status, visitType, b.complaint || null, Boolean(b.emergency), u.membershipId],
      );
      return ins.rows[0];
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    console.error('[Clinical] POST /appointments error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to book appointment' });
  }
});

router.patch('/appointments/:id', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) return res.json({ ok: true });
    const b = req.body ?? {};
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      let doctorId: string | null = null;
      if (b.doctor) doctorId = await resolveDoctorId(c, u.tenantId, String(b.doctor));
      await c.query(
        `UPDATE hms.appointments
         SET status = COALESCE($2, status),
             doctor_id = COALESCE($3, doctor_id),
             cancel_reason = COALESCE($4, cancel_reason),
             checked_in_at = CASE WHEN $5 THEN COALESCE(checked_in_at, now()) ELSE checked_in_at END,
             ready_at = CASE WHEN $6 THEN COALESCE(ready_at, now()) ELSE ready_at END,
             started_at = CASE WHEN $7 THEN COALESCE(started_at, now()) ELSE started_at END,
             completed_at = CASE WHEN $8 THEN COALESCE(completed_at, now()) ELSE completed_at END,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $9::uuid`,
        [
          u.tenantId,
          b.status ?? null,
          doctorId,
          b.cancelReason ?? null,
          b.status === 'checked-in',
          b.status === 'ready-for-doctor',
          b.status === 'in-consultation',
          b.status === 'completed',
          id,
        ],
      );
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[Clinical] PATCH /appointments/:id error:', err);
    return res.status(500).json({ error: 'Failed to update appointment' });
  }
});

// ─── CONSULTATIONS ──────────────────────────────────────
router.get('/consultations/workspace', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const rows = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const r = await c.query(
        `SELECT co.id, co.appointment_id, p.uid AS patient_uid, p.full_name AS patient_name,
                COALESCE('Dr. ' || dp.first_name || ' ' || dp.last_name, 'Doctor') AS doctor,
                co.chief_complaints, co.hpi, co.exam, co.advice, co.follow_up_days,
                co.lab_instructions, co.status, co.signed_at, co.created_at
         FROM hms.consultations co
         JOIN hms.patients p ON p.tenant_id = co.tenant_id AND p.id = co.patient_id
         LEFT JOIN hms.doctor_profiles dp ON dp.tenant_id = co.tenant_id AND dp.id = co.doctor_id
         WHERE co.tenant_id = $1
         ORDER BY co.created_at DESC`,
        [u.tenantId],
      );
      return r.rows.map((co) => {
        const ex = co.exam && typeof co.exam === 'object' ? co.exam : {};
        return {
          id: co.id,
          appointmentId: co.appointment_id,
          patientUid: co.patient_uid,
          patientName: co.patient_name,
          doctor: co.doctor,
          date: co.created_at,
          vitals: ex.vitals && typeof ex.vitals === 'object' ? ex.vitals : {},
          chiefComplaints: Array.isArray(co.chief_complaints) ? co.chief_complaints : [],
          hpi: co.hpi || undefined,
          exam: typeof ex.notes === 'string' ? ex.notes : typeof co.exam === 'string' ? co.exam : undefined,
          diagnoses: Array.isArray(ex.diagnoses) ? ex.diagnoses : [],
          rx: Array.isArray(ex.rx) ? ex.rx : [],
          advice: co.advice || undefined,
          followUpDays: co.follow_up_days ?? undefined,
          labOrders: co.lab_instructions || undefined,
          addendumNotes: Array.isArray(ex.addendumNotes) ? ex.addendumNotes : undefined,
          status: co.status === 'signed' ? 'completed' : 'draft',
          signedAt: co.signed_at || undefined,
        };
      });
    });
    return res.json({ consultations: rows });
  } catch (err) {
    console.error('[Clinical] GET /consultations/workspace error:', err);
    return res.status(500).json({ error: 'Failed to load consultations' });
  }
});

router.post('/consultations', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const b = req.body ?? {};
    const apptId = String(b.appointmentId || '');
    if (!UUID_RE.test(apptId)) return res.json({ id: null });

    const saved = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const patientId = await resolvePatientId(c, u.tenantId, String(b.patientUid || ''));
      if (!patientId) throw new Error('Patient not found');
      const doctorId = await resolveDoctorId(c, u.tenantId, b.doctor);
      if (!doctorId) throw new Error('Doctor not found');

      const isSigned = b.status === 'signed' || b.status === 'completed' || Boolean(b.signedAt);
      const examJson = JSON.stringify({
        notes: typeof b.exam === 'string' ? b.exam : '',
        vitals: b.vitals && typeof b.vitals === 'object' ? b.vitals : {},
        diagnoses: Array.isArray(b.diagnoses) ? b.diagnoses : [],
        rx: Array.isArray(b.rx) ? b.rx : [],
        addendumNotes: Array.isArray(b.addendumNotes) ? b.addendumNotes : [],
      });
      const ex = await c.query(`SELECT id FROM hms.consultations WHERE tenant_id = $1 AND appointment_id = $2::uuid LIMIT 1`, [u.tenantId, apptId]);
      let consultId: string;
      if (ex.rows[0]) {
        consultId = ex.rows[0].id;
        await c.query(
          `UPDATE hms.consultations
           SET chief_complaints = $2, hpi = $3, exam = $4::jsonb, advice = $5, follow_up_days = $6,
               lab_instructions = $7, status = $8,
               signed_by = CASE WHEN $9 THEN $10 ELSE signed_by END,
               signed_at = CASE WHEN $9 THEN COALESCE(signed_at, now()) ELSE signed_at END,
               updated_at = now()
           WHERE id = $1`,
          [
            consultId,
            Array.isArray(b.chiefComplaints) ? b.chiefComplaints : [],
            b.hpi || null,
            examJson,
            b.advice || null,
            b.followUpDays !== undefined ? Number(b.followUpDays) : null,
            b.labOrders || null,
            isSigned ? 'signed' : 'draft',
            isSigned,
            u.membershipId,
          ],
        );
      } else {
        const ins = await c.query(
          `INSERT INTO hms.consultations
           (tenant_id, appointment_id, patient_id, doctor_id, chief_complaints, hpi, exam, advice, follow_up_days, lab_instructions, status, signed_by, signed_at)
           VALUES ($1,$2::uuid,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13)
           RETURNING id`,
          [
            u.tenantId, apptId, patientId, doctorId,
            Array.isArray(b.chiefComplaints) ? b.chiefComplaints : [],
            b.hpi || null, examJson, b.advice || null,
            b.followUpDays !== undefined ? Number(b.followUpDays) : null,
            b.labOrders || null,
            isSigned ? 'signed' : 'draft',
            isSigned ? u.membershipId : null,
            isSigned ? new Date().toISOString() : null,
          ],
        );
        consultId = ins.rows[0].id;
      }
      return { id: consultId };
    });
    return res.status(201).json(saved);
  } catch (err: any) {
    console.error('[Clinical] POST /consultations error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to save consultation' });
  }
});

// ─── IPD CHARTING (VITALS, NOTES, ROUNDS, I/O, DISCHARGE) ───
router.get('/ipd/workspace', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const data = await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const [vitals, notes, rounds, io] = await Promise.all([
        c.query(
          `SELECT v.id, v.admission_id, v.recorded_at, v.bp_systolic, v.bp_diastolic, v.pulse, v.temp_c, v.spo2, v.rr, v.pain_score
           FROM hms.vital_signs v
           WHERE v.tenant_id = $1 AND v.admission_id IS NOT NULL
           ORDER BY v.recorded_at DESC`,
          [u.tenantId],
        ),
        c.query(
          `SELECT n.id, n.admission_id, n.shift, n.note, n.noted_at
           FROM hms.ipd_nursing_notes n WHERE n.tenant_id = $1 ORDER BY n.noted_at DESC`,
          [u.tenantId],
        ),
        c.query(
          `SELECT r.id, r.admission_id, r.subjective, r.objective, r.assessment, r.plan, r.noted_at
           FROM hms.ipd_round_notes r WHERE r.tenant_id = $1 ORDER BY r.noted_at DESC`,
          [u.tenantId],
        ),
        c.query(
          `SELECT io.id, io.admission_id, io.io_type, io.source, io.volume_ml, io.recorded_at
           FROM hms.ipd_io_entries io WHERE io.tenant_id = $1 ORDER BY io.recorded_at DESC`,
          [u.tenantId],
        ),
      ]);
      return {
        vitals: vitals.rows.map((v) => ({
          id: v.id,
          admissionId: v.admission_id,
          recordedAt: v.recorded_at,
          recordedBy: 'Nurse',
          bp: v.bp_systolic && v.bp_diastolic ? `${v.bp_systolic}/${v.bp_diastolic}` : undefined,
          pulse: v.pulse !== null ? Number(v.pulse) : undefined,
          temp: v.temp_c !== null ? Number(v.temp_c) : undefined,
          spo2: v.spo2 !== null ? Number(v.spo2) : undefined,
          respRate: v.rr !== null ? Number(v.rr) : undefined,
          painScore: v.pain_score !== null ? Number(v.pain_score) : undefined,
        })),
        notes: notes.rows.map((n) => {
          const m = /^\[(observation|medication|procedure|handover)\]\s*(.*)$/s.exec(String(n.note || ''));
          return {
            id: n.id,
            admissionId: n.admission_id,
            at: n.noted_at,
            by: 'Nurse',
            category: m ? m[1] : 'observation',
            text: m ? m[2] : n.note,
          };
        }),
        rounds: rounds.rows.map((r) => ({
          id: r.id,
          admissionId: r.admission_id,
          at: r.noted_at,
          doctor: 'Doctor',
          subjective: r.subjective || '',
          objective: r.objective || '',
          assessment: r.assessment || '',
          plan: r.plan || '',
        })),
        io: io.rows.map((row) => ({
          id: row.id,
          admissionId: row.admission_id,
          at: row.recorded_at,
          type: row.io_type === 'output' ? 'output' : 'intake',
          source: row.source || 'Oral',
          volumeMl: Number(row.volume_ml),
          by: 'Nurse',
        })),
      };
    });
    return res.json(data);
  } catch (err) {
    console.error('[Clinical] GET /ipd/workspace error:', err);
    return res.status(500).json({ error: 'Failed to load IPD workspace' });
  }
});

router.post('/ipd/:admissionId/vitals', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const admId = String(req.params.admissionId);
    if (!UUID_RE.test(admId)) return res.json({ ok: true });
    const b = req.body ?? {};
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const adm = await c.query(`SELECT patient_id FROM hms.admissions WHERE tenant_id = $1 AND id = $2::uuid`, [u.tenantId, admId]);
      if (!adm.rows[0]) throw new Error('Admission not found');
      const bpParts = typeof b.bp === 'string' ? b.bp.split('/').map((x: string) => Number(x.trim())) : [];
      const bpSys = b.bpSys ? Number(b.bpSys) : bpParts[0] || null;
      const bpDia = b.bpDia ? Number(b.bpDia) : bpParts[1] || null;
      await c.query(
        `INSERT INTO hms.vital_signs (tenant_id, patient_id, admission_id, recorded_by, bp_systolic, bp_diastolic, pulse, temp_c, spo2, rr, pain_score)
         VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          u.tenantId, adm.rows[0].patient_id, admId, u.membershipId,
          bpSys, bpDia,
          b.pulse ? Number(b.pulse) : null, b.temp ? Number(b.temp) : null,
          b.spo2 ? Number(b.spo2) : null, (b.respRate ?? b.rr) ? Number(b.respRate ?? b.rr) : null,
          (b.painScore ?? b.pain) !== undefined ? Number(b.painScore ?? b.pain) : null,
        ],
      );
    });
    return res.status(201).json({ ok: true });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to save vitals' });
  }
});

router.post('/ipd/:admissionId/notes', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const admId = String(req.params.admissionId);
    if (!UUID_RE.test(admId)) return res.json({ ok: true });
    const b = req.body ?? {};
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      const hour = new Date().getHours();
      const shift = ['morning', 'evening', 'night'].includes(String(b.shift))
        ? String(b.shift)
        : hour < 14
          ? 'morning'
          : hour < 21
            ? 'evening'
            : 'night';
      const cat = ['observation', 'medication', 'procedure', 'handover'].includes(String(b.category))
        ? String(b.category)
        : 'observation';
      const rawText = String(b.text || b.note || '');
      const noteText = `[${cat}] ${rawText}`;
      await c.query(
        `INSERT INTO hms.ipd_nursing_notes (tenant_id, admission_id, shift, note, author_membership_id)
         VALUES ($1,$2::uuid,$3,$4,$5)`,
        [u.tenantId, admId, shift, noteText, u.membershipId],
      );
    });
    return res.status(201).json({ ok: true });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to save nursing note' });
  }
});

router.post('/ipd/:admissionId/rounds', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const admId = String(req.params.admissionId);
    if (!UUID_RE.test(admId)) return res.json({ ok: true });
    const b = req.body ?? {};
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(
        `INSERT INTO hms.ipd_round_notes (tenant_id, admission_id, subjective, objective, assessment, plan, author_membership_id)
         VALUES ($1,$2::uuid,$3,$4,$5,$6,$7)`,
        [u.tenantId, admId, b.subjective || null, b.objective || null, b.assessment || null, b.plan || null, u.membershipId],
      );
    });
    return res.status(201).json({ ok: true });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to save round note' });
  }
});

router.post('/ipd/:admissionId/io', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const admId = String(req.params.admissionId);
    if (!UUID_RE.test(admId)) return res.json({ ok: true });
    const b = req.body ?? {};
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(
        `INSERT INTO hms.ipd_io_entries (tenant_id, admission_id, io_type, source, volume_ml, recorded_by)
         VALUES ($1,$2::uuid,$3,$4,$5,$6)`,
        [u.tenantId, admId, b.type === 'output' ? 'output' : 'intake', String(b.source || 'Oral'), Number(b.volumeMl || 0), u.membershipId],
      );
    });
    return res.status(201).json({ ok: true });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to save I/O entry' });
  }
});

router.patch('/ipd/:admissionId/status', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const admId = String(req.params.admissionId);
    if (!UUID_RE.test(admId)) return res.json({ ok: true });
    const b = req.body ?? {};
    const status = ['active', 'clinical-discharged', 'discharged'].includes(String(b.status)) ? String(b.status) : 'active';
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(
        `UPDATE hms.admissions
         SET status = $2,
             discharged_at = CASE WHEN $2 = 'discharged' THEN COALESCE(discharged_at, now()) ELSE discharged_at END,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $3::uuid`,
        [u.tenantId, status, admId],
      );
    });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update admission status' });
  }
});

router.post('/ipd/:admissionId/transfer', async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const admId = String(req.params.admissionId);
    const bedId = String(req.body?.bedId || '');
    if (!UUID_RE.test(admId) || !UUID_RE.test(bedId)) return res.json({ ok: true });
    await withTenantTx({ tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId }, async (c) => {
      await c.query(
        `UPDATE hms.admission_bed_stays
         SET during = tstzrange(lower(during), now(), '[)')
         WHERE tenant_id = $1 AND admission_id = $2::uuid AND upper_inf(during)`,
        [u.tenantId, admId],
      );
      await c.query(
        `INSERT INTO hms.admission_bed_stays (tenant_id, admission_id, bed_id, during, transfer_reason, transferred_by)
         VALUES ($1, $2::uuid, $3::uuid, tstzrange(now(), 'infinity', '[)'), $4, $5)`,
        [u.tenantId, admId, bedId, String(req.body?.reason || 'Bed transfer'), u.membershipId],
      );
    });
    return res.json({ ok: true });
  } catch (err: any) {
    console.error('[Clinical] POST /ipd/:admissionId/transfer error:', err);
    return res.status(400).json({ error: err?.message || 'Failed to transfer bed' });
  }
});

export default router;
