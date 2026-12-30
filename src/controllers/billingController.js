import { prisma } from '../config/db.js';
import {
  isBillStatusFinalized,
  parseNumericFee,
  resolveProviderReferenceCharge,
  extractAppointmentServiceLines,
  evaluateAppointmentBillingEligibility
} from '../utils/appointmentBillingExtractor.js';

/**
 * Helper to calculate effective totals and aging for a bill statement,
 * falling back to itemized serviceLines if stored bill.totals is zero/uninitialized.
 */
const getEffectiveBillTotalsAndAging = (b) => {
  let sumCharges = 0;
  let sumPayments = 0;
  let sumAdjustments = 0;

  const lines = b.serviceLines || [];
  lines.forEach(l => {
    const units = Number(l.units) || 1;
    const charge = Number(l.charge) || 0;
    sumCharges += (charge * units);
    const insPay = Number(l.insurancePayment) || 0;
    const patPay = Number(l.patientPayment) || 0;
    const othPay = Number(l.otherPayment) || 0;
    sumPayments += (insPay + patPay + othPay);
    sumAdjustments += (Number(l.adjustments) || 0);
  });
  const sumBalance = Math.max(0, sumCharges - (sumPayments + sumAdjustments));

  let totals = typeof b.totals === 'string' ? JSON.parse(b.totals) : b.totals;
  if (!totals || (totals.totalCharges === 0 && sumCharges > 0)) {
    totals = {
      totalCharges: Number(sumCharges.toFixed(2)),
      totalPayments: Number(sumPayments.toFixed(2)),
      totalAdjustments: Number(sumAdjustments.toFixed(2)),
      balanceDue: Number(sumBalance.toFixed(2))
    };
  }

  const balanceDue = Number(totals?.balanceDue ?? sumBalance);

  // Compute dynamic aging based on age of bill / service dates
  let billDate = b.createdAt ? new Date(b.createdAt) : new Date();
  if (lines.length > 0) {
    const dosDates = lines.map(l => l.dos || l.dateOfService).filter(Boolean);
    if (dosDates.length > 0) {
      const parsed = new Date(dosDates[0]);
      if (!isNaN(parsed.getTime())) billDate = parsed;
    }
  }
  const diffMs = Date.now() - billDate.getTime();
  const days = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));

  let aging = typeof b.aging === 'string' ? JSON.parse(b.aging) : b.aging;
  const storedAgingSum = (aging?.current || 0) + (aging?.past30 || 0) + (aging?.past60 || 0) + (aging?.past90 || 0) + (aging?.over90 || 0);

  // If aging was manually customized with non-zero past buckets, preserve it; otherwise compute by actual age
  if (!aging || storedAgingSum === 0 || (aging.current === balanceDue && days > 0)) {
    if (days === 0) {
      aging = { current: balanceDue, past30: 0, past60: 0, past90: 0, over90: 0 };
    } else if (days <= 30) {
      aging = { current: 0, past30: balanceDue, past60: 0, past90: 0, over90: 0 };
    } else if (days <= 60) {
      aging = { current: 0, past30: 0, past60: balanceDue, past90: 0, over90: 0 };
    } else if (days <= 90) {
      aging = { current: 0, past30: 0, past60: 0, past90: balanceDue, over90: 0 };
    } else {
      aging = { current: 0, past30: 0, past60: 0, past90: 0, over90: balanceDue };
    }
  }

  return { totals: totals || { totalCharges: 0, totalPayments: 0, totalAdjustments: 0, balanceDue: 0 }, aging: aging || { current: 0, past30: 0, past60: 0, past90: 0, over90: 0 } };
};

/**
 * Format a DB Bill and its ServiceLines to match frontend expectations
 */
const formatBill = (b) => {
  if (!b) return null;

  // Parse provider JSON fields safely
  const provAddr = typeof b.provider?.address === 'string' ? JSON.parse(b.provider.address) : b.provider?.address || {};
  const provContact = typeof b.provider?.contact === 'string' ? JSON.parse(b.provider.contact) : b.provider?.contact || {};
  const provIdentifiers = typeof b.provider?.identifiers === 'string' ? JSON.parse(b.provider.identifiers) : b.provider?.identifiers || {};
  const provRendering = typeof b.provider?.renderingProvider === 'string' ? JSON.parse(b.provider.renderingProvider) : b.provider?.renderingProvider || {};
  const provServiceFacility = typeof b.provider?.serviceFacility === 'string' ? JSON.parse(b.provider.serviceFacility) : b.provider?.serviceFacility || {};
  const provBillingProvider = typeof b.provider?.billingProvider === 'string' ? JSON.parse(b.provider.billingProvider) : b.provider?.billingProvider || {};

  const formattedLines = (b.serviceLines || []).map(l => {
    // Reconstruct payments object for frontend compatibility
    const insPay = Number(l.insurancePayment) || 0;
    const patPay = Number(l.patientPayment) || 0;
    const othPay = Number(l.otherPayment) || 0;

    return {
      id: l.id,
      dos: l.dos || l.dateOfService || '',
      dateOfService: l.dateOfService || l.dos || '',
      cptCode: l.cptCode,
      description: l.description || '',
      modifier1: l.modifier1 || '',
      modifier2: l.modifier2 || '',
      modifier3: l.modifier3 || '',
      modifier4: l.modifier4 || '',
      diagPointer: l.diagPointer || l.diagnosisPointer || '',
      placeOfService: l.placeOfService || '11',
      units: l.units || 1,
      charge: Number(l.charge),
      appointmentId: l.appointmentId || null,
      appointmentLineIndex: l.appointmentLineIndex ?? null,
      payments: {
        insurance: insPay,
        patient: patPay,
        other: othPay
      },
      adjustments: Number(l.adjustments) || 0,
      balance: Number(l.balance),
      lineBalance: Number(l.lineBalance)
    };
  });

  const pt = b.case?.patient;
  const ptAddress = typeof pt?.address === 'string'
    ? (() => { try { return JSON.parse(pt.address); } catch (e) { return {}; } })()
    : (pt?.address || {});

  const ptStreet = pt?.street || ptAddress.street || pt?.addressLine1 || '';
  const ptCity = pt?.city || ptAddress.city || '';
  const ptState = pt?.state || ptAddress.state || '';
  const ptZip = pt?.zipCode || ptAddress.zipCode || '';
  const ptPhone = pt?.phone || ptAddress.phone || pt?.mobile || '';

  const patientFullName = pt ? `${pt.firstName || ''} ${pt.lastName || ''}`.trim() : (b.patientName || '');
  const ptAddr = pt ? `${ptStreet}, ${ptCity} ${ptState} ${ptZip}`.replace(/^, |, $/g, '').trim() : (b.patientAddress || '');

  let dxCodes = [];
  if (b.case?.diagnosisCodes) {
    dxCodes = typeof b.case.diagnosisCodes === 'string'
      ? JSON.parse(b.case.diagnosisCodes)
      : b.case.diagnosisCodes;
  } else if (b.diagnosisCodes) {
    dxCodes = typeof b.diagnosisCodes === 'string'
      ? b.diagnosisCodes.split(/[,;\n]+/).map(d => d.trim()).filter(Boolean)
      : b.diagnosisCodes;
  }

  const { totals: parsedTotals, aging: parsedAging } = getEffectiveBillTotalsAndAging(b);

  return {
    id: b.id,
    caseId: b.caseId,
    providerId: b.providerId,
    providerName: b.provider?.name || '',
    providerBusinessName: b.provider?.businessName || '',
    providerAddress: b.provider?.address ? `${provAddr.street || ''}, ${provAddr.city || ''}` : '',
    providerPhone: provContact.phone || '',
    serviceCategory: b.provider?.serviceCategory || '',
    // CMS-1500: Individual patient name parts for proper LASTNAME, FIRSTNAME MI formatting
    patientFirstName: pt?.firstName || '',
    patientLastName: pt?.lastName || '',
    patientMiddleName: pt?.middleName || '',
    patientId: pt?.id || b.case?.patientId || b.patientId || '',
    patientName: patientFullName,
    patientAddress: ptAddr,
    // CMS-1500: Individual patient address components
    patientStreet: ptStreet || b.patientStreet || '',
    patientCity: ptCity || b.patientCity || '',
    patientState: ptState || b.patientState || '',
    patientZip: ptZip || b.patientZip || '',
    patientPhone: ptPhone || b.patientPhone || '',
    patientDob: pt?.dob || '',
    patientSex: pt?.sex || '',
    patientSystemId: pt?.patientId || '',
    primaryGroupNumber: pt?.primaryGroupNumber || '',
    relationshipToInsured: pt?.relationshipToInsured || '',
    maritalStatus: pt?.maritalStatus || '',
    employmentStatus: pt?.employmentStatus || '',
    employerName: pt?.employerName || '',
    policyHolderName: pt?.policyHolderName || '',
    policyHolderDob: pt?.policyHolderDob || '',
    secondaryInsuranceCompany: pt?.secondaryInsuranceCompany || '',
    secondaryPolicyNumber: pt?.secondaryPolicyNumber || '',
    otherInsuredName: pt?.otherInsuredName || pt?.secondaryPolicyHolderName || '',
    otherInsuredDob: pt?.otherInsuredDob || pt?.secondaryPolicyHolderDob || '',
    otherInsuredSex: pt?.otherInsuredSex || pt?.secondaryPolicyHolderSex || '',
    otherInsuredEmployer: pt?.otherInsuredEmployer || '',
    accidentType: b.case?.accidentType || '',
    patient: pt,
    case: b.case,
    statementNumber: b.statementNumber || '',
    statementDate: b.statementDate || '',
    billToName: b.billToName || (b.case?.attorneyName ? `${b.case.attorneyName}` : ''),
    billToAddress: b.billToAddress || b.case?.lawFirmAddress || '',
    diagnosisCodes: dxCodes,
    // CMS-1500: Referring provider from Case or Patient (no billing provider fallbacks)
    referringProviderName: b.referringProviderName || b.case?.referringProviderName || pt?.referringProvider || pt?.referringProviderName || '',
    referringProviderNpi: b.referringProviderNpi || b.case?.referringProviderNpi || pt?.referringProviderNpi || '',
    // CMS-1500: Provider identifiers
    providerNpi: provIdentifiers.npi || '',
    providerTaxId: provIdentifiers.taxId || '',
    providerSsnOrEin: provIdentifiers.ssnOrEin || 'EIN',
    // CMS-1500: Provider facility and billing data (structured)
    renderingProvider: provRendering,
    serviceFacility: provServiceFacility,
    billingProvider: provBillingProvider,
    identifiers: provIdentifiers,
    // CMS-1500: Provider address components
    providerStreet: provAddr.street || '',
    providerSuite: provAddr.suite || '',
    providerCity: provAddr.city || '',
    providerState: provAddr.state || '',
    providerZip: provAddr.zipCode || '',
    // CMS-1500: Case details for accident/illness dates and insurance info
    accidentDate: b.case?.accidentDate || '',
    accidentState: b.case?.accidentState || '',
    insuranceCompany: b.case?.insuranceCompany || '',
    insurancePolicyNumber: b.case?.insurancePolicyNumber || '',
    attorneyName: b.case?.attorneyName || '',
    attorneyAddress: b.case?.attorneyAddress || b.case?.lawFirmAddress || '',
    status: b.status,
    lineItems: formattedLines,
    serviceLines: formattedLines,
    totals: parsedTotals,
    totalPayments: parsedTotals.totalPayments || 0,
    balanceDue: parsedTotals.balanceDue || 0,
    aging: parsedAging,
    cmsSignatures: b.cmsSignatures,
    createdAt: b.createdAt
  };
};

/**
 * Re-calculate Bill totals based on its itemized lines
 */
const recalculateBillTotals = async (billId, dbClient = prisma) => {
  const billRecord = await dbClient.bill.findUnique({
    where: { id: billId },
    include: { serviceLines: true }
  });
  const lines = billRecord?.serviceLines || [];

  let totalChargesCents = 0;
  let totalPaymentsCents = 0;
  let totalAdjustmentsCents = 0;

  for (const l of lines) {
    const units = Math.max(1, parseInt(l.units, 10) || 1);
    const unitCharge = Number(l.charge) || 0;
    const lineChargeCents = Math.round(unitCharge * units * 100);
    const insPayCents = Math.round((Number(l.insurancePayment) || 0) * 100);
    const patPayCents = Math.round((Number(l.patientPayment) || 0) * 100);
    const othPayCents = Math.round((Number(l.otherPayment) || 0) * 100);
    const adjCents = Math.round((Number(l.adjustments) || 0) * 100);

    totalChargesCents += lineChargeCents;
    totalPaymentsCents += (insPayCents + patPayCents + othPayCents);
    totalAdjustmentsCents += adjCents;
  }

  const balanceDueCents = Math.max(0, totalChargesCents - (totalPaymentsCents + totalAdjustmentsCents));

  const totals = {
    totalCharges: Number((totalChargesCents / 100).toFixed(2)),
    totalPayments: Number((totalPaymentsCents / 100).toFixed(2)),
    totalAdjustments: Number((totalAdjustmentsCents / 100).toFixed(2)),
    balanceDue: Number((balanceDueCents / 100).toFixed(2))
  };

  // Preserve age-based aging bucket calculation consistent with getEffectiveBillTotalsAndAging
  const computed = getEffectiveBillTotalsAndAging({
    ...billRecord,
    serviceLines: lines,
    totals
  });

  await dbClient.bill.update({
    where: { id: billId },
    data: {
      totals,
      aging: computed.aging
    }
  });

  return totals;
};

/**
 * Default procedure template generator per provider
 * Auto-creation disabled: Provider bills must reflect actual recorded clinical appointments or explicit user creation.
 */
const getDefaultServiceLinesForProvider = (providerId, accidentDateStr) => {
  return [];
};

/**
 * Get bills statement for a case
 */
