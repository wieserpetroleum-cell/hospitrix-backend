import { Router } from 'express';
import { authenticate, requirePermission } from '../middleware/auth';
import { getPatients, getPatient, createPatient, updatePatient } from '../controllers/patients.controller';

const router = Router();
router.use(authenticate);

router.get('/', requirePermission('patient', 'view'), getPatients);
router.get('/:uid', requirePermission('patient', 'view'), getPatient);
router.post('/', requirePermission('patient', 'create'), createPatient);
router.put('/:uid', requirePermission('patient', 'edit'), updatePatient);
router.patch('/:uid', requirePermission('patient', 'edit'), updatePatient);

export default router;
