import express from 'express';
import { authenticateUser, requireAuthenticatedUser, authorizeCounselingVisits, authorizeBillingLedger } from '../middleware/authMiddleware.js';
import { 
  getFourBillsByCase, getBillById, createBill, addServiceLine, 
  postPayment, postAdjustment, finaliseBill, getAgingSummary,
  getOverviewStats, getPaymentsList, getPracticeReports, updateBill, deleteBill,
  getAllCmsClaims,
  getCounselingVisitsForPatient, recordCounselingVisit, syncCounselingBill, removeCounselingVisitFromBill,
  deleteServiceLine,
  getPerformedServices, recordPerformedService, updatePerformedService, deletePerformedService,
  getCaseAppointmentsForBilling, importAppointmentToBill, updateServiceLine
} from '../controllers/billingController.js';

const router = express.Router();

// Performed Patient Services Endpoints (Services Page & Clinical Recording)
router.get('/performed-services', getPerformedServices);
router.post('/performed-services', recordPerformedService);
router.put('/performed-services/:id', updatePerformedService);
router.delete('/performed-services/:id', deletePerformedService);

// Counseling Visit Billing Endpoints (Manual visit tracking & billing)
router.get('/counseling-visits/:patientId', authenticateUser, requireAuthenticatedUser, authorizeCounselingVisits, getCounselingVisitsForPatient);
router.post('/counseling-visits', authenticateUser, requireAuthenticatedUser, authorizeCounselingVisits, recordCounselingVisit);
router.post('/counseling-visits/sync-bill', authenticateUser, requireAuthenticatedUser, authorizeCounselingVisits, syncCounselingBill);
router.delete('/counseling-visits/service-line/:lineId', authenticateUser, requireAuthenticatedUser, authorizeCounselingVisits, removeCounselingVisitFromBill);

// Provider Bill Ledger Appointment Integration Endpoints
router.get('/case-appointments', authenticateUser, requireAuthenticatedUser, authorizeBillingLedger, getCaseAppointmentsForBilling);
router.post('/appointments/import', authenticateUser, requireAuthenticatedUser, authorizeBillingLedger, importAppointmentToBill);

// Register paths
router.get('/cms-claims', getAllCmsClaims);
router.get('/overview-stats', getOverviewStats);
router.get('/transactions', getPaymentsList);
router.get('/reports', getPracticeReports);
router.get('/cases/bills', getFourBillsByCase); // Matches mock call getFourBillsByCase
router.get('/four-bills', getFourBillsByCase);
router.get('/case-bills', getFourBillsByCase);
router.get('/aging', getAgingSummary);
router.get('/bills/:id', getBillById);
router.post('/bills', authenticateUser, createBill);
router.put('/bills/:id', authenticateUser, updateBill);
router.delete('/bills/:id', deleteBill);
router.post('/bills/:id/service-lines', addServiceLine); // Matches addServiceLine form submit
router.put('/bills/:id/service-lines/:lineId', authenticateUser, requireAuthenticatedUser, authorizeBillingLedger, updateServiceLine);
router.delete('/bills/:id/service-lines/:lineId', deleteServiceLine); // Delete individual CPT line
router.post('/bills/:id/payments', postPayment);
router.post('/bills/:id/adjustments', postAdjustment);
router.post('/bills/:id/finalise', finaliseBill);

export default router;
