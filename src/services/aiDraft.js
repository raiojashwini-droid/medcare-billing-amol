/**
 * AI drafting for clinical forms.
 * One rule for every form: only facts written in the supplied records. Nothing is ever pre-written.
 */

export const NOT_DOCUMENTED = 'Information not documented in selected records.';

const fields = (keys, type = 'string') => Object.fromEntries(keys.map((k) => [k, type]));
const sessions = (from, to) => fields(Array.from({ length: to - from + 1 }, (_, i) => `session${from + i}Text`));

const SCHEMAS = {
  DOCTOR_NOTE: fields(['chiefComplaint', 'subjectiveHistory', 'objectiveFindings', 'clinicalAssessment',
    'treatmentsAdministered', 'courseOfCare', 'treatmentPlan', 'followUp']),
  PAIN_MANAGEMENT: {
    chiefComplaint: 'string', conclusion: 'string', surgicalHistory: 'string', medications: 'string',
    allergies: 'string', medicationsOther: 'string', specialistReferral: 'string',
    painCurrent: 'number', painWorst: 'number', painBest: 'number',
    palpationTenderness: 'string', palpationMuscleSpasm: 'string', rom: 'string',
    neuroMotor: 'string', neuroSensory: 'string', neuroReflexes: 'string', followUp: 'string',
    ...fields(['painDescription', 'painLocations', 'aggravatingFactors', 'relievingFactors',
      'functionalLimitations', 'rosNeurologic', 'rosMusculoskeletal', 'diagnoses',
      'diagnosticsOrdered', 'interventions', 'restrictions'], 'list'),
    medicationClasses: 'list'
  },
  TPI_ASSESSMENT: {
    painScore: 'number', chiefComplaint: 'string', affectedMuscles: 'list',
    palpationFindings: 'string', treatmentPlan: 'string'
  },
  TPI_PROCEDURE: {
    preOpDiagnosis: 'string', medicationInjected: 'string', totalVolume: 'string',
    musclesInjected: 'muscles', procedureDescription: 'string'
  },
  TPI_REPORT: fields(['medicalNecessity', 'mriReview', 'medicationDosage', 'side', 'injectionCount',
    'injectionSites', 'toleranceAndFollowUp']),
  TECAR_REPORT: fields(['reasonAndSymptoms', 'examFindings', 'reasonForTecar', 'treatmentPlan']),
  TECAR_PROCEDURE: fields(['diagnosisText', 'anatomicalRegion', 'cetElectrodeSize', 'cetPower',
    'cetDuration', 'retElectrodeSize', 'retPower', 'retDuration', 'totalTreatmentTime', 'clinicalNotes']),
  ESWT_PROCEDURE: fields(['ptHx', 'treatmentAreas', 'barSetting', 'hzSetting', 'dose', 'totalWaves', 'bltCream']),
  DAVS_PROGRESS_NOTE: fields(['progressStatus', 'subjective', 'objective', 'plan']),
  COUNSELING_SESSION_NOTES: sessions(3, 8),
  COUNSELING_SESSION_NOTES_PART2: sessions(9, 16),
  COUNSELING_INDIVIDUAL_NOTE: fields(['subjective', 'mentalStatusExam', 'interventions',
    'progressAndResponse', 'planAndFollowUp', 'fullNoteText'])
};
SCHEMAS.COUNSELOR_PROGRESS_NOTE = SCHEMAS.COUNSELING_INDIVIDUAL_NOTE;

const stripImages = (k, v) => (typeof v === 'string' && v.startsWith('data:image') ? undefined : v);

const stripMeta = (s) => s.replace(/<!--\s*APPT_METADATA:[\s\S]*?-->/g, '').trim();

export const toNoteText = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return stripMeta(v);
  if (Array.isArray(v)) return v.map(toNoteText).filter(Boolean).join('\n');
  if (typeof v === 'object') {
    return Object.entries(v).map(([k, x]) => [k, toNoteText(x)]).filter(([, x]) => x)
      .map(([k, x]) => `${k}: ${x}`).join('\n');
  }
  return String(v);
};