export const getFourBillsByCase = async (req, res) => {
  const { caseId } = req.query;

  try {
    const targetCase = await prisma.case.findFirst({
      where: {
        OR: [
          { id: caseId || 'case-001' },
          { caseId: caseId || 'CASE-2025-1227' }
        ]
      },
      include: {
        patient: true
      }
    });

    if (!targetCase) {
      return res.status(200).json({
        caseId: caseId || 'case-001',
        allBills: []
      });
    }

    let bills = await prisma.bill.findMany({
      where: {
        caseId: targetCase.id
      },
      include: {
        serviceLines: true,
        provider: true,
        case: {
          include: {
            patient: true
          }
        }
      }
    });

    const existingProvIds = new Set(bills.map(b => b.providerId));

    // Extract assigned provider IDs selected by user during Patient/Case creation (Step 3 / Step 4)
    let targetProviderIds = [];
    if (targetCase.assignedProviderIds) {
      try {
        targetProviderIds = typeof targetCase.assignedProviderIds === 'string'
          ? JSON.parse(targetCase.assignedProviderIds)
          : targetCase.assignedProviderIds;
      } catch (e) {
        targetProviderIds = [];
      }
    }
    if ((!Array.isArray(targetProviderIds) || targetProviderIds.length === 0) && targetCase.patient?.assignedProviderIds) {
      try {
        targetProviderIds = typeof targetCase.patient.assignedProviderIds === 'string'
          ? JSON.parse(targetCase.patient.assignedProviderIds)
          : targetCase.patient.assignedProviderIds;
      } catch (e) {
        targetProviderIds = [];
      }
    }

    // Only auto-initialize bills for providers EXPLICITLY assigned by the user
    const providerIds = (Array.isArray(targetProviderIds) && targetProviderIds.length > 0)
      ? targetProviderIds
      : ['prov-josmic']; // Sensible minimal fallback if no providers configured
    let createdAny = false;

    // Auto-creation of demo/dummy bills is disabled. Bills should only exist when
    // explicitly created by the user (via "Create Provider Bill") or recorded from clinical care.
    /*
    for (const provId of providerIds) {
      if (!existingProvIds.has(provId)) {
        ...
      }
    }
    */

    if (createdAny) {
      bills = await prisma.bill.findMany({
        where: {
          caseId: targetCase.id
        },
        include: {
          serviceLines: true,
          provider: true,
          case: {
            include: {
              patient: true
            }
          }
        }
      });
    }

    // Legacy prov-josmic dummy Radiofrequency cleanup ONLY (never auto-import scheduled/checked-in or usr-sa appointments)
    const josmicBillIndex = bills.findIndex(b => b.providerId === 'prov-josmic');
    if (josmicBillIndex !== -1) {
      const jb = bills[josmicBillIndex];
      const hasDummyRadiofrequency = (jb.serviceLines || []).some(l =>
        l.cptCode === '97039' && (l.description?.includes('Radiofrequency') || l.description?.includes('TECAR'))
      );

      if (hasDummyRadiofrequency) {
        const mdAppts = await prisma.appointment.findMany({
          where: {
            patientId: targetCase.patientId,
            caseId: targetCase.id,
            providerId: 'prov-josmic',
            status: 'COMPLETED'
          },
          orderBy: { date: 'asc' }
        });

        const realLines = [];
        mdAppts.forEach(a => {
          const { lines } = extractAppointmentServiceLines(a, jb.provider);
          lines.forEach((l, lineIdx) => {
            realLines.push({
              appointmentId: a.id,
              appointmentLineIndex: lineIdx,
              dos: l.dos,
              cptCode: l.cptCode,
              description: l.description,
              modifier1: l.modifier1,
              modifier2: l.modifier2,
              modifier3: l.modifier3,
              modifier4: l.modifier4,
              diagPointer: l.diagPointer,
              units: l.units,
              charge: l.charge
            });
          });
        });

        if (realLines.length > 0) {
          try {
            await prisma.serviceLine.deleteMany({
              where: { billId: jb.id }
            });

            for (let i = 0; i < realLines.length; i++) {
              const rl = realLines[i];
              await prisma.serviceLine.create({
                data: {
                  id: `srv-${jb.id}-${i + 1}`,
                  billId: jb.id,
                  appointmentId: rl.appointmentId,
                  appointmentLineIndex: rl.appointmentLineIndex,
                  dos: rl.dos,
                  dateOfService: rl.dos,
                  placeOfService: '11',
                  cptCode: rl.cptCode,
                  description: rl.description,
                  modifier1: rl.modifier1 || null,
                  modifier2: rl.modifier2 || null,
                  modifier3: rl.modifier3 || null,
                  modifier4: rl.modifier4 || null,
                  diagPointer: rl.diagPointer || 'A',
                  diagnosisPointer: rl.diagPointer || 'A',
                  units: rl.units,
                  charge: rl.charge,
                  insurancePayment: 0,
                  patientPayment: 0,
                  otherPayment: 0,
                  adjustments: 0,
                  balance: rl.charge * rl.units,
                  lineBalance: rl.charge * rl.units
                }
              });
            }

            const totalCharges = realLines.reduce((acc, l) => acc + (l.charge * l.units), 0);
            await prisma.bill.update({
              where: { id: jb.id },
              data: {
                totals: { totalCharges, totalPayments: 0, totalAdjustments: 0, balanceDue: totalCharges },
                aging: { current: totalCharges, past30: 0, past60: 0, past90: 0 }
              }
            });

            const reloadedBill = await prisma.bill.findUnique({
              where: { id: jb.id },
              include: {
                serviceLines: true,
                provider: true,
                case: { include: { patient: true } }
              }
            });
            if (reloadedBill) {
              bills[josmicBillIndex] = reloadedBill;
            }
          } catch (syncErr) {
            console.warn('Error syncing MD consultation bill lines in DB:', syncErr.message);
          }
        }
      }
    }

    // Filter returned bills: Include bills assigned to this case/patient OR any bill with real saved service lines
    const filteredBills = (Array.isArray(targetProviderIds) && targetProviderIds.length > 0)
      ? bills.filter(b => targetProviderIds.includes(b.providerId) || (b.serviceLines && b.serviceLines.length > 0))
      : bills;

    return res.status(200).json({
      caseId: targetCase.caseId || targetCase.id,
      allBills: filteredBills.map(formatBill)
    });
  } catch (error) {
    console.error('Error fetching case bills:', error);
    return res.status(500).json({ error: 'Internal server error fetching bills.' });
  }
};

/**
 * Single High-Performance Endpoint to fetch all CMS-1500 claims directly from Database
 */
export const getAllCmsClaims = async (req, res) => {
  try {
    const bills = await prisma.bill.findMany({
      include: {
        serviceLines: true,
        provider: true,
        case: {
          include: {
            patient: true
          }
        }
      }
    });

    // Include bills that have actual saved billable service lines
    const activeBills = bills.filter(b => {
      if (!b.serviceLines || b.serviceLines.length === 0) return false;
      const totalCharge = b.serviceLines.reduce((sum, l) => sum + ((Number(l.charge) || 0) * (Number(l.units) || 1)), 0);
      return totalCharge > 0;
    });

    return res.status(200).json({
      success: true,
      bills: activeBills.map(formatBill)
    });
  } catch (error) {
    console.error('Error fetching all CMS claims:', error);
    return res.status(500).json({ error: 'Internal server error fetching CMS claims.' });
  }
};

/**
 * Get single bill details by ID
 */
export const getBillById = async (req, res) => {
  const { id } = req.params;

  try {
    const bill = await prisma.bill.findUnique({
      where: { id },
      include: {
        serviceLines: true,
        provider: true,
        case: {
          include: {
            patient: true
          }
        }
      }
    });

    if (!bill) {
      return res.status(404).json({ error: 'Billing statement not found.' });
    }

    return res.status(200).json(formatBill(bill));
  } catch (error) {
    console.error('Error fetching bill details:', error);
    return res.status(500).json({ error: 'Failed to retrieve bill.' });
  }
};

/**
 * Synchronize provider assignment to the clinical case and patient record
 * so that bills posted for any valid clinic are recognized by CMS-1500 and ledger filters.
 */
const ensureProviderAssignedToCase = async (caseId, providerId) => {
  if (!caseId || !providerId) return;
  try {
    const targetCase = await prisma.case.findFirst({
      where: {
        OR: [
          { id: caseId },
          { caseId: caseId }
        ]
      },
      include: { patient: true }
    });
    if (!targetCase) return;

    let currentAssigned = [];
    if (targetCase.assignedProviderIds) {
      try {
        currentAssigned = typeof targetCase.assignedProviderIds === 'string'
          ? JSON.parse(targetCase.assignedProviderIds)
          : targetCase.assignedProviderIds;
      } catch (e) {
        currentAssigned = [];
      }
    }
    if (!Array.isArray(currentAssigned)) currentAssigned = [];

    if (!currentAssigned.includes(providerId)) {
      currentAssigned.push(providerId);
      await prisma.case.update({
        where: { id: targetCase.id },
        data: { assignedProviderIds: currentAssigned }
      });
    }

    if (targetCase.patientId) {
      let patientAssigned = [];
      if (targetCase.patient?.assignedProviderIds) {
        try {
          patientAssigned = typeof targetCase.patient.assignedProviderIds === 'string'
            ? JSON.parse(targetCase.patient.assignedProviderIds)
            : targetCase.patient.assignedProviderIds;
        } catch (e) {
          patientAssigned = [];
        }
      }
      if (!Array.isArray(patientAssigned)) patientAssigned = [];

      if (!patientAssigned.includes(providerId)) {
        patientAssigned.push(providerId);
        await prisma.patient.update({
          where: { id: targetCase.patientId },
          data: { assignedProviderIds: patientAssigned }
        });
      }
    }
  } catch (err) {
    console.warn(`[ensureProviderAssignedToCase] Warning syncing provider ${providerId} to case ${caseId}:`, err.message);
  }
};

/**
 * Create/Generate a new billing statement
 */
export const createBill = async (req, res) => {
  const data = req.body;

  // If caller attempts appointment-linked creation via /bills, enforce authenticated appointment import path
  if (data.appointmentId || data.sourceAppointmentId) {
    if (!req.user || !req.user.role) {
      return res.status(401).json({
        error: 'Authentication required for appointment-based billing.',
        code: 'AUTH_REQUIRED'
      });
    }
    if (!['Super Admin', 'Billing Staff', 'Counselor'].includes(req.user.role)) {
      return res.status(403).json({
        error: 'Access Denied: You are not authorized to bill appointments.',
        code: 'BILLING_LEDGER_FORBIDDEN'
      });
    }
    req.body.appointmentId = data.appointmentId || data.sourceAppointmentId;
    return importAppointmentToBill(req, res);
  }

  if (!data.caseId || !data.providerId) {
    return res.status(400).json({ error: 'caseId and providerId are required.' });
  }

  // Validate case exists in database (check both internal UUID and user-facing caseId string)
  const targetCase = await prisma.case.findFirst({
    where: {
      OR: [
        { id: data.caseId },
        { caseId: data.caseId }
      ]
    },
    include: { patient: true }
  });
  if (!targetCase) {
    return res.status(404).json({ error: `Clinical case '${data.caseId}' not found.` });
  }

  // Validate provider exists in database
  const targetProvider = await prisma.provider.findUnique({
    where: { id: data.providerId }
  });
  if (!targetProvider) {
    return res.status(404).json({ error: `Provider '${data.providerId}' not found.` });
  }

  // Synchronize provider assignment to the case & patient
  await ensureProviderAssignedToCase(targetCase.id, data.providerId);

  const providerKey = data.providerId.replace('prov-', '');
  const generatedId = data.id || `bill-${providerKey}-${targetCase.id}`;

  const statementNum = `${Math.floor(100000 + Math.random() * 900000)}`;
  const statementDate = new Date().toLocaleDateString('en-US');

  try {
    if (data.diagnosisCodes && targetCase.id) {
      const dxList = typeof data.diagnosisCodes === 'string'
        ? data.diagnosisCodes.split(/[,;\n]+/).map(d => d.trim()).filter(Boolean)
        : data.diagnosisCodes;
      await prisma.case.update({
        where: { id: targetCase.id },
        data: { diagnosisCodes: dxList }
      }).catch(() => { });
    }

    const incomingLines = (Array.isArray(data.serviceLines) && data.serviceLines.length > 0)
      ? data.serviceLines
      : (data.cptCode && data.charge !== undefined ? [{
        cptCode: data.cptCode,
        charge: data.charge,
        units: data.units || 1,
        dos: data.dos || data.dateOfService,
        description: data.description,
        modifier1: data.modifier1,
        modifier2: data.modifier2,
        modifier3: data.modifier3,
        modifier4: data.modifier4,
        diagPointer: data.diagPointer || data.diagnosisPointer || 'A'
      }] : []);

    const linesToCreate = incomingLines.map((item, idx) => {
      const lineId = item.id || `srv-l-${Date.now()}-${idx + 1}-${Math.floor(Math.random() * 1000)}`;
      const chargeAmount = parseFloat(item.charge) || 0.00;
      const units = parseInt(item.units) || 1;
      return {
        id: lineId,
        dos: item.dos || item.dateOfService || new Date().toISOString().split('T')[0],
        dateOfService: item.dos || item.dateOfService || new Date().toISOString().split('T')[0],
        placeOfService: item.placeOfService || '11',
        cptCode: item.cptCode || '99204',
        description: item.description || 'Medical Consultation',
        modifier1: item.modifier1 || item.mod1 || '',
        modifier2: item.modifier2 || item.mod2 || '',
        modifier3: item.modifier3 || item.mod3 || '',
        modifier4: item.modifier4 || item.mod4 || '',
        diagPointer: item.diagPointer || item.diagnosisPointer || 'A',
        diagnosisPointer: item.diagnosisPointer || item.diagPointer || 'A',
        units: units,
        charge: chargeAmount,
        balance: chargeAmount * units,
        lineBalance: chargeAmount * units,
        insurancePayment: 0.00,
        patientPayment: 0.00,
        otherPayment: 0.00,
        adjustments: 0.00
      };
    });

    // Check if the bill already exists to prevent duplicate insertion error
    const existing = await prisma.bill.findFirst({
      where: {
        OR: [
          { id: generatedId },
          { caseId: targetCase.id, providerId: data.providerId }
        ]
      },
      include: {
        serviceLines: true,
        provider: true,
        case: {
          include: {
            patient: true
          }
        }
      }
    });

    if (existing) {
      if ((existing.status === 'FINALIZED' || existing.status === 'FINALISED' || existing.status === 'FINALISED_DEMO') && linesToCreate.length > 0) {
        return res.status(400).json({ error: 'Cannot append service lines to a finalized bill statement.' });
      }

      if (data.diagnosisCodes && existing.case) {
        existing.case.diagnosisCodes = typeof data.diagnosisCodes === 'string'
          ? data.diagnosisCodes.split(/[,;\n]+/).map(d => d.trim()).filter(Boolean)
          : data.diagnosisCodes;
      }

      // If user provided service lines in payload, insert them atomically into existing bill
      if (linesToCreate.length > 0) {
        await prisma.$transaction(
          linesToCreate.map(lineData => prisma.serviceLine.create({
            data: {
              ...lineData,
              billId: existing.id
            }
          }))
        );
        await recalculateBillTotals(existing.id);
      }

      const refreshed = await prisma.bill.findUnique({
        where: { id: existing.id },
        include: {
          serviceLines: true,
          provider: true,
          case: { include: { patient: true } }
        }
      });
      return res.status(200).json(formatBill(refreshed));
    }

    const totalCharges = linesToCreate.reduce((sum, l) => sum + (l.charge * l.units), 0);

    // Create new bill and all service lines atomically in a single transaction
    const newBill = await prisma.bill.create({
      data: {
        id: generatedId,
        caseId: targetCase.id,
        providerId: data.providerId,
        invoiceNumber: `INV-${Date.now()}`,
        statementNumber: statementNum,
        statementDate,
        billToName: data.billToName || 'OJ LAW FIRM & ASSOCIATES',
        billToAddress: data.billToAddress || '11711 Bedford St. Suite 01, Houston TX 77031',
        status: 'ISSUED',
        cmsSignatures: data.cmsSignatures
          ? (typeof data.cmsSignatures === 'string' ? data.cmsSignatures : JSON.stringify(data.cmsSignatures))
          : null,
        totals: { totalCharges, totalPayments: 0, totalAdjustments: 0, balanceDue: totalCharges },
        aging: { current: totalCharges, past30: 0, past60: 0, past90: 0 },
        serviceLines: linesToCreate.length > 0 ? {
          create: linesToCreate
        } : undefined
      },
      include: {
        serviceLines: true,
        provider: true,
        case: {
          include: {
            patient: true
          }
        }
      }
    });

    return res.status(201).json(formatBill(newBill));
  } catch (error) {
    console.error('Error creating bill statement:', error);
    return res.status(500).json({ error: 'Failed to generate bill statement.' });
  }
};

/**
 * Add a service line to a billing statement
 */
