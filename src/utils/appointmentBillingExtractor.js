/**
 * Pure helper utilities for extracting, normalizing, and validating
 * Appointment CPT billing lines for Provider Bill Ledger import.
 */

const FINALIZED_BILL_STATUSES = ['FINALIZED', 'FINALISED', 'FINALISED_DEMO'];

export const isBillStatusFinalized = (status) => {
  if (!status) return false;
  return FINALIZED_BILL_STATUSES.includes(String(status).trim().toUpperCase());
};

/**
 * Normalize numeric or currency-formatted fee strings (e.g. "$650.00", "$1,214.00", 1214)
 * into a safe non-negative float rounded to 2 decimal places.
 */
export const parseNumericFee = (val) => {
  if (val === undefined || val === null || val === '') return 0;
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? Number(val.toFixed(2)) : 0;
  }
  const cleaned = String(val).replace(/[^0-9.-]/g, '');
  if (!cleaned) return 0;
  const parsed = parseFloat(cleaned);
  return Number.isFinite(parsed) && parsed >= 0 ? Number(parsed.toFixed(2)) : 0;
};

/**
 * Safely parse embedded <!-- APPT_METADATA:... --> JSON stored inside Appointment.reasonForVisit.
 */
export const parseAppointmentMetadata = (reasonForVisit) => {
  if (!reasonForVisit || typeof reasonForVisit !== 'string') {
    return { cleanReason: '', serviceLines: null, totalEstimatedCharge: null };
  }

  let serviceLines = null;
  let totalEstimatedCharge = null;
  const match = reasonForVisit.match(/<!--\s*APPT_METADATA:([\s\S]*?)-->/);

  if (match && match[1]) {
    try {
      const meta = JSON.parse(match[1]);
      if (Array.isArray(meta.serviceLines)) {
        serviceLines = meta.serviceLines;
      }
      if (meta.totalEstimatedCharge !== undefined && meta.totalEstimatedCharge !== null) {
        totalEstimatedCharge = parseNumericFee(meta.totalEstimatedCharge);
      }
    } catch {
      serviceLines = null;
    }
  }

  const cleanReason = reasonForVisit.replace(/<!--\s*APPT_METADATA:[\s\S]*?-->/g, '').trim();
  return { cleanReason, serviceLines, totalEstimatedCharge };
};