export const compileRecords = (inputData = {}) => {
  const sections = [];
  if (typeof inputData.compiledDocumentation === 'string') sections.push(inputData.compiledDocumentation.trim());
  for (const [name, data] of Object.entries(inputData.context || {})) {
    if (!data) continue;
    const lines = typeof data === 'string' ? [data.trim()] : Object.entries(data)
      .filter(([k, v]) => v !== null && v !== undefined && v !== '' && stripImages(k, v) !== undefined)
      .map(([k, v]) => `• ${k}: ${typeof v === 'object' ? JSON.stringify(v, stripImages) : v}`);
    if (lines.length) sections.push(`=== DOCUMENT: ${name.toUpperCase()} ===\n${lines.join('\n')}`);
  }
  return stripMeta(sections.filter(Boolean).join('\n\n'));
};

/** Facts typed into the request itself (case details or what the clinician entered) */
const requestFacts = (inputData) => Object.entries(inputData)
  .filter(([k]) => !['context', 'compiledDocumentation', 'instructions', 'providerId'].includes(k))
  .map(([k, v]) => [k, toNoteText(v)])
  .filter(([, v]) => v)
  .map(([k, v]) => `• ${k}: ${v}`)
  .join('\n');

const describe = (type) => ({
  string: 'string', number: 'number or null', list: 'array of strings',
  muscles: 'array of {"muscle","side","volume"}'
}[type]);

export const buildPrompt = (promptType, inputData) => {
  const schema = SCHEMAS[promptType];
  const output = schema
    ? `Return ONLY a JSON object with exactly these keys:\n${Object.entries(schema).map(([k, t]) => `- "${k}": ${describe(t)}`).join('\n')}`
    : 'Return only the note text, without markdown.';
  return `You are a clinical documentation assistant drafting a ${promptType} for a clinician to review.

RULES
1. Use ONLY facts written in CASE FACTS and RECORDS below.
2. Never infer or invent symptoms, exam findings, pain scores, diagnoses, medications, doses, allergies, device settings, procedures, patient responses, improvement, dates or signatures.
3. If something is not written there, leave it empty: "" for strings, null for numbers, [] for arrays.
4. Do not describe a treatment or session as performed unless a record says it was performed.

${output}

CASE FACTS
${requestFacts(inputData) || '(none)'}

RECORDS
${compileRecords(inputData) || '(none)'}`;
};