export const addServiceLine = async (req, res) => {
  const { id } = req.params;
  const line = req.body;

  try {
    let existing = await prisma.bill.findUnique({
      where: { id },
      include: { serviceLines: true }
    });

    if (!existing) {
      if (line.providerId && (line.caseId || id)) {
        existing = await prisma.bill.findFirst({
          where: {
            caseId: line.caseId || id,
            providerId: line.providerId
          },
          include: { serviceLines: true }
        });
      }
    }

    if (!existing) {
      return res.status(404).json({ error: 'Bill statement not found.' });
    }

    if (existing.status === 'FINALIZED' || existing.status === 'FINALISED' || existing.status === 'FINALISED_DEMO') {
      return res.status(400).json({ error: 'Cannot append service lines to a finalized bill statement.' });
    }

    // Synchronize provider assignment to the clinical case and patient record
    if (existing.caseId && existing.providerId) {
      await ensureProviderAssignedToCase(existing.caseId, existing.providerId);
    }

    // Support single serviceLine additions or a list of lines (e.g. from CreateBillPage.jsx form submit)
    const linesToAdd = line.serviceLines ? line.serviceLines : [line];

    for (const item of linesToAdd) {
      const lineId = `srv-l-${Date.now()}-${Math.floor(Math.random() * 100)}`;
      const chargeAmount = parseFloat(item.charge) || 0.00;
      const units = parseInt(item.units) || 1;

      await prisma.serviceLine.create({
        data: {
          id: lineId,
          billId: existing.id,
          dos: item.dos || item.dateOfService || new Date().toISOString().split('T')[0],
          dateOfService: item.dos || item.dateOfService || new Date().toISOString().split('T')[0],
          placeOfService: item.placeOfService || '11',
          cptCode: item.cptCode || '99204',
          description: item.description || 'Medical Consultation',
          modifier1: item.modifier1 || item.mod1 || '',
          modifier2: item.modifier2 || item.mod2 || '',
          modifier3: item.modifier3 || item.mod3 || '',
          modifier4: item.modifier4 || item.mod4 || '',
          diagPointer: item.diagPointer || item.diagnosisPointer || 'A',
          diagnosisPointer: item.diagnosisPointer || item.diagPointer || 'A',
          units: units,
          charge: chargeAmount,
          balance: chargeAmount * units,
          lineBalance: chargeAmount * units,
          insurancePayment: 0.00,
          patientPayment: 0.00,
          otherPayment: 0.00,
          adjustments: 0.00
        }
      });
    }

    // Re-calculate parent totals
    await recalculateBillTotals(existing.id);

    const updated = await prisma.bill.findUnique({
      where: { id: existing.id },
      include: {
        serviceLines: true,
        provider: true,
        case: { include: { patient: true } }
      }
    });

    return res.status(200).json(formatBill(updated));
  } catch (error) {
    console.error('Error adding service line:', error);
    return res.status(500).json({ error: 'Failed to append service line charge.' });
  }
};

/**
 * Post payment to a specific itemized CPT line
 */
export const postPayment = async (req, res) => {
  const { id } = req.params;
  const { lineIndex, amount, payerType, type, method, source, referenceNumber, checkRef } = req.body;

  const actualPayerType = payerType || type || 'INSURANCE';
  const actualMethod = method || source || 'EFT';
  const actualRef = referenceNumber || checkRef || '';

  try {
    const bill = await prisma.bill.findUnique({
      where: { id },
      include: { serviceLines: true }
    });

    if (!bill) {
      return res.status(404).json({ error: 'Bill not found.' });
    }

    const pmtAmount = parseFloat(amount);
    if (isNaN(pmtAmount) || pmtAmount <= 0) {
      return res.status(400).json({ error: 'Invalid payment amount.' });
    }

    const lines = bill.serviceLines || [];
    let currentBillBalanceDue = 0;
    if (lines.length > 0) {
      let totalChargesCents = 0;
      let totalPaymentsCents = 0;
      let totalAdjustmentsCents = 0;
      for (const l of lines) {
        const units = Math.max(1, parseInt(l.units, 10) || 1);
        totalChargesCents += Math.round((Number(l.charge) || 0) * units * 100);
        totalPaymentsCents += Math.round(((Number(l.insurancePayment) || 0) + (Number(l.patientPayment) || 0) + (Number(l.otherPayment) || 0)) * 100);
        totalAdjustmentsCents += Math.round((Number(l.adjustments) || 0) * 100);
      }
      currentBillBalanceDue = Math.max(0, (totalChargesCents - (totalPaymentsCents + totalAdjustmentsCents)) / 100);
    } else if (bill.totals) {
      let parsedTotals = {};
      if (typeof bill.totals === 'string') {
        try { parsedTotals = JSON.parse(bill.totals); } catch (e) { }
      } else if (typeof bill.totals === 'object') {
        parsedTotals = bill.totals;
      }
      currentBillBalanceDue = Number(parsedTotals.balanceDue) || 0;
    }

    if (Math.round(pmtAmount * 100) > Math.round(currentBillBalanceDue * 100)) {
      return res.status(400).json({
        error: `Payment amount ($${pmtAmount.toFixed(2)}) cannot exceed current bill balance due ($${currentBillBalanceDue.toFixed(2)}).`
      });
    }

    if (lines.length === 0) {
      const lineId = `srv-l-${Date.now()}`;
      await prisma.serviceLine.create({
        data: {
          id: lineId,
          billId: id,
          dos: new Date().toLocaleDateString('en-US'),
          dateOfService: new Date().toLocaleDateString('en-US'),
          cptCode: '99204',
          description: 'Payment Account Allocation',
          units: 1,
          charge: pmtAmount,
          balance: 0,
          lineBalance: 0,
          insurancePayment: actualPayerType === 'INSURANCE' ? pmtAmount : 0,
          patientPayment: actualPayerType === 'PATIENT' ? pmtAmount : 0,
          otherPayment: (actualPayerType !== 'INSURANCE' && actualPayerType !== 'PATIENT') ? pmtAmount : 0
        }
      });
    } else {
      const primaryIdx = (lineIndex !== undefined && lineIndex !== null && lines[lineIndex]) ? Number(lineIndex) : 0;
      const orderedLines = [
        lines[primaryIdx],
        ...lines.filter((_, idx) => idx !== primaryIdx)
      ].filter(Boolean);

      let remainingCents = Math.round(pmtAmount * 100);

      for (const line of orderedLines) {
        if (remainingCents <= 0) break;

        const units = Math.max(1, parseInt(line.units, 10) || 1);
        const lineTotalCents = Math.round((Number(line.charge) || 0) * units * 100);
        let insCents = Math.round((Number(line.insurancePayment) || 0) * 100);
        let patCents = Math.round((Number(line.patientPayment) || 0) * 100);
        let othCents = Math.round((Number(line.otherPayment) || 0) * 100);
        const adjCents = Math.round((Number(line.adjustments) || 0) * 100);

        const lineRemainingCents = Math.max(0, lineTotalCents - (insCents + patCents + othCents + adjCents));
        if (lineRemainingCents <= 0) continue;

        const applyCents = Math.min(remainingCents, lineRemainingCents);
        if (actualPayerType === 'INSURANCE') insCents += applyCents;
        else if (actualPayerType === 'PATIENT') patCents += applyCents;
        else othCents += applyCents;

        const newLineBalanceCents = Math.max(0, lineTotalCents - (insCents + patCents + othCents + adjCents));

        await prisma.serviceLine.update({
          where: { id: line.id },
          data: {
            insurancePayment: Number((insCents / 100).toFixed(2)),
            patientPayment: Number((patCents / 100).toFixed(2)),
            otherPayment: Number((othCents / 100).toFixed(2)),
            balance: Number((newLineBalanceCents / 100).toFixed(2)),
            lineBalance: Number((newLineBalanceCents / 100).toFixed(2))
          }
        });

        remainingCents -= applyCents;
      }
    }

    // Create Transaction Record
    await prisma.transaction.create({
      data: {
        id: `tx-${Date.now()}`,
        billId: id,
        transactionType: 'PAYMENT',
        source: actualMethod,
        amount: parseFloat(amount),
        referenceNumber: actualRef,
        notes: `Payer: ${actualPayerType}. Ref: ${actualRef || 'N/A'}`
      }
    });

    await recalculateBillTotals(id);

    const updated = await prisma.bill.findUnique({
      where: { id },
      include: {
        serviceLines: true,
        provider: true,
        case: { include: { patient: true } }
      }
    });

    return res.status(200).json(formatBill(updated));
  } catch (error) {
    console.error('Error posting payment:', error);
    return res.status(500).json({ error: 'Failed to post transaction payment.' });
  }
};

/**
 * Post adjustment write-off
 */
export const postAdjustment = async (req, res) => {
  const { id } = req.params;
  const { lineIndex, amount, reason } = req.body;

  const adjAmount = parseFloat(amount);
  if (isNaN(adjAmount) || adjAmount === 0) {
    return res.status(400).json({ error: 'Please enter a valid non-zero adjustment amount.' });
  }

  try {
    const bill = await prisma.bill.findUnique({
      where: { id },
      include: { serviceLines: true }
    });

    if (!bill) {
      return res.status(404).json({ error: 'Bill not found.' });
    }

    const lines = bill.serviceLines || [];
    if (lines.length === 0) {
      return res.status(400).json({ error: 'No active service lines available for adjustment.' });
    }

    let totalChargesCents = 0;
    let totalPaymentsCents = 0;
    let totalAdjustmentsCents = 0;
    for (const l of lines) {
      const units = Math.max(1, parseInt(l.units, 10) || 1);
      totalChargesCents += Math.round((Number(l.charge) || 0) * units * 100);
      totalPaymentsCents += Math.round(((Number(l.insurancePayment) || 0) + (Number(l.patientPayment) || 0) + (Number(l.otherPayment) || 0)) * 100);
      totalAdjustmentsCents += Math.round((Number(l.adjustments) || 0) * 100);
    }
    const billBalanceDueCents = Math.max(0, totalChargesCents - (totalPaymentsCents + totalAdjustmentsCents));

    const primaryIdx = (lineIndex !== undefined && lineIndex !== null && lines[lineIndex]) ? Number(lineIndex) : 0;
    const orderedLines = [
      lines[primaryIdx],
      ...lines.filter((_, idx) => idx !== primaryIdx)
    ].filter(Boolean);

    const adjCents = Math.round(adjAmount * 100);

    if (adjCents > 0) {
      if (billBalanceDueCents <= 0) {
        return res.status(400).json({ error: 'Bill is already fully settled ($0 balance). No further positive write-offs can be posted.' });
      }
      if (adjCents > billBalanceDueCents) {
        return res.status(400).json({
          error: `Adjustment amount ($${adjAmount.toFixed(2)}) exceeds maximum allowable remaining balance ($${(billBalanceDueCents / 100).toFixed(2)}).`
        });
      }

      let remainingCents = adjCents;
      for (const line of orderedLines) {
        if (remainingCents <= 0) break;
        const units = Math.max(1, parseInt(line.units, 10) || 1);
        const lineTotalCents = Math.round((Number(line.charge) || 0) * units * 100);
        const totalPayCents = Math.round(((Number(line.insurancePayment) || 0) + (Number(line.patientPayment) || 0) + (Number(line.otherPayment) || 0)) * 100);
        const curAdjCents = Math.round((Number(line.adjustments) || 0) * 100);
        const lineRemainingCents = Math.max(0, lineTotalCents - (totalPayCents + curAdjCents));
        if (lineRemainingCents <= 0) continue;

        const applyCents = Math.min(remainingCents, lineRemainingCents);
        const newAdjCents = curAdjCents + applyCents;
        const newBalCents = Math.max(0, lineTotalCents - (totalPayCents + newAdjCents));

        await prisma.serviceLine.update({
          where: { id: line.id },
          data: {
            adjustments: Number((newAdjCents / 100).toFixed(2)),
            balance: Number((newBalCents / 100).toFixed(2)),
            lineBalance: Number((newBalCents / 100).toFixed(2))
          }
        });
        remainingCents -= applyCents;
      }
    } else {
      // Negative adjustment reverses previously posted adjustments without inflating past total charges
      const reversalNeededCents = Math.abs(adjCents);
      if (totalAdjustmentsCents <= 0 || reversalNeededCents > totalAdjustmentsCents) {
        return res.status(400).json({
          error: `Negative adjustment reversal ($${Math.abs(adjAmount).toFixed(2)}) cannot exceed posted adjustments ($${(totalAdjustmentsCents / 100).toFixed(2)}).`
        });
      }

      let remainingReversalCents = reversalNeededCents;
      for (const line of orderedLines) {
        if (remainingReversalCents <= 0) break;
        const units = Math.max(1, parseInt(line.units, 10) || 1);
        const lineTotalCents = Math.round((Number(line.charge) || 0) * units * 100);
        const totalPayCents = Math.round(((Number(line.insurancePayment) || 0) + (Number(line.patientPayment) || 0) + (Number(line.otherPayment) || 0)) * 100);
        const curAdjCents = Math.round((Number(line.adjustments) || 0) * 100);
        if (curAdjCents <= 0) continue;

        const reverseCents = Math.min(remainingReversalCents, curAdjCents);
        const newAdjCents = curAdjCents - reverseCents;
        const newBalCents = Math.max(0, lineTotalCents - (totalPayCents + newAdjCents));

        await prisma.serviceLine.update({
          where: { id: line.id },
          data: {
            adjustments: Number((newAdjCents / 100).toFixed(2)),
            balance: Number((newBalCents / 100).toFixed(2)),
            lineBalance: Number((newBalCents / 100).toFixed(2))
          }
        });
        remainingReversalCents -= reverseCents;
      }
    }

    // Create Transaction Record
    await prisma.transaction.create({
      data: {
        id: `tx-${Date.now()}`,
        billId: id,
        transactionType: 'ADJUSTMENT',
        source: adjCents > 0 ? 'WRITE_OFF' : 'ADJUSTMENT_REVERSAL',
        amount: Number(adjAmount.toFixed(2)),
        notes: reason || (adjCents > 0 ? 'Adjustment write off' : 'Adjustment reversal')
      }
    });

    await recalculateBillTotals(id);

    const updated = await prisma.bill.findUnique({
      where: { id },
      include: {
        serviceLines: true,
        provider: true,
        case: { include: { patient: true } }
      }
    });

    return res.status(200).json(formatBill(updated));
  } catch (error) {
    console.error('Error posting adjustment:', error);
    return res.status(500).json({ error: 'Failed to post transaction adjustment.' });
  }
};

/**
 * Finalise bill
 */
export const finaliseBill = async (req, res) => {
  const { id } = req.params;

  try {
    const updated = await prisma.bill.update({
      where: { id },
      data: {
        status: 'FINALIZED'
      },
      include: {
        serviceLines: true,
        provider: true,
        case: { include: { patient: true } }
      }
    });

    return res.status(200).json(formatBill(updated));
  } catch (error) {
    console.error('Error finalising bill:', error);
    return res.status(500).json({ error: 'Failed to finalise billing statement.' });
  }
};

/**
 * Get aging summary metrics grouped by provider
 */