const parseJsonArrayField = (field) => {
  if (!field) return [];
  if (Array.isArray(field)) return field;
  if (typeof field === 'string') {
    try {
      const parsed = JSON.parse(field);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

/**
 * Resolve default reference fee & description for a provider (NOT an added visit fee).
 */
export const resolveProviderReferenceCharge = (provider, modalitiesList = []) => {
  if (!provider) return { cptCode: '', description: '', referenceCharge: 0 };

  const matchedModality = (modalitiesList || []).find(m => m.providerId === provider.id);
  if (matchedModality) {
    const firstCpt = matchedModality.cptCode ? String(matchedModality.cptCode).split('/')[0].trim() : '';
    const firstFeeStr = matchedModality.fee ? String(matchedModality.fee).split('-')[0].trim() : '';
    const parsedFee = parseNumericFee(firstFeeStr);
    if (firstCpt || parsedFee > 0) {
      return {
        cptCode: firstCpt,
        description: matchedModality.name || provider.name || '',
        referenceCharge: parsedFee
      };
    }
  }

  const avail = parseJsonArrayField(provider.availableServices);
  if (avail.length > 0) {
    return {
      cptCode: String(avail[0].code || '').trim(),
      description: avail[0].description || provider.name || '',
      referenceCharge: parseNumericFee(avail[0].defaultCharge)
    };
  }

  const provSvcs = parseJsonArrayField(provider.providerServices);
  if (provSvcs.length > 0) {
    return {
      cptCode: String(provSvcs[0].cptCode || '').trim(),
      description: provSvcs[0].billingDescription || provider.name || '',
      referenceCharge: parseNumericFee(provSvcs[0].price)
    };
  }

  return { cptCode: '', description: provider.name || '', referenceCharge: 0 };
};

/**
 * Lookup fee and description for a single CPT code from provider fee schedules or CPT master catalog.
 */
export const resolveCptCodeRate = (cptCode, provider, cptCodeMap = {}, modalitiesList = []) => {
  const code = String(cptCode || '').trim();
  if (!code) return { fee: 0, description: '' };
  const targetLower = code.toLowerCase();

  const provServices = parseJsonArrayField(provider?.providerServices);
  const psMatch = provServices.find(ps => String(ps.cptCode || '').trim().toLowerCase() === targetLower);
  if (psMatch) {
    return {
      fee: parseNumericFee(psMatch.price),
      description: psMatch.billingDescription || psMatch.description || ''
    };
  }

  const availServices = parseJsonArrayField(provider?.availableServices);
  const asMatch = availServices.find(as => String(as.code || '').trim().toLowerCase() === targetLower);
  if (asMatch) {
    return {
      fee: parseNumericFee(asMatch.defaultCharge),
      description: asMatch.description || ''
    };
  }

  const catalogMatch = cptCodeMap[code] || cptCodeMap[code.toUpperCase()];
  if (catalogMatch) {
    return {
      fee: parseNumericFee(catalogMatch.fee),
      description: catalogMatch.description || ''
    };
  }

  const modMatch = (modalitiesList || []).find(m =>
    m.providerId === provider?.id &&
    m.cptCode &&
    String(m.cptCode).split('/').map(s => s.trim().toLowerCase()).includes(targetLower)
  );
  if (modMatch) {
    const firstFeeStr = modMatch.fee ? String(modMatch.fee).split('-')[0].trim() : '';
    return {
      fee: parseNumericFee(firstFeeStr),
      description: modMatch.name || ''
    };
  }

  return { fee: 0, description: '' };
};

/**
 * Extract normalized CPT service lines from a persisted Appointment record.
 * Always computes individual line total = charge * units without adding Provider Charge Amount.
 */
export const extractAppointmentServiceLines = (appointment, provider = null, cptCodeMap = {}, modalitiesList = []) => {
  if (!appointment) return { lines: [], totalCharge: 0, cleanReason: '' };

  const { cleanReason, serviceLines: metaLines } = parseAppointmentMetadata(appointment.reasonForVisit);
  const dos = appointment.date || new Date().toISOString().split('T')[0];
  const defaultPos = provider?.defaultPlaceOfService || '11';

  const normalizedLines = [];

  if (Array.isArray(metaLines) && metaLines.length > 0) {
    metaLines.forEach((rawLine) => {
      const code = String(rawLine?.cptCode || '').trim();
      if (!code) return;

      const resolved = resolveCptCodeRate(code, provider, cptCodeMap, modalitiesList);
      const rawFee = rawLine.charge !== undefined && rawLine.charge !== null && rawLine.charge !== ''
        ? rawLine.charge
        : (rawLine.fee !== undefined && rawLine.fee !== null && rawLine.fee !== '' ? rawLine.fee : resolved.fee);

      const unitCharge = parseNumericFee(rawFee);
      const units = Math.max(1, parseInt(rawLine.units, 10) || 1);
      const diagPtr = String(rawLine.diagnosisPointer || rawLine.diagPointer || rawLine.diagPtr || 'A').trim().slice(0, 20) || 'A';

      normalizedLines.push({
        appointmentLineIndex: normalizedLines.length,
        dos,
        dateOfService: dos,
        placeOfService: String(rawLine.placeOfService || defaultPos).trim().slice(0, 10) || '11',
        cptCode: code.slice(0, 10),
        description: String(rawLine.description || resolved.description || appointment.appointmentType || `CPT ${code}`).trim().slice(0, 150),
        modifier1: String(rawLine.modifier1 || rawLine.mod1 || '').trim().slice(0, 5),
        modifier2: String(rawLine.modifier2 || rawLine.mod2 || '').trim().slice(0, 5),
        modifier3: String(rawLine.modifier3 || rawLine.mod3 || '').trim().slice(0, 5),
        modifier4: String(rawLine.modifier4 || rawLine.mod4 || '').trim().slice(0, 5),
        diagPointer: diagPtr,
        diagnosisPointer: diagPtr,
        units,
        charge: unitCharge,
        lineTotal: Number((unitCharge * units).toFixed(2))
      });
    });
  }

  // Fallback when appointment has cptCode column without APPT_METADATA.serviceLines
  if (normalizedLines.length === 0 && appointment.cptCode) {
    const codes = String(appointment.cptCode)
      .split(',')
      .map(c => c.trim())
      .filter(Boolean);

    codes.forEach((code) => {
      const resolved = resolveCptCodeRate(code, provider, cptCodeMap, modalitiesList);
      const unitCharge = resolved.fee;
      const units = 1;
      normalizedLines.push({
        appointmentLineIndex: normalizedLines.length,
        dos,
        dateOfService: dos,
        placeOfService: String(defaultPos).trim().slice(0, 10) || '11',
        cptCode: code.slice(0, 10),
        description: String(resolved.description || appointment.appointmentType || `CPT ${code}`).trim().slice(0, 150),
        modifier1: '',
        modifier2: '',
        modifier3: '',
        modifier4: '',
        diagPointer: 'A',
        diagnosisPointer: 'A',
        units,
        charge: unitCharge,
        lineTotal: Number((unitCharge * units).toFixed(2))
      });
    });
  }

  const totalCharge = Number(
    normalizedLines.reduce((sum, l) => sum + (l.charge * l.units), 0).toFixed(2)
  );

  return {
    lines: normalizedLines,
    totalCharge,
    cleanReason
  };
};

/**
 * Evaluate whether an appointment is strictly eligible for billing into a specific (caseId, providerId).
 */
export const evaluateAppointmentBillingEligibility = ({
  appointment,
  targetCase,
  selectedProviderId,
  extractedLines = [],
  existingCaseServiceLines = []
}) => {
  const buildLinesSummary = (linesList = [], legacyAllBilledLine = null, fkLines = []) => {
    const fkByIndex = new Map();
    fkLines.forEach((fl) => {
      if (fl.appointmentLineIndex !== null && fl.appointmentLineIndex !== undefined) {
        fkByIndex.set(fl.appointmentLineIndex, fl);
      }
    });
    const nullIndexFkLine = fkLines.find(fl => fl.appointmentLineIndex === null || fl.appointmentLineIndex === undefined) || null;
    const allLinesLegacyBilled = legacyAllBilledLine || nullIndexFkLine;

    const enrichedLines = (linesList || []).map((line, i) => {
      const lineIndex = line.appointmentLineIndex !== undefined && line.appointmentLineIndex !== null ? line.appointmentLineIndex : i;
      const matched = fkByIndex.get(lineIndex) || allLinesLegacyBilled || null;
      return {
        ...line,
        appointmentLineIndex: lineIndex,
        isBilled: Boolean(matched),
        billedBillId: matched?.billId || null,
        billedStatementNumber: matched?.statementNumber || null
      };
    });

    const totalLinesCount = enrichedLines.length;
    const billedLinesCount = enrichedLines.filter(l => l.isBilled).length;
    const remainingLinesCount = Math.max(0, totalLinesCount - billedLinesCount);
    const remainingTotalCharge = Number(
      enrichedLines
        .filter(l => !l.isBilled)
        .reduce((sum, l) => sum + (parseNumericFee(l.charge) * Math.max(1, parseInt(l.units, 10) || 1)), 0)
        .toFixed(2)
    );

    return {
      enrichedLines,
      totalLinesCount,
      billedLinesCount,
      remainingLinesCount,
      remainingTotalCharge
    };
  };

  if (!appointment) {
    return {
      isEligible: false,
      isBilled: false,
      isPartiallyBilled: false,
      billedInfo: null,
      enrichedLines: [],
      billedLinesCount: 0,
      remainingLinesCount: 0,
      remainingTotalCharge: 0,
      eligibilityCode: 'NOT_FOUND',
      eligibilityReason: 'Appointment record not found.'
    };
  }

  // Check if billed lines exist (via FK appointmentId or legacy counselor sc- line ID)
  const cleanAptId = String(appointment.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-14);
  const fkLines = existingCaseServiceLines.filter(l => l.appointmentId === appointment.id);
  const legacyLine = existingCaseServiceLines.find(l =>
    !l.appointmentId && cleanAptId && typeof l.id === 'string' && l.id.includes(cleanAptId) && l.id.startsWith('sc-')
  ) || null;

  const lineSummary = buildLinesSummary(extractedLines, legacyLine, fkLines);
  const firstBilledLine = fkLines[0] || legacyLine || null;

  if (lineSummary.totalLinesCount > 0 && lineSummary.remainingLinesCount === 0) {
    return {
      isEligible: false,
      isBilled: true,
      isPartiallyBilled: false,
      billedInfo: firstBilledLine ? {
        billId: firstBilledLine.billId,
        serviceLineId: firstBilledLine.id,
        statementNumber: firstBilledLine.statementNumber || null
      } : null,
      ...lineSummary,
      eligibilityCode: 'ALREADY_BILLED',
      eligibilityReason: 'All CPT lines from this appointment have already been imported into a provider bill.'
    };
  }

  if (targetCase && appointment.caseId !== targetCase.id) {
    return {
      isEligible: false,
      isBilled: false,
      isPartiallyBilled: lineSummary.billedLinesCount > 0,
      billedInfo: null,
      ...lineSummary,
      eligibilityCode: 'CASE_MISMATCH',
      eligibilityReason: 'Appointment is not linked to the selected clinical case.'
    };
  }

  if (appointment.providerId === 'usr-sa' && selectedProviderId !== 'usr-sa') {
    return {
      isEligible: false,
      isBilled: false,
      isPartiallyBilled: lineSummary.billedLinesCount > 0,
      billedInfo: null,
      ...lineSummary,
      eligibilityCode: 'UNMATCHED_USR_SA',
      eligibilityReason: 'Booked under administrative ID usr-sa; strict provider match prevents automatic import.'
    };
  }

  if (selectedProviderId && appointment.providerId !== selectedProviderId) {
    return {
      isEligible: false,
      isBilled: false,
      isPartiallyBilled: lineSummary.billedLinesCount > 0,
      billedInfo: null,
      ...lineSummary,
      eligibilityCode: 'PROVIDER_MISMATCH',
      eligibilityReason: `Belongs to provider ${appointment.providerId}, not ${selectedProviderId}.`
    };
  }

  const normalizedStatus = String(appointment.status || '').trim().toUpperCase();
  if (normalizedStatus !== 'COMPLETED') {
    return {
      isEligible: false,
      isBilled: false,
      isPartiallyBilled: lineSummary.billedLinesCount > 0,
      billedInfo: null,
      ...lineSummary,
      eligibilityCode: 'STATUS_NOT_COMPLETED',
      eligibilityReason: `Status is ${normalizedStatus || 'SCHEDULED'}; only COMPLETED appointments are eligible.`
    };
  }

  if (!Array.isArray(extractedLines) || extractedLines.length === 0) {
    return {
      isEligible: false,
      isBilled: false,
      isPartiallyBilled: false,
      billedInfo: null,
      ...lineSummary,
      eligibilityCode: 'NO_CPT_LINES',
      eligibilityReason: 'Appointment has no saved CPT billing lines.'
    };
  }

  if (lineSummary.billedLinesCount > 0) {
    return {
      isEligible: true,
      isBilled: false,
      isPartiallyBilled: true,
      billedInfo: firstBilledLine ? {
        billId: firstBilledLine.billId,
        serviceLineId: firstBilledLine.id,
        statementNumber: firstBilledLine.statementNumber || null
      } : null,
      ...lineSummary,
      eligibilityCode: 'PARTIALLY_BILLED',
      eligibilityReason: `${lineSummary.billedLinesCount} of ${lineSummary.totalLinesCount} CPT line(s) already billed; ${lineSummary.remainingLinesCount} line(s) remaining.`
    };
  }

  return {
    isEligible: true,
    isBilled: false,
    isPartiallyBilled: false,
    billedInfo: null,
    ...lineSummary,
    eligibilityCode: 'ELIGIBLE',
    eligibilityReason: 'Completed and eligible for Provider Bill Ledger import.'
  };
};