/** Parses and validates an AI reply. Returns draft text, or null if unusable. */
export const normalizeDraft = (promptType, text) => {
  const clean = String(text || '').replace(/```(json)?/gi, '').trim();
  const schema = SCHEMAS[promptType];
  if (!schema) return clean || null;
  let parsed;
  try {
    parsed = JSON.parse(clean.match(/\{[\s\S]*\}/)[0]);
  } catch (e) {
    return null;
  }
  if (!Object.keys(schema).some((k) => k in parsed)) return null;
  const out = {};
  for (const [key, type] of Object.entries(schema)) {
    const v = parsed[key];
    if (type === 'number') out[key] = v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
    else if (type === 'list') out[key] = (Array.isArray(v) ? v : [v]).map(toNoteText).filter(Boolean);
    else if (type === 'muscles') {
      out[key] = (Array.isArray(v) ? v : []).filter((m) => m?.muscle)
        .map((m) => ({ muscle: toNoteText(m.muscle), side: toNoteText(m.side), volume: toNoteText(m.volume) }));
    } else out[key] = toNoteText(v);
  }
  if (promptType === 'DOCTOR_NOTE') {
    for (const key of Object.keys(out)) out[key] = out[key] || NOT_DOCUMENTED;
  }
  return JSON.stringify(out);
};

/** Without live AI only copy what is literally written. Returns null when that is not possible. */
export const documentedDraft = (promptType, inputData) => {
  const records = compileRecords(inputData);
  // Matches "• field: value" lines, never document titles
  const documented = (names) => records.match(new RegExp(`^• (?:${names}): (.+)$`, 'im'))?.[1].trim() || '';
  const diag = toNoteText(inputData.diagnosisCodes).replace(/\n/g, ', ');

  if (promptType === 'DOCTOR_NOTE') {
    const locations = toNoteText(inputData.painLocations).replace(/\n/g, ', ');
    const out = {
      chiefComplaint: toNoteText(inputData.chiefComplaint || inputData.complaints) || documented('chiefComplaint|presentingConcerns'),
      subjectiveHistory: toNoteText(inputData.painDescription) || documented('painDescription|subjective|hpi')
        || (locations ? `Symptoms localized to documented regions: ${locations}.` : ''),
      objectiveFindings: documented('reexamFindings|objectiveFindings|examFindings|objectiveExam|physicalExam|objective'),
      clinicalAssessment: documented('dischargeImpression|diagnosticImpression|permanentImpairment|assessment')
        || (diag ? `Documented diagnosis codes: ${diag}` : ''),
      treatmentsAdministered: documented('treatmentSummary|summaryOfTreatment|treatmentCompleted|treatmentsAdministered|treatmentProvided|procedureDescription'),
      courseOfCare: documented('progressNotes|progressStatus|outcome|courseOfCare|clinicalProgress|patientResponse'),
      treatmentPlan: documented('homeExerciseProgram|treatmentPlan|planOfCare|futureCare|goals|planFollowUp|plan'),
      followUp: documented('followUp|dischargeRecommendations|recommendations|prognosis')
    };
    for (const key of Object.keys(out)) out[key] = out[key] || NOT_DOCUMENTED;
    return JSON.stringify(out);
  }

  if (promptType === 'COUNSELING_INDIVIDUAL_NOTE' || promptType === 'COUNSELOR_PROGRESS_NOTE') {
    const join = (pairs) => pairs.map(([label, v]) => [label, toNoteText(v)]).filter(([, v]) => v)
      .map(([label, v]) => `${label}: ${v}`).join('\n');
    const out = {
      subjective: join([['Presenting concerns', inputData.presentingConcerns], ['Current symptoms', inputData.currentSymptoms], ['Patient report', inputData.patientReported]]),
      mentalStatusExam: join([['Observations', inputData.clinicalObservations]]),
      interventions: join([['Treatment provided', inputData.treatmentProvided]]),
      progressAndResponse: join([['Progress', inputData.progressSinceLastVisit], ['Patient response', inputData.patientResponse]]),
      planAndFollowUp: join([['Plan', inputData.followUpPlan], ['Notes', inputData.additionalNotes]])
    };
    out.fullNoteText = [['SUBJECTIVE', out.subjective], ['MENTAL STATUS', out.mentalStatusExam], ['INTERVENTIONS', out.interventions],
      ['PROGRESS & RESPONSE', out.progressAndResponse], ['PLAN', out.planAndFollowUp]]
      .filter(([, v]) => v).map(([h, v]) => `${h}:\n${v}`).join('\n\n');
    return JSON.stringify(out);
  }

  if (!SCHEMAS[promptType]) {
    const complaint = toNoteText(inputData.complaints);
    return [complaint && `Documented complaint: ${complaint}`, diag && `Documented diagnoses: ${diag}`].filter(Boolean).join('\n') || NOT_DOCUMENTED;
  }
  return null;
};

const callGemini = async (key, prompt) => {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + (process.env.GEMINI_MODEL || 'gemini-1.5-flash') + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return (await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text;
};

const callGroq = async (key, model, prompt, json) => {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
      ...(json && { response_format: { type: 'json_object' } })
    })
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return (await res.json())?.choices?.[0]?.message?.content;
};

/** Returns { draftText, model, warning? } or { error } */
export const createDraft = async (promptType, inputData = {}) => {
  const prompt = buildPrompt(promptType, inputData);
  const providers = [];
  if (process.env.GEMINI_API_KEY) providers.push(['Google Gemini (Live AI)', () => callGemini(process.env.GEMINI_API_KEY, prompt)]);
  if (process.env.GROQ_API_KEY) {
    const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
    providers.push([`Groq ${model} (Live AI)`, () => callGroq(process.env.GROQ_API_KEY, model, prompt, !!SCHEMAS[promptType])]);
  }

  for (const [model, call] of providers) {
    try {
      const draftText = normalizeDraft(promptType, await call());
      if (draftText) return { draftText, model };
      console.warn(`${model} returned an unusable reply for ${promptType}`);
    } catch (err) {
      console.warn(`${model} failed:`, err.message);
    }
  }

  const draftText = documentedDraft(promptType, inputData);
  if (!draftText) return { error: 'Live AI is not available right now. Nothing was filled; please try again or fill the form manually.' };
  return {
    draftText,
    model: 'Records copy (no AI)',
    warning: 'Live AI was not available. This draft only copies what is written in the records; review it carefully.'
  };
};