export const getAgingSummary = async (req, res) => {
  const { providerId } = req.query;

  try {
    const where = {};
    if (providerId && providerId !== 'ALL') {
      where.providerId = providerId;
    }

    const bills = await prisma.bill.findMany({
      where,
      include: {
        provider: true,
        serviceLines: true,
        case: {
          include: { patient: true }
        }
      }
    });

    const cases = await prisma.case.findMany({
      include: {
        patient: true,
        bills: {
          include: { serviceLines: true }
        }
      }
    });

    let grandTotal = 0;
    let current = 0;
    let past30 = 0;
    let past60 = 0;
    let past90 = 0;

    const providerMap = {};

    for (const b of bills) {
      const { totals, aging } = getEffectiveBillTotalsAndAging(b);

      const bal = Number(totals.balanceDue || 0);
      const c = Number(aging.current || 0);
      const p30 = Number(aging.past30 || 0);
      const p60 = Number(aging.past60 || 0);
      const p90 = Number(aging.past90 || 0);

      grandTotal += bal;
      current += c;
      past30 += p30;
      past60 += p60;
      past90 += p90;

      if (!providerMap[b.providerId]) {
        providerMap[b.providerId] = {
          provider: b.provider?.name || b.providerId,
          category: b.provider?.serviceCategory || 'Medical Services',
          statement: b.statementNumber || 'N/A',
          current: 0,
          past30: 0,
          past60: 0,
          past90: 0,
          total: 0,
          status: b.status === 'ISSUED' ? 'Issued' : 'Finalised',
          risk: 'low'
        };
      }

      providerMap[b.providerId].current += c;
      providerMap[b.providerId].past30 += p30;
      providerMap[b.providerId].past60 += p60;
      providerMap[b.providerId].past90 += p90;
      providerMap[b.providerId].total += bal;
      if (b.statementNumber) providerMap[b.providerId].statement = b.statementNumber;

      if (providerMap[b.providerId].past90 > 0 || providerMap[b.providerId].past60 > 0) {
        providerMap[b.providerId].risk = 'high';
      }
    }

    const patientAgingLedger = cases.map(c => {
      let caseBal = 0;
      let caseCurrent = 0;
      let casePast30 = 0;
      let casePast60 = 0;
      let casePast90 = 0;

      (c.bills || []).forEach(b => {
        const { totals, aging } = getEffectiveBillTotalsAndAging(b);
        caseBal += Number(totals.balanceDue || 0);
        caseCurrent += Number(aging.current || 0);
        casePast30 += Number(aging.past30 || 0);
        casePast60 += Number(aging.past60 || 0);
        casePast90 += Number(aging.past90 || 0);
      });

      return {
        patientId: c.patient?.patientId || c.patientId || 'PAT-100',
        name: c.patient ? `${c.patient.firstName} ${c.patient.lastName}`.trim() : (c.patientName || 'SAMPLE TESTING'),
        caseId: c.caseId,
        attorney: c.lawFirm || c.attorneyName || 'Self-Represented / Direct Billing',
        insurance: c.insuranceCompany || 'Auto Insurance Carrier',
        current: Number(caseCurrent.toFixed(2)),
        past30: Number(casePast30.toFixed(2)),
        past60: Number(casePast60.toFixed(2)),
        past90: Number(casePast90.toFixed(2)),
        total: Number(caseBal.toFixed(2))
      };
    });

    return res.status(200).json({
      grandTotal: Number(grandTotal.toFixed(2)),
      current: Number(current.toFixed(2)),
      past30: Number(past30.toFixed(2)),
      past60: Number(past60.toFixed(2)),
      past90: Number(past90.toFixed(2)),
      providerAgingBreakdown: Object.values(providerMap),
      patientAgingLedger
    });
  } catch (error) {
    console.error('Error fetching aging summary:', error);
    return res.status(500).json({ error: 'Failed to calculate aging statistics summary.' });
  }
};

/**
 * GET /v1/billing/overview-stats
 * Comprehensive financial summary across all practice provider ledgers
 */
export const getOverviewStats = async (req, res) => {
  try {
    const { providerId, dateFrom, dateTo } = req.query;

    const where = {};
    if (providerId && providerId !== 'ALL') {
      where.providerId = providerId;
    }
    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) where.createdAt.gte = new Date(dateFrom);
      if (dateTo) where.createdAt.lte = new Date(dateTo);
    }

    const bills = await prisma.bill.findMany({
      where,
      include: {
        provider: true,
        serviceLines: true
      }
    });

    const allProviders = await prisma.provider.findMany();

    let totalBilled = 0;
    let totalPayments = 0;
    let totalAdjustments = 0;
    let balanceDue = 0;

    const providerMap = {};
    const colors = ['teal', 'blue', 'violet', 'amber', 'emerald', 'rose', 'indigo', 'cyan'];

    // If filtered by specific provider, only initialize that provider in summary
    const targetProviders = (providerId && providerId !== 'ALL')
      ? allProviders.filter(p => p.id === providerId)
      : allProviders;

    targetProviders.forEach((p, idx) => {
      providerMap[p.id] = {
        id: p.id,
        name: p.name || 'Unknown',
        specialty: p.serviceCategory || 'Practice Provider',
        total: 0,
        paid: 0,
        adjustments: 0,
        balance: 0,
        status: 'Issued',
        color: colors[idx % colors.length]
      };
    });

    let current = 0;
    let past30 = 0;
    let past60 = 0;
    let past90 = 0;
    let over90 = 0;

    for (const b of bills) {
      const { totals, aging } = getEffectiveBillTotalsAndAging(b);

      const chg = Number(totals.totalCharges || 0);
      const pmt = Number(totals.totalPayments || 0);
      const adj = Number(totals.totalAdjustments || 0);

      // Outstanding Balance = Total Billed - (Amount Collected + Adjustments)
      const bal = Math.max(0, chg - (pmt + adj));

      totalBilled += chg;
      totalPayments += pmt;
      totalAdjustments += adj;
      balanceDue += bal;

      current += Number(aging.current || 0);
      past30 += Number(aging.past30 || 0);
      past60 += Number(aging.past60 || 0);
      past90 += Number(aging.past90 || 0);
      over90 += Number(aging.over90 || 0);

      if (!providerMap[b.providerId]) {
        // If a bill exists for a provider not in targetProviders (e.g. edge case), initialize it
        if (!providerId || providerId === 'ALL' || b.providerId === providerId) {
          providerMap[b.providerId] = {
            id: b.providerId,
            name: b.provider?.name || 'Unknown',
            specialty: b.provider?.serviceCategory || 'Practice Provider',
            total: 0,
            paid: 0,
            adjustments: 0,
            balance: 0,
            status: 'Issued',
            color: 'slate'
          };
        }
      }

      if (providerMap[b.providerId]) {
        providerMap[b.providerId].total += chg;
        providerMap[b.providerId].paid += pmt;
        providerMap[b.providerId].adjustments += adj;
        providerMap[b.providerId].balance += bal;
        if (b.status === 'FINALISED_DEMO' || b.status === 'Finalised' || b.status === 'FINALIZED') {
          providerMap[b.providerId].status = 'Finalised';
        }
      }
    }

    return res.status(200).json({
      kpis: {
        totalBilled: Number(totalBilled.toFixed(2)),
        amountCollected: Number(totalPayments.toFixed(2)),
        totalAdjustments: Number(totalAdjustments.toFixed(2)),
        outstandingBalance: Number(balanceDue.toFixed(2)),
        past90Overdue: Number(over90.toFixed(2))
      },
      agingBuckets: {
        current: Number(current.toFixed(2)),
        past30: Number(past30.toFixed(2)),
        past60: Number(past60.toFixed(2)),
        past90: Number(past90.toFixed(2)),
        over90: Number(over90.toFixed(2)),
        grandTotal: Number(balanceDue.toFixed(2))
      },
      providers: Object.values(providerMap)
    });
  } catch (error) {
    console.error('Error fetching overview stats:', error);
    return res.status(500).json({ error: 'Failed to calculate billing overview metrics.' });
  }
};

/**
 * GET /v1/billing/transactions
 * Retrieve all payment transactions & adjustment write-offs
 */
