import { createDraft } from '../services/aiDraft.js';
import { prisma } from '../config/db.js';
import {
  isCounselingNoteType,
  canUserAccessClinicalNote,
  canUserCreateClinicalNote
} from '../middleware/authMiddleware.js';

/**
 * Format a DB ClinicalNote record to match frontend expectations
 */
const formatNote = (n) => {
  if (!n) return null;
  return {
    id: n.id,
    patientId: n.patientId,
    patientName: n.patient ? `${n.patient.firstName} ${n.patient.lastName}`.trim() : 'Unknown Patient',
    selectedInjuryAreas: n.patient?.selectedInjuryAreas || [],
    caseId: n.caseId,
    providerId: n.providerId,
    providerName: n.provider?.name || 'Unknown Provider',
    type: n.noteType,
    noteType: n.noteType,
    title: n.title,
    date: n.date,
    status: n.status,
    author: n.author,
    signedBy: n.signedBy,
    signedAt: n.signedAt,
    signatureUrl: n.signatureUrl,
    soapSubjective: n.soapSubjective || '',
    soapObjective: n.soapObjective || '',
    soapAssessment: n.soapAssessment || '',
    soapPlan: n.soapPlan || '',
    anatomicalDiagramData: n.anatomicalDiagramData || '',
    content: typeof n.content === 'string' ? JSON.parse(n.content) : n.content || {},
    addendums: typeof n.addendums === 'string' ? JSON.parse(n.addendums) : n.addendums || [],
    createdAt: n.createdAt
  };
};

/**
 * Get clinical notes list with optional filters
 */
