import { Response } from 'express';
import crypto from 'crypto';
import { AuthRequest } from '../middleware/auth';
import { withTenantTx } from '../config/database';

const ALLOWED_PAGE_SIZES = new Set([25, 50, 100, 150]);

function parsePagination(query: Record<string, unknown>) {
  const page = Math.max(1, Number(query.page) || 1);
  const rawSize = Number(query.pageSize || query.limit) || 25;
  const pageSize = ALLOWED_PAGE_SIZES.has(rawSize) ? rawSize : Math.min(150, Math.max(1, rawSize));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export const getPatients = async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const { page, pageSize, offset } = parsePagination(req.query as Record<string, unknown>);
    const search = String(req.query.search || '').trim();
    const sex = String(req.query.sex || '').trim();
    const regType = String(req.query.type || '').trim();

    const data = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const where: string[] = ['p.tenant_id = $1', 'p.deleted_at IS NULL'];
        const params: unknown[] = [u.tenantId];

        if (search) {
          params.push(`%${search}%`);
          const idx = params.length;
          where.push(`(p.full_name ILIKE $${idx} OR p.uid ILIKE $${idx} OR p.mobile ILIKE $${idx})`);
        }
        if (sex && sex !== 'all') {
          params.push(sex);
          where.push(`p.sex = $${params.length}`);
        }
        if (regType && regType !== 'all') {
          params.push(regType);
          where.push(`p.registration_type = $${params.length}`);
        }

        const whereSql = where.join(' AND ');
        const countRes = await client.query<{ total: string }>(
          `SELECT count(*) AS total FROM hms.patients p WHERE ${whereSql}`,
          params,
        );

        params.push(pageSize, offset);
        const listRes = await client.query(
          `SELECT p.id, p.uid, p.title, p.first_name, p.last_name, p.full_name, p.sex, p.dob,
                  p.blood_group, p.marital_status, p.mobile, p.email,
                  p.address1, p.address2, p.city, p.state, p.pincode,
                  p.registration_type, p.is_emergency,
                  p.regularization_pending, p.registered_at,
                  pi.id_type, pi.last4 AS id_last4,
                  pc.contact_name AS emergency_name, pc.relation AS emergency_relation, pc.phone AS emergency_phone
           FROM hms.patients p
           LEFT JOIN LATERAL (
             SELECT id_type, last4 FROM hms.patient_identifiers
             WHERE tenant_id = p.tenant_id AND patient_id = p.id
             ORDER BY created_at DESC LIMIT 1
           ) pi ON true
           LEFT JOIN LATERAL (
             SELECT contact_name, relation, phone FROM hms.patient_contacts
             WHERE tenant_id = p.tenant_id AND patient_id = p.id
             ORDER BY is_primary DESC LIMIT 1
           ) pc ON true
           WHERE ${whereSql}
           ORDER BY p.registered_at DESC, p.id DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params,
        );

        return {
          patients: listRes.rows,
          total: Number(countRes.rows[0]?.total || 0),
          page,
          pageSize,
        };
      },
    );

    return res.json(data);
  } catch (error) {
    console.error('getPatients error:', error);
    return res.status(500).json({ error: 'Failed to load patients' });
  }
};

export const getPatient = async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const uid = req.params.uid;
    const isClinical = u.roles.some((r) => ['doctor', 'nurse', 'radiologist', 'admin'].includes(r));

    const patient = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const pRes = await client.query(
          `SELECT id, uid, title, first_name, middle_name, last_name, full_name, sex, dob,
                  blood_group, marital_status, mobile, alt_mobile, email, address1, address2,
                  city, state, pincode, clinical_notes, registration_type, is_emergency,
                  regularization_pending, regularized_at, registered_at
           FROM hms.patients
           WHERE tenant_id = $1 AND uid = $2 AND deleted_at IS NULL`,
          [u.tenantId, uid],
        );
        const p = pRes.rows[0];
        if (!p) return null;

        const [allergies, conditions, contacts, insurance] = await Promise.all([
          client.query('SELECT id, substance, severity, reaction FROM hms.patient_allergies WHERE patient_id = $1', [p.id]),
          client.query('SELECT id, condition_name, icd_code, active FROM hms.patient_conditions WHERE patient_id = $1', [p.id]),
          client.query('SELECT id, contact_name, relation, phone, is_primary FROM hms.patient_contacts WHERE patient_id = $1', [p.id]),
          client.query('SELECT id, provider_name, tpa_name, policy_number, valid_until FROM hms.patient_insurance_policies WHERE patient_id = $1 AND active', [p.id]),
        ]);

        // Log DPDP patient record access
        await client.query(
          `INSERT INTO hms.patient_access_logs (tenant_id, patient_id, membership_id, acted_as_role, screen, ip)
           VALUES ($1, $2, $3, $4, 'patient_profile', $5)`,
          [u.tenantId, p.id, u.membershipId, u.actedAsRole, req.ip || ''],
        );

        return {
          ...p,
          clinical_notes: isClinical ? p.clinical_notes : null,
          allergies: isClinical ? allergies.rows : [],
          conditions: isClinical ? conditions.rows : [],
          contacts: contacts.rows,
          insurance: insurance.rows,
        };
      },
    );

    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    return res.json(patient);
  } catch (error) {
    console.error('getPatient error:', error);
    return res.status(500).json({ error: 'Failed to load patient' });
  }
};

export const createPatient = async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const rawName = String(req.body?.name || '').trim();
    const firstName = String(req.body?.firstName || rawName.split(/\s+/)[0] || '').trim();
    const middleName = req.body?.middleName;
    const lastName =
      req.body?.lastName !== undefined
        ? req.body.lastName
        : rawName
          ? rawName.split(/\s+/).slice(1).join(' ')
          : '';
    const {
      title,
      sex,
      dob,
      bloodGroup,
      maritalStatus,
      mobile,
      altMobile,
      email,
      address1,
      address2,
      city,
      state,
      pincode,
      idType,
      idNumber,
      emergencyName,
      emergencyRelation,
      emergencyPhone,
      registrationType = 'OPD',
      isEmergency = Boolean(req.body?.emergency),
    } = req.body;

    if (!firstName || !sex) {
      return res.status(400).json({ error: 'firstName and sex (M|F|O) are required' });
    }

    const created = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const branchRes = await client.query<{ id: string }>(
          'SELECT id FROM hms.branches WHERE tenant_id = $1 AND is_default = true AND deleted_at IS NULL LIMIT 1',
          [u.tenantId],
        );
        const branchId = branchRes.rows[0]?.id;
        if (!branchId) throw new Error('Default branch not found');

        const prefixRes = await client.query<{ uid_prefix: string }>(
          'SELECT uid_prefix FROM hms.hospital_profiles WHERE tenant_id = $1 LIMIT 1',
          [u.tenantId],
        );
        const prefix = prefixRes.rows[0]?.uid_prefix || 'MED';

        const seqKey = isEmergency ? 'temp_emg_uid' : 'patient_uid';
        const seqRes = await client.query<{ next_val: string }>(
          `SELECT app.next_seq($1, '', $2) AS next_val`,
          [seqKey, branchId],
        );
        const seqNum = Number(seqRes.rows[0].next_val);
        const year = new Date().getFullYear();
        const uid = isEmergency
          ? `TEMP-EMG-${String(seqNum).padStart(4, '0')}`
          : `${prefix}-${year}-${String(seqNum).padStart(5, '0')}`;

        const fullName = [firstName, middleName, lastName].filter(Boolean).join(' ').trim();
        const VALID_BLOOD_GROUPS = new Set(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']);
        const normalizedBloodGroup = VALID_BLOOD_GROUPS.has(String(bloodGroup || '').trim())
          ? String(bloodGroup).trim()
          : null;
        const normalizedRegType = ['OPD', 'IPD', 'Emergency'].includes(String(registrationType))
          ? String(registrationType)
          : 'OPD';

        const insertRes = await client.query(
          `INSERT INTO hms.patients (
            tenant_id, branch_id, uid, title, first_name, middle_name, last_name, full_name,
            sex, dob, blood_group, marital_status, mobile, alt_mobile, email, address1, address2, city, state, pincode,
            registration_type, is_emergency, regularization_pending, created_by
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$22,$23)
          RETURNING *`,
          [
            u.tenantId, branchId, uid, title || null, firstName, middleName || null, lastName || null, fullName,
            sex, dob || null, normalizedBloodGroup, maritalStatus || null, mobile || null, altMobile || null, email || null,
            address1 || null, address2 || null, city || null, state || null, pincode || null,
            isEmergency ? 'Emergency' : normalizedRegType, Boolean(isEmergency), u.membershipId,
          ],
        );

        const patient = insertRes.rows[0];
        if (idNumber && String(idNumber).trim()) {
          const cleanId = String(idNumber).trim();
          const last4 = cleanId.slice(-4);
          const idHash = crypto.createHash('sha256').update(cleanId).digest('hex');
          const VALID_ID_TYPES = new Set(['aadhaar', 'pan', 'passport', 'driving_license', 'voter_id', 'abha', 'other']);
          const normalizedIdType = VALID_ID_TYPES.has(String(idType || 'aadhaar').trim().toLowerCase())
            ? String(idType || 'aadhaar').trim().toLowerCase()
            : 'other';
          await client.query(
            `INSERT INTO hms.patient_identifiers (tenant_id, patient_id, id_type, last4, id_hash)
             VALUES ($1, $2, $3, $4, $5)`,
            [u.tenantId, patient.id, normalizedIdType, last4, idHash],
          );
        }
        if (emergencyName && String(emergencyName).trim()) {
          await client.query(
            `INSERT INTO hms.patient_contacts (tenant_id, patient_id, contact_name, relation, phone, is_primary)
             VALUES ($1, $2, $3, $4, $5, true)`,
            [u.tenantId, patient.id, String(emergencyName).trim(), emergencyRelation || 'Family', emergencyPhone || ''],
          );
        }
        await client.query(
          `INSERT INTO hms.audit_records (
            tenant_id, membership_id, user_name_snapshot, acted_as_role,
            action, module, record_type, record_id, patient_name_snapshot, ip
          ) VALUES ($1,$2,$3,$4,'created','patient','Patient',$5,$6,$7)`,
          [u.tenantId, u.membershipId, u.name, u.actedAsRole, patient.uid, patient.full_name, req.ip || ''],
        );
        return patient;
      },
    );

    return res.status(201).json(created);
  } catch (error) {
    console.error('createPatient error:', error);
    return res.status(500).json({ error: 'Failed to register patient' });
  }
};

export const updatePatient = async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const uidOrId = req.params.uid;
    const rawName = String(req.body?.name || '').trim();
    const {
      firstName: bodyFirstName,
      middleName,
      lastName: bodyLastName,
      sex,
      dob,
      bloodGroup,
      mobile,
      email,
      address1,
      city,
      state,
      pincode,
      idType,
      idNumber,
      emergencyName,
      emergencyRelation,
      emergencyPhone,
      regularize,
      regularizationPending,
    } = req.body;
    const firstName = bodyFirstName ?? (rawName ? rawName.split(/\s+/)[0] : undefined);
    const lastName = bodyLastName ?? (rawName ? rawName.split(/\s+/).slice(1).join(' ') : undefined);
    const shouldRegularize = Boolean(regularize) || regularizationPending === false;

    const updated = await withTenantTx(
      { tenantId: u.tenantId, membershipId: u.membershipId, userId: u.userId },
      async (client) => {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uidOrId);
        const existingRes = await client.query(
          `SELECT * FROM hms.patients WHERE tenant_id = $1 AND ${isUuid ? 'id = $2::uuid' : 'uid = $2'} AND deleted_at IS NULL`,
          [u.tenantId, uidOrId],
        );
        const existing = existingRes.rows[0];
        if (!existing) return null;

        const nextFirst = firstName ?? existing.first_name;
        const nextMid = middleName ?? existing.middle_name;
        const nextLast = lastName ?? existing.last_name;
        const fullName = [nextFirst, nextMid, nextLast].filter(Boolean).join(' ').trim();
        const VALID_BLOOD_GROUPS = new Set(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']);
        const nextBlood = bloodGroup !== undefined
          ? (VALID_BLOOD_GROUPS.has(String(bloodGroup).trim()) ? String(bloodGroup).trim() : null)
          : null;

        const resUpd = await client.query(
          `UPDATE hms.patients
           SET first_name = $1,
               middle_name = $2,
               last_name = $3,
               full_name = $4,
               sex = COALESCE($5, sex),
               dob = COALESCE($6, dob),
               blood_group = COALESCE($7, blood_group),
               mobile = COALESCE($8, mobile),
               email = COALESCE($9, email),
               address1 = COALESCE($10, address1),
               city = COALESCE($11, city),
               state = COALESCE($12, state),
               pincode = COALESCE($13, pincode),
               regularization_pending = CASE WHEN $14 THEN false ELSE regularization_pending END,
               regularized_at = CASE WHEN $14 THEN now() ELSE regularized_at END,
               regularized_by = CASE WHEN $14 THEN $15 ELSE regularized_by END
           WHERE id = $16
           RETURNING *`,
          [
            nextFirst, nextMid, nextLast, fullName,
            sex ?? null, dob ?? null, nextBlood,
            mobile ?? null, email ?? null, address1 ?? null, city ?? null, state ?? null, pincode ?? null,
            shouldRegularize, u.membershipId, existing.id,
          ],
        );

        if (idNumber && String(idNumber).trim()) {
          const cleanId = String(idNumber).trim();
          const last4 = cleanId.slice(-4);
          const idHash = crypto.createHash('sha256').update(cleanId).digest('hex');
          const VALID_ID_TYPES = new Set(['aadhaar', 'pan', 'passport', 'driving_license', 'voter_id', 'abha', 'other']);
          const normalizedIdType = VALID_ID_TYPES.has(String(idType || 'aadhaar').trim().toLowerCase())
            ? String(idType || 'aadhaar').trim().toLowerCase()
            : 'other';
          const exId = await client.query(
            `SELECT id FROM hms.patient_identifiers WHERE tenant_id = $1 AND patient_id = $2 LIMIT 1`,
            [u.tenantId, existing.id],
          );
          if (exId.rows[0]) {
            await client.query(
              `UPDATE hms.patient_identifiers SET id_type = $1, last4 = $2, id_hash = $3 WHERE id = $4`,
              [normalizedIdType, last4, idHash, exId.rows[0].id],
            );
          } else {
            await client.query(
              `INSERT INTO hms.patient_identifiers (tenant_id, patient_id, id_type, last4, id_hash) VALUES ($1, $2, $3, $4, $5)`,
              [u.tenantId, existing.id, normalizedIdType, last4, idHash],
            );
          }
        }
        if (emergencyName && String(emergencyName).trim()) {
          const exContact = await client.query(
            `SELECT id FROM hms.patient_contacts WHERE tenant_id = $1 AND patient_id = $2 ORDER BY is_primary DESC LIMIT 1`,
            [u.tenantId, existing.id],
          );
          if (exContact.rows[0]) {
            await client.query(
              `UPDATE hms.patient_contacts SET contact_name = $1, relation = $2, phone = $3 WHERE id = $4`,
              [String(emergencyName).trim(), emergencyRelation || 'Family', emergencyPhone || '', exContact.rows[0].id],
            );
          } else {
            await client.query(
              `INSERT INTO hms.patient_contacts (tenant_id, patient_id, contact_name, relation, phone, is_primary) VALUES ($1, $2, $3, $4, $5, true)`,
              [u.tenantId, existing.id, String(emergencyName).trim(), emergencyRelation || 'Family', emergencyPhone || ''],
            );
          }
        }

        await client.query(
          `INSERT INTO hms.audit_records (
            tenant_id, membership_id, user_name_snapshot, acted_as_role,
            action, module, record_type, record_id, patient_name_snapshot, ip
          ) VALUES ($1,$2,$3,$4,'edited','patient','Patient',$5,$6,$7)`,
          [u.tenantId, u.membershipId, u.name, u.actedAsRole, existing.uid, fullName, req.ip || ''],
        );

        return resUpd.rows[0];
      },
    );

    if (!updated) return res.status(404).json({ error: 'Patient not found' });
    return res.json(updated);
  } catch (error) {
    console.error('updatePatient error:', error);
    return res.status(500).json({ error: 'Failed to update patient' });
  }
};