export const getPaymentsList = async (req, res) => {
  try {
    const transactions = await prisma.transaction.findMany({
      include: {
        bill: {
          include: {
            provider: true,
            case: { include: { patient: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    const formatPayerType = (t) => {
      if (t.transactionType !== 'PAYMENT') {
        return 'Contractual Write-off / Adjustment';
      }
      const notes = t.notes || '';
      if (notes.includes('Payer: INSURANCE')) return 'Insurance Payment';
      if (notes.includes('Payer: PATIENT')) return 'Patient Payment';
      if (notes.includes('Payer: ATTORNEY')) return 'Attorney Settlement';
      if (notes.includes('Payer: WORKERS_COMP')) return "Workers' Comp";
      return 'Insurance / Patient Payment';
    };

    const formatted = transactions.map(t => ({
      id: t.id,
      date: t.createdAt.toISOString().split('T')[0],
      provider: t.bill?.provider?.name || 'FM Health and Wellness Center',
      patient: t.bill?.case?.patient ? `${t.bill.case.patient.firstName} ${t.bill.case.patient.lastName}`.trim() : 'SAMPLE TESTING',
      type: formatPayerType(t),
      amount: Number(t.amount),
      method: t.source || 'EFT',
      status: 'Posted',
      ref: t.referenceNumber || t.notes || 'REF-N/A'
    }));

    return res.status(200).json(formatted);
  } catch (error) {
    console.error('Error fetching transactions list:', error);
    return res.status(500).json({ error: 'Failed to retrieve transactions.' });
  }
};

/**
 * GET /v1/billing/reports
 * Comprehensive reports data including provider billing, monthly trend, sessions, and claims status
 */
export const getPracticeReports = async (req, res) => {
  const { providerId } = req.query;
  try {
    const where = {};
    if (providerId && providerId !== 'ALL') {
      where.providerId = providerId;
    }

    const bills = await prisma.bill.findMany({
      where,
      include: {
        provider: true,
        serviceLines: true,
        case: { include: { patient: true } }
      }
    });

    const allProviders = await prisma.provider.findMany();
    const providerMap = {};
    const colors = ['#0d9488', '#3b82f6', '#7c3aed', '#f59e0b', '#10b981', '#f43f5e', '#6366f1', '#06b6d4'];

    allProviders.forEach((p, idx) => {
      providerMap[p.id] = {
        provider: p.name || 'Unknown',
        charges: 0,
        payments: 0,
        adjustments: 0,
        balance: 0,
        sessions: 0,
        color: colors[idx % colors.length]
      };
    });

    const monthlyMap = {};
    const sessionMap = {};
    const claimStatusCounts = {
      'Generated': 0,
      'Submitted': 0,
      'Approved': 0,
      'Denied': 0,
      'Pending': 0
    };

    let current = 0;
    let past30 = 0;
    let past60 = 0;
    let past90 = 0;

    for (const b of bills) {
      const totals = typeof b.totals === 'string' ? JSON.parse(b.totals) : b.totals || {};
      const aging = typeof b.aging === 'string' ? JSON.parse(b.aging) : b.aging || {};

      const chg = totals.totalCharges || 0;
      const pmt = totals.totalPayments || 0;
      const adj = totals.totalAdjustments || 0;
      const bal = totals.balanceDue || (chg - pmt - adj);

      current += (aging.current || 0);
      past30 += (aging.past30 || 0);
      past60 += (aging.past60 || 0);
      past90 += (aging.past90 || 0);

      // Claim Status Approximation based on Bill Status
      if (b.status === 'FINALIZED' || b.status === 'FINALISED' || b.status === 'FINALISED_DEMO') claimStatusCounts['Generated'] += 1;
      else if (b.status === 'SUBMITTED') claimStatusCounts['Submitted'] += 1;
      else if (b.status === 'APPROVED') claimStatusCounts['Approved'] += 1;
      else if (b.status === 'DENIED') claimStatusCounts['Denied'] += 1;
      else claimStatusCounts['Pending'] += 1;

      // Provider Billing
      if (providerMap[b.providerId]) {
        providerMap[b.providerId].charges += chg;
        providerMap[b.providerId].payments += pmt;
        providerMap[b.providerId].adjustments += adj;
        providerMap[b.providerId].balance += bal;
        providerMap[b.providerId].sessions += b.serviceLines ? b.serviceLines.length : 0;
      }

      // Monthly Trend using bill createdAt
      const date = new Date(b.createdAt);
      const monthYear = date.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
      if (!monthlyMap[monthYear]) {
        monthlyMap[monthYear] = { month: monthYear, billed: 0, collected: 0, outstanding: 0 };
      }
      monthlyMap[monthYear].billed += chg;
      monthlyMap[monthYear].collected += pmt;
      monthlyMap[monthYear].outstanding += bal;

      // Session Breakdown from Service Lines
      if (b.serviceLines) {
        for (const line of b.serviceLines) {
          const type = line.description || line.cptCode || 'Service';
          if (!sessionMap[type]) {
            sessionMap[type] = {
              type,
              count: 0,
              provider: providerMap[b.providerId]?.provider || 'Unknown',
              charge: 0,
              cpt: line.cptCode
            };
          }
          const lineUnits = Math.max(1, parseInt(line.units, 10) || 1);
          sessionMap[type].count += lineUnits;
          sessionMap[type].charge += (Number(line.charge) || 0) * lineUnits;
        }
      }
    }

    const claimStatus = [
      { name: 'Generated', value: claimStatusCounts['Generated'], color: '#0d9488' },
      { name: 'Submitted', value: claimStatusCounts['Submitted'], color: '#3b82f6' },
      { name: 'Approved', value: claimStatusCounts['Approved'], color: '#10b981' },
      { name: 'Denied', value: claimStatusCounts['Denied'], color: '#ef4444' },
      { name: 'Pending', value: claimStatusCounts['Pending'], color: '#f59e0b' }
    ];

    const agingData = [
      { bucket: 'Current', amount: Number(current.toFixed(2)), color: '#10b981' },
      { bucket: '1–30 Days', amount: Number(past30.toFixed(2)), color: '#3b82f6' },
      { bucket: '31–60 Days', amount: Number(past60.toFixed(2)), color: '#f59e0b' },
      { bucket: '61–90 Days', amount: Number(past90.toFixed(2)), color: '#f97316' },
      { bucket: '90+ Days', amount: 0, color: '#ef4444' } // Assuming no 90+ bucket logic
    ];

    const providerBilling = Object.values(providerMap).map(p => ({
      ...p,
      charges: Number(p.charges.toFixed(2)),
      payments: Number(p.payments.toFixed(2)),
      adjustments: Number(p.adjustments.toFixed(2)),
      balance: Number(p.balance.toFixed(2))
    }));

    const monthlyBilling = Object.values(monthlyMap).map(m => ({
      ...m,
      billed: Number(m.billed.toFixed(2)),
      collected: Number(m.collected.toFixed(2)),
      outstanding: Number(m.outstanding.toFixed(2))
    }));

    // Ensure at least some default months exist for the graph
    if (monthlyBilling.length === 0) {
      const now = new Date();
      monthlyBilling.push({
        month: now.toLocaleDateString('en-US', { month: 'short', year: '2-digit' }),
        billed: 0, collected: 0, outstanding: 0
      });
    }

    const sessionBreakdown = Object.values(sessionMap).map(s => ({
      ...s,
      charge: Number(s.charge.toFixed(2))
    }));

    const recentClaims = bills.map(b => {
      const pat = b.case?.patient;
      const patientName = pat ? `${pat.firstName} ${pat.lastName}`.trim() : (b.case?.patientName || 'Unknown Patient');
      const totals = typeof b.totals === 'string' ? JSON.parse(b.totals) : b.totals || {};
      return {
        dos: b.createdAt ? new Date(b.createdAt).toLocaleDateString('en-US') : 'N/A',
        provider: providerMap[b.providerId]?.provider || b.providerId,
        patient: patientName,
        dx: 'N/A', // Usually from diagnosis codes, simplified here
        charge: Number(totals.totalCharges || 0),
        status: b.status || 'Generated'
      };
    });

    return res.status(200).json({
      providerBilling,
      monthlyBilling,
      sessionBreakdown,
      claimStatus,
      agingData,
      recentClaims
    });

  } catch (error) {
    console.error('Error generating practice reports:', error);
    return res.status(500).json({ error: 'Failed to generate practice reports.' });
  }
};

/**
 * PUT /api/billing/bills/:id
 * Edit bill charges, service lines, or total amounts
 */
export const updateBill = async (req, res) => {
  const { id } = req.params;
  const { totalCharges, lineItems, status } = req.body;
  const isModifyingBillingData = Array.isArray(lineItems) || totalCharges !== undefined || status !== undefined;

  if (isModifyingBillingData) {
    const allowedRoles = ['Super Admin', 'Billing Staff', 'Counselor'];
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: 'Access Denied: You are not authorized to edit provider bill charges or service lines.',
        code: 'BILLING_LEDGER_FORBIDDEN'
      });
    }
  }

  try {
    const existing = await prisma.bill.findUnique({
      where: { id },
      include: { serviceLines: true }
    });
    if (!existing) {
      return res.status(404).json({ error: 'Bill not found' });
    }

    if (isModifyingBillingData && req.user?.role === 'Counselor' && existing.providerId !== 'prov-counselor') {
      return res.status(403).json({
        error: 'Access Denied: Counselor role may only modify prov-counselor bill statements.',
        code: 'BILLING_LEDGER_PROVIDER_FORBIDDEN'
      });
    }

    if (isBillStatusFinalized(existing.status) && (Array.isArray(lineItems) || totalCharges !== undefined)) {
      return res.status(400).json({
        error: 'Cannot modify service lines or charges of a finalized bill statement.',
        code: 'BILL_FINALIZED'
      });
    }

    if (Array.isArray(lineItems)) {
      const existingById = new Map((existing.serviceLines || []).map(l => [l.id, l]));

      await prisma.$transaction(async (tx) => {
        for (const line of lineItems) {
          const existingLine = line.id ? existingById.get(line.id) : null;
          const lineUnits = Math.max(1, parseInt(line.units ?? existingLine?.units, 10) || 1);
          const lineCharge = Number(line.charge ?? existingLine?.charge ?? 0);
          if (!Number.isFinite(lineCharge) || lineCharge < 0) {
            const err = new Error('Charge must be a valid non-negative number.');
            err.statusCode = 400;
            err.code = 'INVALID_CHARGE';
            throw err;
          }

          const lineTotalCents = Math.round(lineCharge * lineUnits * 100);
          const insPay = Number(line.payments?.insurance ?? existingLine?.insurancePayment ?? 0) || 0;
          const patPay = Number(line.payments?.patient ?? existingLine?.patientPayment ?? 0) || 0;
          const othPay = Number(line.payments?.other ?? existingLine?.otherPayment ?? 0) || 0;
          const adj = Number(line.adjustments ?? existingLine?.adjustments ?? 0) || 0;
          const appliedCents = Math.round((insPay + patPay + othPay + adj) * 100);

          if (lineTotalCents < appliedCents) {
            const err = new Error(
              `Line total ($${(lineTotalCents / 100).toFixed(2)}) cannot be less than applied payments & adjustments ($${(appliedCents / 100).toFixed(2)}).`
            );
            err.statusCode = 400;
            err.code = 'CHARGE_BELOW_APPLIED_CREDITS';
            throw err;
          }

          const nextLineBalance = Number(((lineTotalCents - appliedCents) / 100).toFixed(2));
          const resolvedDos = line.dos || line.dateOfService || existingLine?.dos || existingLine?.dateOfService || new Date().toISOString().split('T')[0];
          const resolvedDiag = line.diagPointer ?? line.diagnosisPointer ?? existingLine?.diagPointer ?? existingLine?.diagnosisPointer ?? 'A';

          if (existingLine) {
            // Update in place so appointmentId, appointmentLineIndex, modifiers, and payments/adjustments are preserved
            await tx.serviceLine.update({
              where: { id: existingLine.id },
              data: {
                dos: resolvedDos,
                dateOfService: resolvedDos,
                cptCode: String(line.cptCode ?? existingLine.cptCode).trim().slice(0, 10),
                description: String(line.description ?? existingLine.description ?? '').trim().slice(0, 150),
                placeOfService: String(line.placeOfService ?? existingLine.placeOfService ?? '11').trim().slice(0, 10),
                modifier1: String(line.modifier1 ?? existingLine.modifier1 ?? '').trim().slice(0, 5),
                modifier2: String(line.modifier2 ?? existingLine.modifier2 ?? '').trim().slice(0, 5),
                modifier3: String(line.modifier3 ?? existingLine.modifier3 ?? '').trim().slice(0, 5),
                modifier4: String(line.modifier4 ?? existingLine.modifier4 ?? '').trim().slice(0, 5),
                diagPointer: String(resolvedDiag).trim().slice(0, 20),
                diagnosisPointer: String(resolvedDiag).trim().slice(0, 20),
                units: lineUnits,
                charge: Number(lineCharge.toFixed(2)),
                balance: nextLineBalance,
                lineBalance: nextLineBalance
              }
            });
          } else {
            await tx.serviceLine.create({
              data: {
                id: `line-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
                billId: id,
                dos: resolvedDos,
                dateOfService: resolvedDos,
                cptCode: String(line.cptCode || '99204').trim().slice(0, 10),
                description: String(line.description || 'Medical Modality Service').trim().slice(0, 150),
                placeOfService: String(line.placeOfService || '11').trim().slice(0, 10),
                modifier1: String(line.modifier1 || '').trim().slice(0, 5),
                modifier2: String(line.modifier2 || '').trim().slice(0, 5),
                modifier3: String(line.modifier3 || '').trim().slice(0, 5),
                modifier4: String(line.modifier4 || '').trim().slice(0, 5),
                diagPointer: String(resolvedDiag).trim().slice(0, 20),
                diagnosisPointer: String(resolvedDiag).trim().slice(0, 20),
                units: lineUnits,
                charge: Number(lineCharge.toFixed(2)),
                insurancePayment: insPay,
                patientPayment: patPay,
                otherPayment: othPay,
                adjustments: adj,
                balance: nextLineBalance,
                lineBalance: nextLineBalance
              }
            });
          }
        }
        await recalculateBillTotals(id, tx);
      });
    } else if (totalCharges !== undefined) {
      const targetTotal = Number(totalCharges);
      if (!Number.isFinite(targetTotal) || targetTotal < 0) {
        return res.status(400).json({ error: 'Total charges must be a valid non-negative number.', code: 'INVALID_CHARGE' });
      }

      const existingLines = existing.serviceLines || [];
      if (existingLines.length > 1) {
        return res.status(400).json({
          error: 'Multi-line statements require individual CPT line editing. Aggregate total overwrite is disabled to preserve CPT lines and appointment tracking.',
          code: 'MULTI_LINE_EDIT_REQUIRED'
        });
      }

      if (existingLines.length === 1) {
        const onlyLine = existingLines[0];
        const lineUnits = Math.max(1, parseInt(onlyLine.units, 10) || 1);
        const appliedCents = Math.round(
          ((Number(onlyLine.insurancePayment) || 0) +
            (Number(onlyLine.patientPayment) || 0) +
            (Number(onlyLine.otherPayment) || 0) +
            (Number(onlyLine.adjustments) || 0)) * 100
        );
        const targetTotalCents = Math.round(targetTotal * 100);
        if (targetTotalCents < appliedCents) {
          return res.status(400).json({
            error: `Updated charge ($${(targetTotalCents / 100).toFixed(2)}) cannot be less than applied payments and adjustments ($${(appliedCents / 100).toFixed(2)}).`,
            code: 'CHARGE_BELOW_APPLIED_CREDITS'
          });
        }
        const unitCharge = Number((targetTotalCents / 100 / lineUnits).toFixed(2));
        const recomputedTotalCents = Math.round(unitCharge * lineUnits * 100);
        const nextLineBalance = Number((Math.max(0, recomputedTotalCents - appliedCents) / 100).toFixed(2));

        await prisma.serviceLine.update({
          where: { id: onlyLine.id },
          data: {
            charge: unitCharge,
            balance: nextLineBalance,
            lineBalance: nextLineBalance
          }
        });
      }
      await recalculateBillTotals(id);
    } else {
      await recalculateBillTotals(id);
    }

    if (status || req.body.cmsSignatures !== undefined) {
      const dataToUpdate = {};
      if (status) dataToUpdate.status = status;
      if (req.body.cmsSignatures !== undefined) {
        dataToUpdate.cmsSignatures = req.body.cmsSignatures === null
          ? null
          : (typeof req.body.cmsSignatures === 'string'
            ? req.body.cmsSignatures
            : JSON.stringify(req.body.cmsSignatures));
      }

      await prisma.bill.update({
        where: { id },
        data: dataToUpdate
      });
    }

    const updatedBill = await prisma.bill.findUnique({
      where: { id },
      include: {
        provider: true,
        case: { include: { patient: true } },
        serviceLines: true
      }
    });

    return res.status(200).json(formatBill(updatedBill));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('Error updating bill charges:', error);
    return res.status(500).json({ error: 'Failed to update bill charges.' });
  }
};

/**
 * GET /api/billing/counseling-visits/:patientId
 * Get recorded counseling visits for a patient with billing and clinical note status
 */
export const getCounselingVisitsForPatient = async (req, res) => {
  const { patientId } = req.params;
  const { caseId } = req.query;

  try {
    // 1. Resolve patient
    const patient = await prisma.patient.findFirst({
      where: {
        OR: [{ id: patientId }, { patientId: patientId }]
      },
      include: {
        cases: true
      }
    });

    if (!patient) {
      return res.status(200).json({
        patientId,
        caseId: caseId || null,
        patientName: '',
        totalRecorded: 0,
        completedCount: 0,
        uncompletedCount: 0,
        billedCount: 0,
        billableCount: 0,
        visits: [],
        counselorBill: null
      });
    }

    const resolvedPatientId = patient.id;
    const patientIds = [resolvedPatientId];
    if (patient.patientId && patient.patientId !== resolvedPatientId) {
      patientIds.push(patient.patientId);
    }
    const patientCaseIds = (patient.cases || []).map(c => c.id).filter(Boolean);
    const patientCaseNumbers = (patient.cases || []).map(c => c.caseId).filter(Boolean);

    const targetCase = caseId
      ? patient.cases.find(c => c.id === caseId || c.caseId === caseId) || patient.cases[0]
      : patient.cases[0];

    // 2. Find counseling appointments/visits for this patient
    const visits = await prisma.appointment.findMany({
      where: {
        OR: [
          { patientId: { in: patientIds } },
          ...(patientCaseIds.length > 0 ? [{ caseId: { in: patientCaseIds } }] : []),
          ...(patientCaseNumbers.length > 0 ? [{ caseId: { in: patientCaseNumbers } }] : [])
        ],
        AND: [
          {
            OR: [
              { providerId: 'prov-counselor' },
              { appointmentType: { contains: 'Psychotherapy' } },
              { appointmentType: { contains: 'Counseling' } },
              { cptCode: { in: ['90791', '90834', '90837', '90832', '90847', '90853'] } }
            ]
          }
        ]
      },
      orderBy: { date: 'asc' }
    });

    // 3. Find clinical notes for this patient and prov-counselor
    const notes = await prisma.clinicalNote.findMany({
      where: {
        OR: [
          { patientId: { in: patientIds } },
          ...(patientCaseIds.length > 0 ? [{ caseId: { in: patientCaseIds } }] : []),
          ...(patientCaseNumbers.length > 0 ? [{ caseId: { in: patientCaseNumbers } }] : [])
        ],
        AND: [
          {
            OR: [
              { providerId: 'prov-counselor' },
              { noteType: { contains: 'COUNSEL' } }
            ]
          }
        ]
      }
    });

    // 4. Find existing counselor bills for this case/patient
    const caseIdFilter = targetCase ? targetCase.id : undefined;
    const counselorBills = await prisma.bill.findMany({
      where: {
        providerId: 'prov-counselor',
        ...(caseIdFilter ? { caseId: caseIdFilter } : { case: { patientId: resolvedPatientId } })
      },
      include: {
        serviceLines: true
      }
    });

    // Build map of billed visit IDs across bills
    const billedMap = new Map();
    counselorBills.forEach(b => {
      (b.serviceLines || []).forEach(l => {
        visits.forEach(v => {
          if (l.id.includes(v.id) || (l.dos === v.date && l.cptCode === v.cptCode && !billedMap.has(v.id))) {
            billedMap.set(v.id, {
              billId: b.id,
              invoiceNumber: b.invoiceNumber,
              serviceLineId: l.id,
              statementNumber: b.statementNumber
            });
          }
        });
      });
    });

    // Map each visit with clear flags
    let completedCount = 0;
    let uncompletedCount = 0;
    let billedCount = 0;
    let billableCount = 0;

    const formattedVisits = visits.map((v, index) => {
      const isCompleted = v.status === 'COMPLETED' || v.status === 'Completed';
      if (isCompleted) completedCount++;
      else uncompletedCount++;

      const billingInfo = billedMap.get(v.id) || null;
      const isBilled = !!billingInfo;
      if (isBilled) billedCount++;

      // Billable: Completed AND not yet billed
      const isEligible = isCompleted;
      if (isEligible && !isBilled) billableCount++;

      // Match clinical note
      const matchingNote = notes.find(n => {
        const parsedContent = typeof n.content === 'string' ? (() => { try { return JSON.parse(n.content); } catch (e) { return {}; } })() : (n.content || {});
        return parsedContent.appointmentId === v.id ||
          n.appointmentId === v.id ||
          (n.title && n.title.includes(v.id)) ||
          (n.date === v.date && (parsedContent.cptCode === v.cptCode || n.title?.includes(v.cptCode)));
      });

      let fee = 180.00;
      if (v.cptCode === '90791') fee = 350.00;
      else if (v.cptCode === '90837') fee = 240.00;
      else if (v.cptCode === '90832') fee = 120.00;
      else if (v.cptCode === '90847') fee = 220.00;

      return {
        id: v.id,
        sessionNumber: index + 1,
        date: v.date,
        startTime: v.startTime,
        endTime: v.endTime,
        status: v.status,
        cptCode: v.cptCode || '90834',
        appointmentType: v.appointmentType || 'Individual Psychotherapy',
        reasonForVisit: v.reasonForVisit || '',
        fee,
        isCompleted,
        isEligibleForBilling: isEligible,
        isBilled,
        billingInfo,
        hasNote: !!matchingNote,
        noteId: matchingNote?.id || null,
        noteStatus: matchingNote?.status || null,
        noteTitle: matchingNote?.title || null
      };
    });

    const primaryCounselorBill = counselorBills[0] ? formatBill(counselorBills[0]) : null;

    return res.status(200).json({
      patientId: resolvedPatientId,
      caseId: targetCase ? targetCase.id : null,
      patientName: `${patient.firstName} ${patient.lastName}`.trim(),
      totalRecorded: visits.length,
      completedCount,
      uncompletedCount,
      billedCount,
      billableCount,
      visits: formattedVisits,
      counselorBill: primaryCounselorBill
    });
  } catch (error) {
    console.error('Error fetching counseling visits:', error);
    return res.status(500).json({ error: 'Failed to fetch counseling visits.' });
  }
};

/**
 * POST /api/billing/counseling-visits
 * Manually record a new counseling visit for a patient
 */
export const recordCounselingVisit = async (req, res) => {
  const data = req.body;

  if (!data.patientId || !data.date) {
    return res.status(400).json({ error: 'patientId and date are required.' });
  }

  try {
    const patient = await prisma.patient.findFirst({
      where: {
        OR: [{ id: data.patientId }, { patientId: data.patientId }]
      },
      include: { cases: true }
    });

    if (!patient) {
      return res.status(404).json({ error: 'Patient not found' });
    }

    let targetCaseId = data.caseId;
    if (!targetCaseId && patient.cases?.length > 0) {
      targetCaseId = patient.cases[0].id;
    }

    const cpt = data.cptCode || '90834';
    let aptType = 'Individual Psychotherapy (45 Min)';
    if (cpt === '90791') aptType = 'Psychiatric Diagnostic Evaluation (Intake)';
    else if (cpt === '90837') aptType = 'Individual Psychotherapy (60 Min)';
    else if (cpt === '90832') aptType = 'Individual Psychotherapy (30 Min)';
    else if (cpt === '90847') aptType = 'Family Psychotherapy (50 Min)';

    // Prevent duplicate visit for same patient, date and cpt
    const existingVisit = await prisma.appointment.findFirst({
      where: {
        patientId: patient.id,
        providerId: 'prov-counselor',
        date: data.date,
        cptCode: cpt
      }
    });

    if (existingVisit) {
      return res.status(200).json({
        success: true,
        message: 'Counseling visit already recorded for this date and service code.',
        visit: existingVisit
      });
    }

    const generatedId = `apt-coun-${Date.now()}`;
    const newVisit = await prisma.appointment.create({
      data: {
        id: generatedId,
        patientId: patient.id,
        caseId: targetCaseId,
        providerId: 'prov-counselor',
        date: data.date,
        startTime: data.startTime || '10:00 AM',
        endTime: data.endTime || '10:45 AM',
        status: data.status || 'COMPLETED',
        appointmentType: data.appointmentType || aptType,
        cptCode: cpt,
        bookingChannel: 'Counseling Staff Entry',
        reasonForVisit: data.reasonForVisit || 'Accident-related trauma & psychotherapy counseling',
        location: data.location || 'Counseling Suite 104'
      }
    });

    return res.status(201).json({
      success: true,
      message: 'Counseling visit recorded successfully.',
      visit: newVisit
    });
  } catch (error) {
    console.error('Error recording counseling visit:', error);
    return res.status(500).json({ error: 'Failed to record counseling visit.' });
  }
};

/**
 * POST /api/billing/counseling-visits/sync-bill
 * Manually select which eligible completed counseling visits are included in the bill statement
 */
export const syncCounselingBill = async (req, res) => {
  const { patientId, caseId, billId, selectedVisitIds } = req.body;

  if (!Array.isArray(selectedVisitIds)) {
    return res.status(400).json({ error: 'selectedVisitIds must be an array of visit IDs.' });
  }

  try {
    // 1. Resolve patient and case
    const patient = await prisma.patient.findFirst({
      where: {
        OR: [{ id: patientId }, { patientId: patientId }]
      },
      include: { cases: true }
    });

    if (!patient) {
      return res.status(404).json({ error: 'Patient not found' });
    }

    const targetCase = caseId
      ? patient.cases.find(c => c.id === caseId || c.caseId === caseId) || patient.cases[0]
      : patient.cases[0];

    if (!targetCase) {
      return res.status(400).json({ error: 'No active case found for this patient.' });
    }

    // 2. Fetch the visits to be billed
    const patientIds = [patient.id];
    if (patient.patientId && patient.patientId !== patient.id) {
      patientIds.push(patient.patientId);
    }
    const patientCaseIds = (patient.cases || []).map(c => c.id).filter(Boolean);
    const patientCaseNumbers = (patient.cases || []).map(c => c.caseId).filter(Boolean);

    const visits = await prisma.appointment.findMany({
      where: {
        id: { in: selectedVisitIds },
        OR: [
          { patientId: { in: patientIds } },
          ...(patientCaseIds.length > 0 ? [{ caseId: { in: patientCaseIds } }] : []),
          ...(patientCaseNumbers.length > 0 ? [{ caseId: { in: patientCaseNumbers } }] : [])
        ]
      }
    });

    // 3. Validation: ONLY COMPLETED visits can be billed
    const ineligibles = visits.filter(v => v.status !== 'COMPLETED' && v.status !== 'Completed');
    if (ineligibles.length > 0) {
      return res.status(400).json({
        error: `Cannot bill uncompleted visits. Visit IDs [${ineligibles.map(v => v.id).join(', ')}] are not marked COMPLETED.`
      });
    }

    // 4. Resolve or create Counselor Bill
    let targetBill = null;
    if (billId) {
      targetBill = await prisma.bill.findUnique({
        where: { id: billId },
        include: { serviceLines: true }
      });
    }

    if (!targetBill) {
      targetBill = await prisma.bill.findFirst({
        where: {
          caseId: targetCase.id,
          providerId: 'prov-counselor'
        },
        include: { serviceLines: true }
      });
    }

    if (!targetBill) {
      const cleanCaseSuffix = (targetCase.id || 'case').replace(/[^a-zA-Z0-9]/g, '').slice(-6);
      const generatedBillId = `bill-counselor-${targetCase.id}`;
      const randNum = Math.floor(1000 + Math.random() * 9000);

      targetBill = await prisma.bill.create({
        data: {
          id: generatedBillId,
          caseId: targetCase.id,
          providerId: 'prov-counselor',
          invoiceNumber: `INV-COUNSELOR-${cleanCaseSuffix}-${randNum}`,
          statementNumber: `${randNum}-C`,
          statementDate: new Date().toISOString().split('T')[0],
          billToName: targetCase.attorneyName || targetCase.lawFirm || 'OJ LAW FIRM & ASSOCIATES',
          billToAddress: targetCase.attorneyAddress || targetCase.lawFirmAddress || '11711 Bedford St. Suite 01, Houston TX 77031',
          status: 'ISSUED',
          totals: { totalCharges: 0, totalPayments: 0, totalAdjustments: 0, balanceDue: 0 },
          aging: { current: 0, past30: 0, past60: 0, past90: 0 }
        },
        include: { serviceLines: true }
      });
    }

    // 5. Synchronize Service Lines for this bill
    const existingLines = targetBill.serviceLines || [];
    const selectedSet = new Set(selectedVisitIds);

    for (const line of existingLines) {
      const matchedVisit = visits.find(v => {
        const cleanVid = v.id.replace(/[^a-zA-Z0-9]/g, '').slice(-14);
        return line.id.includes(cleanVid) || (line.dos === v.date && line.cptCode === v.cptCode);
      });
      if (!matchedVisit || !selectedSet.has(matchedVisit.id)) {
        await prisma.serviceLine.delete({ where: { id: line.id } });
      }
    }

    // Add service lines for selected visits
    const refreshedLines = await prisma.serviceLine.findMany({ where: { billId: targetBill.id } });

    for (const v of visits) {
      const cleanVid = v.id.replace(/[^a-zA-Z0-9]/g, '').slice(-14);
      const alreadyHasLine = refreshedLines.some(l => l.id.includes(cleanVid) || (l.dos === v.date && l.cptCode === v.cptCode));
      if (!alreadyHasLine) {
        const cpt = v.cptCode || '90834';
        let charge = 180.00;
        let desc = 'Psychotherapy, 45 minutes';
        if (cpt === '90791') { charge = 350.00; desc = 'Psychiatric Diagnostic Evaluation (Intake)'; }
        else if (cpt === '90837') { charge = 240.00; desc = 'Psychotherapy with patient, 60 minutes'; }
        else if (cpt === '90832') { charge = 120.00; desc = 'Psychotherapy with patient, 30 minutes'; }
        else if (cpt === '90847') { charge = 220.00; desc = 'Family Psychotherapy with patient (50 minutes)'; }
        else if (cpt === '90853') { charge = 95.00; desc = 'Group Psychotherapy'; }

        const shortLineId = `sc-${cleanVid}-${Math.floor(1000 + Math.random() * 9000)}`;

        await prisma.serviceLine.create({
          data: {
            id: shortLineId,
            billId: targetBill.id,
            dos: v.date || new Date().toISOString().split('T')[0],
            dateOfService: v.date || new Date().toISOString().split('T')[0],
            placeOfService: '11',
            cptCode: cpt,
            description: desc,
            units: 1,
            charge: charge,
            insurancePayment: 0,
            patientPayment: 0,
            otherPayment: 0,
            adjustments: 0,
            balance: charge,
            lineBalance: charge
          }
        });
      }
    }

    // 6. Recalculate bill totals and aging
    await recalculateBillTotals(targetBill.id);

    // 7. Return refreshed bill
    const updatedBill = await prisma.bill.findUnique({
      where: { id: targetBill.id },
      include: {
        serviceLines: true,
        provider: true,
        case: { include: { patient: true } }
      }
    });

    return res.status(200).json({
      success: true,
      message: `Successfully synchronized ${selectedVisitIds.length} counseling visit(s) into billing statement.`,
      bill: formatBill(updatedBill),
      billedVisitCount: selectedVisitIds.length
    });
  } catch (error) {
    console.error('Error syncing counseling bill:', error);
    return res.status(500).json({ error: 'Failed to sync counseling bill.' });
  }
};

/**
 * DELETE /api/billing/counseling-visits/service-line/:lineId
 * Remove a specific counseling visit service line from a draft bill and recalculate
 */
export const removeCounselingVisitFromBill = async (req, res) => {
  const { lineId } = req.params;

  try {
    const line = await prisma.serviceLine.findUnique({
      where: { id: lineId }
    });

    if (!line) {
      return res.status(404).json({ error: 'Service line not found' });
    }

    const billId = line.billId;
    await prisma.serviceLine.delete({ where: { id: lineId } });
    await recalculateBillTotals(billId);

    const updatedBill = await prisma.bill.findUnique({
      where: { id: billId },
      include: {
        serviceLines: true,
        provider: true,
        case: { include: { patient: true } }
      }
    });

    return res.status(200).json({
      success: true,
      message: 'Service line removed and bill recalculated.',
      bill: formatBill(updatedBill)
    });
  } catch (error) {
    console.error('Error removing counseling service line:', error);
    return res.status(500).json({ error: 'Failed to remove counseling service line.' });
  }
};

/**
 * DELETE /api/billing/bills/:id
 * Delete a bill statement and its service lines cleanly
 */
export const deleteBill = async (req, res) => {
  const { id } = req.params;
  try {
    const existing = await prisma.bill.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Bill not found' });
    }

    await prisma.$transaction([
      prisma.serviceLine.deleteMany({ where: { billId: id } }),
      prisma.bill.delete({ where: { id } })
    ]);

    return res.status(200).json({ success: true, message: 'Bill statement deleted successfully.' });
  } catch (error) {
    console.error('Error deleting bill:', error);
    return res.status(500).json({ error: 'Failed to delete bill.' });
  }
};

/**
 * PUT /v1/billing/bills/:id/service-lines/:lineId
 * Edit an individual CPT service line on an open bill while preserving other lines,
 * appointmentId/appointmentLineIndex, modifiers, DOS, units, payments, and adjustments.
 */
export const updateServiceLine = async (req, res) => {
  const { id, lineId } = req.params;
  const {
    dos,
    dateOfService,
    cptCode,
    description,
    placeOfService,
    modifier1,
    modifier2,
    modifier3,
    modifier4,
    diagPointer,
    diagnosisPointer,
    units,
    charge
  } = req.body;

  try {
    const updatedBill = await prisma.$transaction(async (tx) => {
      const bill = await tx.bill.findUnique({ where: { id } });
      if (!bill) {
        const err = new Error('Bill statement not found');
        err.statusCode = 404;
        err.code = 'BILL_NOT_FOUND';
        throw err;
      }

      if (req.user?.role === 'Counselor' && bill.providerId !== 'prov-counselor') {
        const err = new Error('Access Denied: Counselor role may only modify prov-counselor bill statements.');
        err.statusCode = 403;
        err.code = 'BILLING_LEDGER_PROVIDER_FORBIDDEN';
        throw err;
      }

      if (isBillStatusFinalized(bill.status)) {
        const err = new Error('Cannot modify CPT lines on a finalized/locked bill statement.');
        err.statusCode = 400;
        err.code = 'BILL_FINALIZED';
        throw err;
      }

      const line = await tx.serviceLine.findUnique({ where: { id: lineId } });
      if (!line || line.billId !== id) {
        const err = new Error('Service line not found on this bill statement');
        err.statusCode = 404;
        err.code = 'SERVICE_LINE_NOT_FOUND';
        throw err;
      }

      let nextUnits = Math.max(1, parseInt(line.units, 10) || 1);
      if (units !== undefined && units !== null && units !== '') {
        const parsedUnits = parseInt(units, 10);
        if (!Number.isFinite(parsedUnits) || parsedUnits < 1 || String(units).trim() === '0') {
          const err = new Error('Units must be an integer greater than or equal to 1.');
          err.statusCode = 400;
          err.code = 'INVALID_UNITS';
          throw err;
        }
        nextUnits = parsedUnits;
      }

      let nextCharge = Number(line.charge) || 0;
      if (charge !== undefined && charge !== null && charge !== '') {
        const parsedCharge = typeof charge === 'number' ? charge : parseNumericFee(charge);
        if (!Number.isFinite(parsedCharge) || parsedCharge < 0 || Number(charge) < 0) {
          const err = new Error('Unit charge must be a valid non-negative amount.');
          err.statusCode = 400;
          err.code = 'INVALID_CHARGE';
          throw err;
        }
        nextCharge = Number(parsedCharge.toFixed(2));
      }

      const lineTotalCents = Math.round(nextCharge * nextUnits * 100);
      const appliedCreditsCents = Math.round(
        ((Number(line.insurancePayment) || 0) +
          (Number(line.patientPayment) || 0) +
          (Number(line.otherPayment) || 0) +
          (Number(line.adjustments) || 0)) * 100
      );

      if (lineTotalCents < appliedCreditsCents) {
        const err = new Error(
          `Edited line total ($${(lineTotalCents / 100).toFixed(2)}) cannot be less than already applied payments and adjustments ($${(appliedCreditsCents / 100).toFixed(2)}).`
        );
        err.statusCode = 400;
        err.code = 'CHARGE_BELOW_APPLIED_CREDITS';
        throw err;
      }

      const nextLineBalance = Number((Math.max(0, lineTotalCents - appliedCreditsCents) / 100).toFixed(2));
      const resolvedDos = (dos !== undefined ? dos : dateOfService !== undefined ? dateOfService : (line.dos || line.dateOfService || '')).toString().trim();
      const resolvedCpt = cptCode !== undefined ? String(cptCode).trim().slice(0, 10) : line.cptCode;
      if (!resolvedCpt) {
        const err = new Error('CPT code cannot be empty.');
        err.statusCode = 400;
        err.code = 'INVALID_CPT_CODE';
        throw err;
      }

      const resolvedDiag = (diagPointer !== undefined ? diagPointer : diagnosisPointer !== undefined ? diagnosisPointer : (line.diagPointer || line.diagnosisPointer || 'A')).toString().trim().slice(0, 20) || 'A';

      await tx.serviceLine.update({
        where: { id: lineId },
        data: {
          dos: resolvedDos || line.dos,
          dateOfService: resolvedDos || line.dateOfService || line.dos,
          cptCode: resolvedCpt,
          description: description !== undefined ? String(description).trim().slice(0, 150) : line.description,
          placeOfService: placeOfService !== undefined ? String(placeOfService).trim().slice(0, 10) || '11' : line.placeOfService,
          modifier1: modifier1 !== undefined ? String(modifier1).trim().slice(0, 5) : (line.modifier1 || ''),
          modifier2: modifier2 !== undefined ? String(modifier2).trim().slice(0, 5) : (line.modifier2 || ''),
          modifier3: modifier3 !== undefined ? String(modifier3).trim().slice(0, 5) : (line.modifier3 || ''),
          modifier4: modifier4 !== undefined ? String(modifier4).trim().slice(0, 5) : (line.modifier4 || ''),
          diagPointer: resolvedDiag,
          diagnosisPointer: resolvedDiag,
          units: nextUnits,
          charge: nextCharge,
          balance: nextLineBalance,
          lineBalance: nextLineBalance
          // Note: appointmentId, appointmentLineIndex, insurancePayment, patientPayment, otherPayment, adjustments intentionally preserved
        }
      });

      await recalculateBillTotals(id, tx);

      return tx.bill.findUnique({
        where: { id },
        include: {
          serviceLines: true,
          provider: true,
          case: { include: { patient: true } }
        }
      });
    });

    return res.status(200).json(formatBill(updatedBill));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('Error updating service line:', error);
    return res.status(500).json({ error: 'Failed to update service line' });
  }
};

/**
 * DELETE /v1/billing/bills/:id/service-lines/:lineId
 * Delete an itemized CPT service line from an editable/draft bill and recalculate totals
 */
export const deleteServiceLine = async (req, res) => {
  const { id, lineId } = req.params;

  try {
    const bill = await prisma.bill.findUnique({
      where: { id }
    });

    if (!bill) {
      return res.status(404).json({ error: 'Bill statement not found' });
    }

    if (bill.status === 'FINALIZED' || bill.status === 'FINALISED' || bill.status === 'FINALISED_DEMO') {
      return res.status(400).json({ error: 'Cannot remove CPT lines from a finalized/locked bill.' });
    }

    const line = await prisma.serviceLine.findUnique({
      where: { id: lineId }
    });

    if (!line || line.billId !== id) {
      return res.status(404).json({ error: 'Service line not found on this bill statement' });
    }

    await prisma.serviceLine.delete({
      where: { id: lineId }
    });

    await recalculateBillTotals(id);

    const updatedBill = await prisma.bill.findUnique({
      where: { id },
      include: {
        serviceLines: true,
        provider: true,
        case: { include: { patient: true } }
      }
    });

    return res.status(200).json(formatBill(updatedBill));
  } catch (error) {
    console.error('Error deleting service line:', error);
    return res.status(500).json({ error: 'Failed to delete service line' });
  }
};

/**
 * GET /api/billing/performed-services
 * Retrieve recorded patient services from the database with Patient, Provider, CPT, and DOS
 */
export const getPerformedServices = async (req, res) => {
  try {
    const { patientId, providerId, status } = req.query;

    const where = {};
    if (patientId) where.patientId = patientId;
    if (providerId) where.providerId = providerId;
    if (status) where.status = status;

    const appointments = await prisma.appointment.findMany({
      where,
      include: {
        patient: { select: { id: true, patientId: true, firstName: true, lastName: true, phone: true } },
        provider: { select: { id: true, name: true, serviceCategory: true } },
        case: { select: { id: true, caseId: true } }
      },
      orderBy: { date: 'desc' }
    });

    // Also get all CPT codes for rate fallback
    const allCpts = await prisma.cptCode.findMany().catch(() => []);
    const cptFeeMap = {};
    allCpts.forEach(c => {
      const cleanFee = parseFloat(String(c.fee || '').replace(/[^0-9.]/g, '')) || 0;
      cptFeeMap[c.code] = { fee: cleanFee, description: c.description };
    });

    const feeSchedule = {
      '90791': 350.00,
      '90834': 180.00,
      '90837': 240.00,
      '90832': 120.00,
      '90847': 220.00,
      '90853': 95.00,
      '99204': 1214.00,
      '97039': 2000.00,
      '0101T': 1000.00,
      '20552': 450.00,
      '97124': 150.00
    };

    const performed = appointments.map(apt => {
      const cpt = apt.cptCode || '90834';
      const catalog = cptFeeMap[cpt];
      const rate = catalog?.fee || feeSchedule[cpt] || 180.00;
      const units = 1;
      const totalCharge = units * rate;
      const patientName = apt.patient ? `${apt.patient.firstName || ''} ${apt.patient.lastName || ''}`.trim() : 'Patient';

      return {
        id: apt.id,
        appointmentId: apt.id,
        patientId: apt.patientId,
        patientName,
        caseId: apt.caseId || apt.case?.caseId || '',
        providerId: apt.providerId,
        providerName: apt.provider?.name || apt.providerId,
        dos: apt.date || '',
        dateOfService: apt.date || '',
        cptCode: cpt,
        description: apt.appointmentType || catalog?.description || apt.reasonForVisit || 'Patient Care Service',
        units,
        rate,
        totalCharge,
        status: apt.status || 'COMPLETED',
        location: apt.location || 'Main Clinic',
        startTime: apt.startTime || '',
        endTime: apt.endTime || '',
        createdAt: apt.createdAt
      };
    });

    return res.status(200).json({
      success: true,
      count: performed.length,
      services: performed
    });
  } catch (error) {
    console.error('Error fetching performed services:', error);
    return res.status(500).json({ error: 'Failed to fetch performed services.' });
  }
};

/**
 * POST /api/billing/performed-services
 * Record a new performed patient service
 */
export const recordPerformedService = async (req, res) => {
  const data = req.body;
  const { patientId, providerId, appointmentId, caseId, dos, cptCode, description, units, rate, totalCharge, status } = data;

  if (!patientId || !providerId || !dos || !cptCode) {
    return res.status(400).json({ error: 'patientId, providerId, dos, and cptCode are required.' });
  }

  try {
    const patient = await prisma.patient.findFirst({
      where: { OR: [{ id: patientId }, { patientId }] },
      include: { cases: true }
    });

    if (!patient) {
      return res.status(404).json({ error: 'Patient not found' });
    }

    let targetCaseId = caseId;
    if (!targetCaseId && patient.cases?.length > 0) {
      targetCaseId = patient.cases[0].id;
    }

    const serviceStatus = status || 'COMPLETED';
    let appointment;

    if (appointmentId) {
      // Update existing appointment
      appointment = await prisma.appointment.update({
        where: { id: appointmentId },
        data: {
          date: dos,
          cptCode,
          status: serviceStatus,
          appointmentType: description || undefined,
          caseId: targetCaseId || undefined
        },
        include: { patient: true, provider: true }
      });
    } else {
      // Create new appointment for this service
      const generatedAptId = `apt-svc-${Date.now()}`;
      appointment = await prisma.appointment.create({
        data: {
          id: generatedAptId,
          patientId: patient.id,
          caseId: targetCaseId,
          providerId,
          date: dos,
          startTime: '10:00 AM',
          endTime: '10:45 AM',
          status: serviceStatus,
          appointmentType: description || 'Clinical Service',
          cptCode,
          bookingChannel: 'Services Management Entry',
          reasonForVisit: description || 'Patient performed service',
          location: 'Suite 104'
        },
        include: { patient: true, provider: true }
      });
    }

    const calculatedRate = parseFloat(rate) || 180.00;
    const calculatedUnits = parseInt(units) || 1;
    const finalCharge = parseFloat(totalCharge) || (calculatedRate * calculatedUnits);

    return res.status(201).json({
      success: true,
      message: 'Service recorded successfully in database.',
      service: {
        id: appointment.id,
        appointmentId: appointment.id,
        patientId: patient.id,
        patientName: `${patient.firstName} ${patient.lastName}`.trim(),
        caseId: targetCaseId,
        providerId,
        providerName: appointment.provider?.name || providerId,
        dos,
        cptCode,
        description: description || appointment.appointmentType,
        units: calculatedUnits,
        rate: calculatedRate,
        totalCharge: finalCharge,
        status: serviceStatus
      }
    });
  } catch (error) {
    console.error('Error recording performed service:', error);
    return res.status(500).json({ error: 'Failed to record service in database.' });
  }
};

/**
 * PUT /api/billing/performed-services/:id
 */
export const updatePerformedService = async (req, res) => {
  const { id } = req.params;
  const data = req.body;

  try {
    const existing = await prisma.appointment.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Service record not found' });
    }

    const updated = await prisma.appointment.update({
      where: { id },
      data: {
        date: data.dos || data.date || existing.date,
        cptCode: data.cptCode || existing.cptCode,
        status: data.status || existing.status,
        appointmentType: data.description || existing.appointmentType,
        providerId: data.providerId || existing.providerId,
        caseId: data.caseId || existing.caseId
      },
      include: { patient: true, provider: true }
    });

    return res.status(200).json({
      success: true,
      message: 'Service record updated successfully.',
      service: {
        id: updated.id,
        appointmentId: updated.id,
        patientId: updated.patientId,
        patientName: updated.patient ? `${updated.patient.firstName} ${updated.patient.lastName}`.trim() : '',
        providerId: updated.providerId,
        providerName: updated.provider?.name || updated.providerId,
        dos: updated.date,
        cptCode: updated.cptCode,
        description: updated.appointmentType,
        units: data.units || 1,
        rate: data.rate || 180,
        totalCharge: data.totalCharge || (data.rate || 180),
        status: updated.status
      }
    });
  } catch (error) {
    console.error('Error updating performed service:', error);
    return res.status(500).json({ error: 'Failed to update service record.' });
  }
};

/**
 * DELETE /api/billing/performed-services/:id
 */
export const deletePerformedService = async (req, res) => {
  const { id } = req.params;

  try {
    const existing = await prisma.appointment.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Service record not found' });
    }

    await prisma.appointment.delete({ where: { id } });

    return res.status(200).json({
      success: true,
      message: 'Service record removed successfully.'
    });
  } catch (error) {
    console.error('Error deleting performed service:', error);
    return res.status(500).json({ error: 'Failed to delete service record.' });
  }
};

/**
 * GET /v1/billing/case-appointments?caseId=...&providerId=...
 * Retrieve appointments for a clinical case & strictly classify billing eligibility.
 */
export const getCaseAppointmentsForBilling = async (req, res) => {
  const { caseId, providerId } = req.query;

  if (!caseId) {
    return res.status(400).json({ error: 'caseId query parameter is required.' });
  }

  const effectiveProviderId = req.user?.role === 'Counselor' ? 'prov-counselor' : (providerId || null);

  try {
    const targetCase = await prisma.case.findFirst({
      where: {
        OR: [{ id: caseId }, { caseId }]
      },
      include: { patient: true }
    });

    if (!targetCase) {
      return res.status(404).json({ error: `Clinical case '${caseId}' not found.` });
    }

    const [appointments, caseBills, allProviders, cptCodes, modalities] = await Promise.all([
      prisma.appointment.findMany({
        where: {
          OR: [
            { caseId: targetCase.id },
            ...(targetCase.caseId ? [{ caseId: targetCase.caseId }] : [])
          ]
        },
        include: {
          patient: { select: { id: true, firstName: true, lastName: true } },
          provider: { select: { id: true, name: true, defaultPlaceOfService: true, availableServices: true, providerServices: true } }
        },
        orderBy: [{ date: 'desc' }, { startTime: 'asc' }]
      }),
      prisma.bill.findMany({
        where: { caseId: targetCase.id },
        include: { serviceLines: true, provider: true }
      }),
      prisma.provider.findMany(),
      prisma.cptCode.findMany().catch(() => []),
      prisma.serviceModality.findMany().catch(() => [])
    ]);

    const cptCodeMap = {};
    cptCodes.forEach(c => {
      if (c.code) cptCodeMap[String(c.code).trim()] = c;
    });

    const providerMap = {};
    allProviders.forEach(p => { providerMap[p.id] = p; });

    const existingCaseServiceLines = [];
    caseBills.forEach(b => {
      (b.serviceLines || []).forEach(l => {
        existingCaseServiceLines.push({
          ...l,
          billId: b.id,
          statementNumber: b.statementNumber
        });
      });
    });

    const linkedLinesOutsideCase = [];

    const allKnownBilledLines = [
      ...existingCaseServiceLines,
      ...linkedLinesOutsideCase.map(l => ({
        ...l,
        billId: l.billId,
        statementNumber: l.bill?.statementNumber || null
      }))
    ];

    const formattedAppointments = appointments
      .filter(a => !(req.user?.role === 'Counselor' && a.providerId !== 'prov-counselor'))
      .map(a => {
        const aptProvider = providerMap[a.providerId] || a.provider || null;
        const { lines, totalCharge, cleanReason } = extractAppointmentServiceLines(a, aptProvider, cptCodeMap, modalities);
        const eligibility = evaluateAppointmentBillingEligibility({
          appointment: a,
          targetCase,
          selectedProviderId: effectiveProviderId || a.providerId,
          extractedLines: lines,
          existingCaseServiceLines: allKnownBilledLines
        });

        return {
          id: a.id,
          patientId: a.patientId,
          patientName: a.patient ? `${a.patient.firstName} ${a.patient.lastName}`.trim() : '',
          caseId: a.caseId,
          providerId: a.providerId,
          providerName: aptProvider?.name || a.providerId,
          date: a.date,
          startTime: a.startTime,
          endTime: a.endTime,
          status: a.status,
          appointmentType: a.appointmentType || '',
          cptCode: a.cptCode || '',
          cleanReason,
          serviceLines: eligibility.enrichedLines || lines,
          calculatedTotalCharge: eligibility.remainingLinesCount > 0 ? eligibility.remainingTotalCharge : totalCharge,
          fullAppointmentTotalCharge: totalCharge,
          ...eligibility
        };
      });

    const selectedProvObj = effectiveProviderId ? providerMap[effectiveProviderId] : null;
    const providerReference = selectedProvObj
      ? {
        providerId: selectedProvObj.id,
        providerName: selectedProvObj.name,
        ...resolveProviderReferenceCharge(selectedProvObj, modalities)
      }
      : null;

    const providerBills = effectiveProviderId
      ? [...caseBills]
        .filter(b => b.providerId === effectiveProviderId)
        .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0))
      : [];

    const openProvBill = providerBills.find(b => !isBillStatusFinalized(b.status)) || null;
    const finalizedProvBills = providerBills.filter(b => isBillStatusFinalized(b.status));

    let existingBillSummary = null;
    if (openProvBill) {
      const formattedExisting = formatBill(openProvBill);
      existingBillSummary = {
        id: openProvBill.id,
        statementNumber: openProvBill.statementNumber || '',
        status: openProvBill.status,
        isFinalized: false,
        existingLinesCount: (openProvBill.serviceLines || []).length,
        existingTotalCharges: Number(formattedExisting?.totals?.totalCharges || 0)
      };
    }

    const finalizedStatements = finalizedProvBills.map(b => {
      const formattedFin = formatBill(b);
      return {
        id: b.id,
        statementNumber: b.statementNumber || '',
        invoiceNumber: b.invoiceNumber || '',
        status: b.status,
        existingLinesCount: (b.serviceLines || []).length,
        existingTotalCharges: Number(formattedFin?.totals?.totalCharges || 0)
      };
    });

    const eligibleCount = formattedAppointments.filter(a => a.isEligible).length;
    const alreadyBilledCount = formattedAppointments.filter(a => a.isBilled).length;
    const unmatchedCount = formattedAppointments.filter(a =>
      a.eligibilityCode === 'PROVIDER_MISMATCH' || a.eligibilityCode === 'UNMATCHED_USR_SA'
    ).length;

    return res.status(200).json({
      caseId: targetCase.id,
      displayCaseId: targetCase.caseId || targetCase.id,
      patientId: targetCase.patientId,
      patientName: targetCase.patient ? `${targetCase.patient.firstName} ${targetCase.patient.lastName}`.trim() : '',
      selectedProviderId: effectiveProviderId,
      providerReference,
      existingBill: existingBillSummary,
      finalizedStatements,
      finalizedStatementsCount: finalizedStatements.length,
      nextStatementSequence: providerBills.length + 1,
      summary: {
        totalCaseAppointments: formattedAppointments.length,
        eligibleCount,
        alreadyBilledCount,
        unmatchedCount
      },
      appointments: formattedAppointments
    });
  } catch (error) {
    console.error('Error loading case appointments for billing:', error);
    return res.status(500).json({ error: 'Failed to retrieve case appointments for billing.' });
  }
};

/**
 * POST /v1/billing/appointments/import
 * Import CPT billing lines from one COMPLETED, provider-matched appointment into the Provider Bill Ledger.
 */
export const importAppointmentToBill = async (req, res) => {
  const {
    caseId,
    providerId,
    appointmentId,
    billId,
    selectedLineIndices,
    serviceLines: submittedLines,
    diagnosisCodes,
    billToName,
    billToAddress
  } = req.body;

  if (!caseId || !providerId || !appointmentId) {
    return res.status(400).json({
      error: 'caseId, providerId, and appointmentId are required.',
      code: 'MISSING_REQUIRED_FIELDS'
    });
  }

  if (req.user?.role === 'Counselor' && providerId !== 'prov-counselor') {
    return res.status(403).json({
      error: 'Access Denied: Counselor role may only import prov-counselor appointments.',
      code: 'BILLING_LEDGER_PROVIDER_FORBIDDEN'
    });
  }

  try {
    const [targetCase, targetProvider, appointment, cptCodes, modalities] = await Promise.all([
      prisma.case.findFirst({
        where: { OR: [{ id: caseId }, { caseId }] },
        include: { patient: true }
      }),
      prisma.provider.findUnique({ where: { id: providerId } }),
      prisma.appointment.findUnique({ where: { id: appointmentId } }),
      prisma.cptCode.findMany().catch(() => []),
      prisma.serviceModality.findMany().catch(() => [])
    ]);

    if (!targetCase) {
      return res.status(404).json({ error: `Clinical case '${caseId}' not found.` });
    }
    if (!targetProvider) {
      return res.status(404).json({ error: `Provider '${providerId}' not found.` });
    }
    if (!appointment) {
      return res.status(404).json({ error: `Appointment '${appointmentId}' not found.` });
    }

    if (appointment.caseId !== targetCase.id || appointment.patientId !== targetCase.patientId) {
      return res.status(400).json({
        error: 'Appointment does not belong to the selected patient and clinical case.',
        code: 'CASE_MISMATCH'
      });
    }

    if (appointment.providerId === 'usr-sa' && providerId !== 'usr-sa') {
      return res.status(400).json({
        error: 'Appointment is assigned to administrative ID usr-sa and cannot be imported under another provider.',
        code: 'UNMATCHED_USR_SA'
      });
    }

    if (appointment.providerId !== providerId) {
      return res.status(400).json({
        error: `Provider mismatch: Appointment belongs to ${appointment.providerId}, not ${providerId}.`,
        code: 'PROVIDER_MISMATCH'
      });
    }

    if (String(appointment.status || '').trim().toUpperCase() !== 'COMPLETED') {
      return res.status(400).json({
        error: `Only COMPLETED appointments can be billed. Current status: ${appointment.status || 'SCHEDULED'}.`,
        code: 'APPOINTMENT_NOT_COMPLETED'
      });
    }

    const cptCodeMap = {};
    cptCodes.forEach(c => {
      if (c.code) cptCodeMap[String(c.code).trim()] = c;
    });

    const extracted = extractAppointmentServiceLines(appointment, targetProvider, cptCodeMap, modalities);
    if (!extracted.lines || extracted.lines.length === 0) {
      return res.status(400).json({
        error: 'Selected appointment has no billable CPT lines.',
        code: 'NO_CPT_LINES'
      });
    }

    // Resolve and strictly validate requested CPT line indices
    let requestedIndices = [];
    const hasExplicitIndices = Array.isArray(selectedLineIndices);
    const hasLineIndexInSubmitted = Array.isArray(submittedLines) &&
      submittedLines.some(l => l && l.appointmentLineIndex !== undefined && l.appointmentLineIndex !== null);

    if (hasExplicitIndices) {
      if (selectedLineIndices.length === 0) {
        return res.status(400).json({
          error: 'At least one CPT billing line must be selected for import.',
          code: 'NO_LINES_SELECTED'
        });
      }
      const uniqueIndices = new Set();
      for (const rawIdx of selectedLineIndices) {
        const parsedIdx = Number(rawIdx);
        if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= extracted.lines.length) {
          return res.status(400).json({
            error: `Invalid CPT line index '${rawIdx}'. Must be between 0 and ${extracted.lines.length - 1}.`,
            code: 'INVALID_LINE_INDEX'
          });
        }
        uniqueIndices.add(parsedIdx);
      }
      requestedIndices = Array.from(uniqueIndices).sort((a, b) => a - b);
    } else if (Array.isArray(submittedLines)) {
      if (submittedLines.length === 0) {
        return res.status(400).json({
          error: 'At least one CPT billing line must be selected for import.',
          code: 'NO_LINES_SELECTED'
        });
      }
      if (hasLineIndexInSubmitted) {
        const uniqueIndices = new Set();
        for (const sub of submittedLines) {
          const parsedIdx = Number(sub?.appointmentLineIndex);
          if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= extracted.lines.length) {
            return res.status(400).json({
              error: `Invalid CPT line index '${sub?.appointmentLineIndex}'. Must be between 0 and ${extracted.lines.length - 1}.`,
              code: 'INVALID_LINE_INDEX'
            });
          }
          uniqueIndices.add(parsedIdx);
        }
        requestedIndices = Array.from(uniqueIndices).sort((a, b) => a - b);
      } else {
        requestedIndices = extracted.lines.map((_, idx) => idx);
      }
    } else {
      requestedIndices = extracted.lines.map((_, idx) => idx);
    }

    const linesToCreate = requestedIndices.map((idx) => {
      const baseLine = extracted.lines[idx];
      let override = null;
      if (Array.isArray(submittedLines)) {
        override = submittedLines.find(s => s && Number(s.appointmentLineIndex) === idx) || null;
        if (!override && !hasExplicitIndices && !hasLineIndexInSubmitted) {
          override = submittedLines[idx] || null;
        }
      }

      const charge = (override && override.charge !== undefined && override.charge !== null && override.charge !== '')
        ? parseNumericFee(override.charge)
        : baseLine.charge;
      const units = (override && override.units !== undefined)
        ? Math.max(1, parseInt(override.units, 10) || 1)
        : baseLine.units;
      const diagPtr = String(override?.diagnosisPointer || override?.diagPointer || baseLine.diagPointer || 'A').trim().slice(0, 20) || 'A';

      return {
        appointmentId: appointment.id,
        appointmentLineIndex: idx,
        dos: appointment.date || baseLine.dos,
        dateOfService: appointment.date || baseLine.dateOfService,
        placeOfService: String(override?.placeOfService || baseLine.placeOfService || '11').trim().slice(0, 10) || '11',
        cptCode: String(override?.cptCode || baseLine.cptCode).trim().slice(0, 10),
        description: String(override?.description || baseLine.description).trim().slice(0, 150),
        modifier1: String(override?.modifier1 ?? baseLine.modifier1 ?? '').trim().slice(0, 5),
        modifier2: String(override?.modifier2 ?? baseLine.modifier2 ?? '').trim().slice(0, 5),
        modifier3: String(override?.modifier3 ?? baseLine.modifier3 ?? '').trim().slice(0, 5),
        modifier4: String(override?.modifier4 ?? baseLine.modifier4 ?? '').trim().slice(0, 5),
        diagPointer: diagPtr,
        diagnosisPointer: diagPtr,
        units,
        charge,
        balance: Number((charge * units).toFixed(2)),
        lineBalance: Number((charge * units).toFixed(2)),
        insurancePayment: 0.00,
        patientPayment: 0.00,
        otherPayment: 0.00,
        adjustments: 0.00
      };
    });

    const cleanAptSuffix = appointment.id.replace(/[^a-zA-Z0-9]/g, '').slice(-14);

    const txResult = await prisma.$transaction(async (tx) => {
      const existingByFk = cleanAptSuffix
        ? await tx.serviceLine.findMany({
            where: {
              id: { contains: cleanAptSuffix.slice(-8) },
              bill: { caseId: targetCase.id, providerId }
            },
            select: { id: true }
          })
        : [];

      if (existingByFk.length > 0) {
        const existingIndexSet = new Set(
          existingByFk
            .map(l => {
              const m = String(l.id || '').match(/^srv-a-[^-]+-(\d+)-/);
              return m ? parseInt(m[1], 10) : null;
            })
            .filter(idx => idx !== null && !Number.isNaN(idx))
        );
        const hasLegacyNullIndex = existingIndexSet.size === 0;

        const conflictingIndex = requestedIndices.find(idx => hasLegacyNullIndex || existingIndexSet.has(idx));
        if (conflictingIndex !== undefined) {
          const allLinesAlreadyBilled = hasLegacyNullIndex || existingIndexSet.size >= extracted.lines.length;
          const dupErr = new Error(
            allLinesAlreadyBilled
              ? 'This completed appointment has already been imported into a provider bill.'
              : `CPT line #${conflictingIndex + 1} (${extracted.lines[conflictingIndex]?.cptCode || ''}) from this appointment has already been billed.`
          );
          dupErr.statusCode = 409;
          dupErr.code = allLinesAlreadyBilled ? 'APPOINTMENT_ALREADY_BILLED' : 'LINE_ALREADY_BILLED';
          throw dupErr;
        }
      }

      if (cleanAptSuffix) {
        const legacyLine = await tx.serviceLine.findFirst({
          where: {
            id: { contains: cleanAptSuffix },
            bill: { caseId: targetCase.id, providerId }
          }
        });
        if (legacyLine && legacyLine.id.startsWith('sc-')) {
          const dupErr = new Error('This completed appointment is already billed on an existing statement.');
          dupErr.statusCode = 409;
          dupErr.code = 'APPOINTMENT_ALREADY_BILLED';
          throw dupErr;
        }
      }

      const providerKey = providerId.replace('prov-', '');
      const providerBills = await tx.bill.findMany({
        where: { caseId: targetCase.id, providerId },
        orderBy: { createdAt: 'asc' },
        include: { serviceLines: true }
      });

      let targetBill = null;
      if (billId) {
        targetBill = providerBills.find(b => b.id === billId) || await tx.bill.findUnique({
          where: { id: billId },
          include: { serviceLines: true }
        });
        if (!targetBill) {
          const notFoundErr = new Error(`Target bill '${billId}' not found.`);
          notFoundErr.statusCode = 404;
          notFoundErr.code = 'BILL_NOT_FOUND';
          throw notFoundErr;
        }
        if (targetBill.caseId !== targetCase.id || targetBill.providerId !== providerId) {
          const mismatchErr = new Error('Target bill does not belong to the selected case and provider.');
          mismatchErr.statusCode = 400;
          mismatchErr.code = 'BILL_CONTEXT_MISMATCH';
          throw mismatchErr;
        }
        if (isBillStatusFinalized(targetBill.status)) {
          const finErr = new Error('Cannot import appointment CPT lines into a finalized bill statement.');
          finErr.statusCode = 400;
          finErr.code = 'BILL_FINALIZED';
          throw finErr;
        }
      } else {
        // Sequential statement handling: append to open statement if one exists,
        // or create a new sequential statement when all previous statements are finalized.
        targetBill = providerBills.find(b => !isBillStatusFinalized(b.status)) || null;
      }

      const wasCreated = !targetBill;

      if (diagnosisCodes && targetCase.id) {
        const dxList = typeof diagnosisCodes === 'string'
          ? diagnosisCodes.split(/[,;\n]+/).map(d => d.trim()).filter(Boolean)
          : diagnosisCodes;
        if (Array.isArray(dxList) && dxList.length > 0) {
          await tx.case.update({
            where: { id: targetCase.id },
            data: { diagnosisCodes: dxList }
          });
        }
      }

      if (!targetBill) {
        const statementSeq = providerBills.length + 1;
        const baseBillId = `bill-${providerKey}-${targetCase.id}`;
        let newBillId = statementSeq === 1
          ? baseBillId.slice(0, 50)
          : `${baseBillId.slice(0, 44)}-s${statementSeq}`;

        let suffixNum = statementSeq;
        const existingBillIds = new Set(providerBills.map(b => b.id));
        while (
          existingBillIds.has(newBillId) ||
          (await tx.bill.findUnique({ where: { id: newBillId }, select: { id: true } }))
        ) {
          suffixNum += 1;
          newBillId = `${baseBillId.slice(0, 44)}-s${suffixNum}`;
        }

        targetBill = await tx.bill.create({
          data: {
            id: newBillId,
            caseId: targetCase.id,
            providerId,
            invoiceNumber: statementSeq > 1 ? `INV-${Date.now()}-${statementSeq}` : `INV-${Date.now()}`,
            statementNumber: `${Math.floor(100000 + Math.random() * 900000)}`,
            statementDate: new Date().toLocaleDateString('en-US'),
            billToName: billToName || targetCase.attorneyName || targetCase.lawFirm || 'OJ LAW FIRM & ASSOCIATES',
            billToAddress: billToAddress || targetCase.attorneyAddress || targetCase.lawFirmAddress || '11711 Bedford St. Suite 01, Houston TX 77031',
            status: 'ISSUED',
            totals: { totalCharges: 0, totalPayments: 0, totalAdjustments: 0, balanceDue: 0 },
            aging: { current: 0, past30: 0, past60: 0, past90: 0 }
          },
          include: { serviceLines: true }
        });
      }

      const ts = Date.now();
      for (let i = 0; i < linesToCreate.length; i++) {
        const { appointmentId: _aid, appointmentLineIndex: ali, ...prismaLineData } = linesToCreate[i];
        await tx.serviceLine.create({
          data: {
            id: `srv-a-${cleanAptSuffix.slice(-8)}-${ali}-${String(ts).slice(-5)}-${i}`,
            billId: targetBill.id,
            ...prismaLineData
          }
        });
      }

      await recalculateBillTotals(targetBill.id, tx);

      const totalBilledLinesAfter = cleanAptSuffix
        ? await tx.serviceLine.count({
            where: {
              id: { contains: cleanAptSuffix.slice(-8) },
              bill: { caseId: targetCase.id, providerId }
            }
          })
        : linesToCreate.length;

      const refreshed = await tx.bill.findUnique({
        where: { id: targetBill.id },
        include: {
          serviceLines: true,
          provider: true,
          case: { include: { patient: true } }
        }
      });

      return {
        refreshed,
        wasCreated,
        remainingLineCount: Math.max(0, extracted.lines.length - totalBilledLinesAfter)
      };
    });

    await ensureProviderAssignedToCase(targetCase.id, providerId);

    const importedTotalCharge = Number(
      linesToCreate.reduce((sum, l) => sum + (l.charge * l.units), 0).toFixed(2)
    );

    return res.status(txResult.wasCreated ? 201 : 200).json({
      success: true,
      message: `Imported ${linesToCreate.length} CPT line(s) from completed appointment.`,
      importedAppointmentId: appointment.id,
      importedLineIndices: linesToCreate.map(l => l.appointmentLineIndex),
      importedLineCount: linesToCreate.length,
      remainingLineCount: txResult.remainingLineCount,
      importedTotalCharge,
      bill: formatBill(txResult.refreshed)
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error.code === 'P2002') {
      return res.status(409).json({
        error: 'Duplicate prevention: requested CPT line(s) from this appointment have already been imported into a provider bill.',
        code: 'APPOINTMENT_ALREADY_BILLED'
      });
    }
    console.error('Error importing appointment to bill:', error);
    return res.status(500).json({ error: 'Failed to import appointment CPT billing lines.' });
  }
};