export const getNotes = async (req, res) => {
  const { patientId, providerId, status, caseId, type } = req.query;
  const userRole = req.user?.role;

  try {
    const baseFilters = [];
    if (patientId) baseFilters.push({ patientId });
    if (status) baseFilters.push({ status });
    if (caseId) baseFilters.push({ caseId });
    if (type) baseFilters.push({ noteType: type });

    if (userRole === 'Therapist') {
      if (providerId) {
        if (providerId === 'prov-davs') {
          baseFilters.push({ providerId: 'prov-davs' });
        } else if (providerId === 'prov-counselor') {
          if (type && !isCounselingNoteType(type)) {
            return res.status(403).json({
              error: 'Access Denied: Only authorized Counseling records may be viewed for this provider.',
              code: 'THERAPIST_CLINICAL_NOTE_FORBIDDEN'
            });
          }
          baseFilters.push({
            providerId: 'prov-counselor',
            noteType: { contains: 'COUNSEL' }
          });
        } else {
          return res.status(403).json({
            error: 'Access Denied: You are not authorized to access notes for this provider.',
            code: 'THERAPIST_CLINICAL_NOTE_FORBIDDEN'
          });
        }
      } else {
        baseFilters.push({
          OR: [
            { providerId: 'prov-davs' },
            {
              providerId: 'prov-counselor',
              noteType: { contains: 'COUNSEL' }
            }
          ]
        });
      }
    } else if (userRole === 'Counselor') {
      if (providerId && providerId !== 'prov-counselor') {
        return res.status(403).json({
          error: 'Access Denied: Legacy Counselor may only access Counseling provider notes.',
          code: 'COUNSELOR_CLINICAL_NOTE_FORBIDDEN'
        });
      }
      baseFilters.push({ providerId: 'prov-counselor' });
    } else {
      if (providerId) baseFilters.push({ providerId });

      // Doctor role is restricted to Pain Management (prov-josmic) and Counseling (prov-counselor)
      if (req.doctorFilterAllowedOnly) {
        baseFilters.push({ providerId: { in: ['prov-josmic', 'prov-counselor'] } });
      }
    }

    const where = baseFilters.length > 0 ? { AND: baseFilters } : {};

    const notes = await prisma.clinicalNote.findMany({
      where,
      include: {
        patient: { select: { firstName: true, lastName: true, selectedInjuryAreas: true } },
        provider: { select: { name: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    return res.status(200).json(notes.map(formatNote));
  } catch (error) {
    console.error('Error fetching clinical notes:', error);
    return res.status(500).json({ error: 'Internal server error fetching notes.' });
  }
};

/**
 * Get clinical note by ID
 */
export const getNoteById = async (req, res) => {
  const { id } = req.params;

  try {
    const note = await prisma.clinicalNote.findUnique({
      where: { id },
      include: {
        patient: { select: { firstName: true, lastName: true, selectedInjuryAreas: true } },
        provider: { select: { name: true } }
      }
    });

    if (!note) {
      return res.status(404).json({ error: 'Clinical note not found.' });
    }

    if (!canUserAccessClinicalNote(req.user, note)) {
      return res.status(403).json({
        error: 'Access Denied: You are not authorized to view this clinical note.',
        code: 'CLINICAL_NOTE_FORBIDDEN'
      });
    }

    return res.status(200).json(formatNote(note));
  } catch (error) {
    console.error('Error fetching note by ID:', error);
    return res.status(500).json({ error: 'Failed to retrieve clinical note.' });
  }
};

/**
 * Create clinical note draft
 */
export const createNote = async (req, res) => {
  const data = req.body;

  if (!data.patientId) {
    return res.status(400).json({ error: 'patientId is required.' });
  }

  const requestedNoteType = data.type || data.noteType || 'JOSMIC_PAIN';
  const defaultProviderForRole = req.user?.role === 'Therapist'
    ? 'prov-davs'
    : (req.user?.role === 'Counselor' ? 'prov-counselor' : 'prov-josmic');
  const requestedProviderId = data.providerId || defaultProviderForRole;

  if (!canUserCreateClinicalNote(req.user, requestedProviderId, requestedNoteType)) {
    return res.status(403).json({
      error: 'Access Denied: You are not authorized to create a clinical note for this provider or note type.',
      code: 'CLINICAL_NOTE_CREATE_FORBIDDEN'
    });
  }

  const generatedId = `note-${Date.now()}`;
  const currentDateStr = new Date().toLocaleDateString('en-US');

  try {
    // 1. Verify patient exists or find by patientId
    let patient = await prisma.patient.findFirst({
      where: {
        OR: [{ id: data.patientId }, { patientId: data.patientId }]
      }
    });

    if (!patient) {
      return res.status(404).json({ error: 'Patient not found. The note was not saved.' });
    }

    const patientId = patient.id;

    // 2. Resolve valid case for this patient
    let validCaseId = data.caseId;
    let existingCase = null;

    if (validCaseId) {
      existingCase = await prisma.case.findFirst({
        where: {
          patientId,
          OR: [{ id: validCaseId }, { caseId: validCaseId }]
        }
      });
    }

    if (!existingCase && patientId) {
      existingCase = await prisma.case.findFirst({
        where: { patientId }
      });
    }

    if (!existingCase && patientId) {
      const generatedCaseId = `case-${Date.now()}`;
      existingCase = await prisma.case.create({
        data: {
          id: generatedCaseId,
          caseId: `CASE-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
          patientId: patientId,
          accidentDate: new Date().toISOString().split('T')[0],
          accidentType: 'Motor Vehicle Collision',
          accidentState: 'TX',
          status: 'ACTIVE'
        }
      });
    }

    validCaseId = existingCase ? existingCase.id : 'case-001';

    // 3. Resolve provider
    let providerId = requestedProviderId;
    const existingProvider = await prisma.provider.findUnique({
      where: { id: providerId }
    });
    if (!existingProvider) {
      const newProv = await prisma.provider.create({
        data: {
          id: providerId,
          name: data.providerName || 'New Practice Provider',
          businessName: 'F&M Health & Wellness',
          status: 'ACTIVE',
          isPlaceholder: true
        }
      });
      providerId = newProv.id;
    }

    const noteType = data.type || data.noteType || 'JOSMIC_PAIN';

    // 4. Resolve and validate appointment/visit association
    const appointmentId = data.appointmentId || data.content?.appointmentId;
    if (appointmentId) {
      const targetApt = await prisma.appointment.findUnique({
        where: { id: appointmentId }
      });
      if (targetApt && targetApt.patientId !== patientId) {
        return res.status(400).json({ error: 'Validation Error: This appointment visit does not belong to the selected patient.' });
      }

      // Check if an existing note is already linked to this visit
      let existingVisitNote = null;
      if (data.id) {
        existingVisitNote = await prisma.clinicalNote.findUnique({
          where: { id: data.id }
        });
      }
      if (!existingVisitNote) {
        const candidateNotes = await prisma.clinicalNote.findMany({
          where: {
            patientId,
            OR: [
              { providerId },
              { noteType }
            ]
          }
        });
        existingVisitNote = candidateNotes.find(n => {
          const parsed = typeof n.content === 'string' ? (() => { try { return JSON.parse(n.content); } catch(e){ return {}; } })() : (n.content || {});
          return parsed.appointmentId === appointmentId || (n.title && n.title.includes(appointmentId));
        });
      }

      if (existingVisitNote) {
        if (!canUserAccessClinicalNote(req.user, existingVisitNote)) {
          return res.status(403).json({
            error: 'Access Denied: You are not authorized to modify this clinical note.',
            code: 'CLINICAL_NOTE_FORBIDDEN'
          });
        }
        if (existingVisitNote.status === 'SIGNED_LOCKED' && !data.isAddendum) {
          return res.status(403).json({ error: 'This visit clinical note is already electronically signed and locked. It cannot be overwritten.' });
        }
        // Update draft note for this visit
        const updatedVisitNote = await prisma.clinicalNote.update({
          where: { id: existingVisitNote.id },
          data: {
            title: data.title || existingVisitNote.title,
            date: data.date || existingVisitNote.date,
            status: data.status || existingVisitNote.status,
            author: data.author || existingVisitNote.author,
            soapSubjective: data.soapSubjective || (data.content?.presentingConcerns || ''),
            soapObjective: data.soapObjective || (data.content?.clinicalObservations || ''),
            soapAssessment: data.soapAssessment || (data.content?.assessment || ''),
            soapPlan: data.soapPlan || (data.content?.followUpPlan || ''),
            content: { ...(typeof existingVisitNote.content === 'object' ? existingVisitNote.content : {}), ...data.content, appointmentId }
          },
          include: {
            patient: { select: { firstName: true, lastName: true, selectedInjuryAreas: true } },
            provider: { select: { name: true } }
          }
        });
        return res.status(200).json(formatNote(updatedVisitNote));
      }
    }

    // If saving an AI_DOCTOR_NOTE, update existing note for this case if present
    if (noteType === 'AI_DOCTOR_NOTE' && validCaseId) {
      const existingDocNote = await prisma.clinicalNote.findFirst({
        where: {
          caseId: validCaseId,
          noteType: 'AI_DOCTOR_NOTE'
        }
      });

      if (existingDocNote) {
        const updated = await prisma.clinicalNote.update({
          where: { id: existingDocNote.id },
          data: {
            title: data.title || existingDocNote.title,
            status: data.status || existingDocNote.status,
            author: data.author || existingDocNote.author,
            soapSubjective: data.soapSubjective || (data.content?.presentingConcerns || ''),
            soapObjective: data.soapObjective || (data.content?.objectiveExam || ''),
            soapAssessment: data.soapAssessment || (data.content?.diagnosticImpression || ''),
            soapPlan: data.soapPlan || (data.content?.treatmentPlan || ''),
            content: data.content || existingDocNote.content
          },
          include: {
            patient: { select: { firstName: true, lastName: true, selectedInjuryAreas: true } },
            provider: { select: { name: true } }
          }
        });
        return res.status(200).json(formatNote(updated));
      }
    }

    const newNote = await prisma.clinicalNote.create({
      data: {
        id: generatedId,
        patientId: patientId,
        caseId: validCaseId,
        providerId: providerId,
        noteType: noteType,
        title: data.title || 'Clinical Evaluation Note',
        date: data.date || currentDateStr,
        status: data.status || 'DRAFT',
        author: data.author || 'Attending Clinician',
        soapSubjective: data.soapSubjective || (data.content?.['Subjective (HPI)'] || ''),
        soapObjective: data.soapObjective || (data.content?.['Objective Findings'] || ''),
        soapAssessment: data.soapAssessment || (data.content?.['Clinical Assessment'] || ''),
        soapPlan: data.soapPlan || (data.content?.['Treatment Plan'] || ''),
        content: data.content || {},
        addendums: []
      },
      include: {
        patient: { select: { firstName: true, lastName: true, selectedInjuryAreas: true } },
        provider: { select: { name: true } }
      }
    });

    return res.status(201).json(formatNote(newNote));
  } catch (error) {
    console.error('Error creating clinical note:', error);
    return res.status(500).json({ error: 'Failed to create clinical note draft.', details: error.message });
  }
};

/**
 * Sign and lock clinical note
 */
export const signNote = async (req, res) => {
  const { id } = req.params;
  const { signatureUrl, authorName } = req.body;

  if (!signatureUrl) {
    return res.status(400).json({ error: 'signatureUrl is required to sign note.' });
  }

  try {
    const existing = await prisma.clinicalNote.findUnique({
      where: { id }
    });

    if (!existing) {
      return res.status(404).json({ error: 'Clinical note not found.' });
    }

    if (!canUserAccessClinicalNote(req.user, existing)) {
      return res.status(403).json({
        error: 'Access Denied: You are not authorized to sign this clinical note.',
        code: 'CLINICAL_NOTE_FORBIDDEN'
      });
    }

    const updated = await prisma.clinicalNote.update({
      where: { id },
      data: {
        status: 'SIGNED_LOCKED',
        signatureUrl,
        signedBy: authorName || 'Authorized Physician',
        signedAt: new Date(),
        author: authorName || existing.author
      },
      include: {
        patient: { select: { firstName: true, lastName: true, selectedInjuryAreas: true } },
        provider: { select: { name: true } }
      }
    });

    return res.status(200).json(formatNote(updated));
  } catch (error) {
    console.error('Error signing clinical note:', error);
    return res.status(500).json({ error: 'Failed to sign clinical note.' });
  }
};

/**
 * Amend note adding addendums
 */
export const amendNote = async (req, res) => {
  const { id } = req.params;
  const { addendumText, authorName } = req.body;

  if (!addendumText) {
    return res.status(400).json({ error: 'addendumText is required to amend note.' });
  }

  try {
    const existing = await prisma.clinicalNote.findUnique({
      where: { id }
    });

    if (!existing) {
      return res.status(404).json({ error: 'Clinical note not found.' });
    }

    if (!canUserAccessClinicalNote(req.user, existing)) {
      return res.status(403).json({
        error: 'Access Denied: You are not authorized to amend this clinical note.',
        code: 'CLINICAL_NOTE_FORBIDDEN'
      });
    }

    const currentAddendums = typeof existing.addendums === 'string' 
      ? JSON.parse(existing.addendums) 
      : existing.addendums || [];

    const newAddendum = {
      id: `addendum-${Date.now()}`,
      timestamp: new Date().toLocaleString(),
      author: authorName || 'Clinician',
      text: addendumText
    };

    const updated = await prisma.clinicalNote.update({
      where: { id },
      data: {
        status: 'AMENDED',
        addendums: [...currentAddendums, newAddendum]
      },
      include: {
        patient: { select: { firstName: true, lastName: true, selectedInjuryAreas: true } },
        provider: { select: { name: true } }
      }
    });

    return res.status(200).json(formatNote(updated));
  } catch (error) {
    console.error('Error amending clinical note:', error);
    return res.status(500).json({ error: 'Failed to amend clinical note.' });
  }
};

/**
 * Generate an AI draft for a clinical form (grounded in the supplied records only)
 */
export const generateAiDraft = async (req, res) => {
  const promptType = req.body.promptType || req.body.noteType || req.body.type;
  const inputData = req.body.inputData || req.body;
  const requestedProviderId = req.body?.providerId || inputData?.providerId;

  if (!promptType) {
    return res.status(400).json({ error: 'promptType is required.' });
  }

  if (requestedProviderId && !canUserCreateClinicalNote(req.user, requestedProviderId, promptType)) {
    return res.status(403).json({
      error: 'Access Denied: You are not authorized to generate AI drafts for this provider.',
      code: 'CLINICAL_NOTE_CREATE_FORBIDDEN'
    });
  }

  const draft = await createDraft(promptType, inputData);
  if (draft.error) {
    return res.status(503).json({ error: draft.error });
  }

  return res.status(200).json({
    ...draft,
    disclaimer: 'AI-generated content is a draft and must be reviewed and approved by an authorized healthcare provider.',
    generatedAt: new Date().toLocaleTimeString()
  });
};

/**
 * Delete clinical note by ID
 */
export const deleteNote = async (req, res) => {
  const { id } = req.params;

  try {
    const existing = await prisma.clinicalNote.findUnique({
      where: { id }
    });

    if (!existing) {
      return res.status(404).json({ error: 'Clinical note not found.' });
    }

    if (!canUserAccessClinicalNote(req.user, existing)) {
      return res.status(403).json({
        error: 'Access Denied: You are not authorized to delete this clinical note.',
        code: 'CLINICAL_NOTE_FORBIDDEN'
      });
    }

    await prisma.clinicalNote.delete({
      where: { id }
    });

    return res.status(200).json({ message: 'Clinical note deleted successfully.' });
  } catch (error) {
    console.error('Error deleting clinical note:', error);
    return res.status(500).json({ error: 'Failed to delete clinical note.' });
  }
};

