const NOTE = 'AI_DOCTORS_NOTE';
const LOCK = 'AI_DOCTORS_NOTE_LOCK';

const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v || {});
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Merges a partial clinicalDocStorage update field by field, and enforces the doctor note lock.
 * Returns { storage } or { error }.
 */
export const mergeClinicalStorage = (existingRaw, incoming, user) => {
  const existing = parse(existingRaw);
  const update = { ...parse(incoming) };
  const lock = existing[LOCK];

  if (lock?.locked) {
    // Only a Super Admin may unlock
    if (update[LOCK] && update[LOCK].locked === false) {
      if (user?.role !== 'Super Admin') return { error: 'Only a Super Admin can unlock this note.' };
    } else {
      delete update[LOCK];
    }
    const current = existing[NOTE] || {};
    const changesNote = Object.entries(update[NOTE] || {})
      .some(([k, v]) => JSON.stringify(v) !== JSON.stringify(current[k]));
    delete update[NOTE];
    // Other forms send the whole storage; only reject a request that was solely about the note
    if (changesNote && Object.keys(update).length === 0) {
      return { error: 'This Doctor\'s Note is finalized and locked.' };
    }
  } else if (update[LOCK]?.locked) {
    update[LOCK] = { locked: true, lockedBy: user?.email || user?.id || '', lockedAt: new Date().toISOString() };
  }

  const storage = { ...existing };
  for (const [key, value] of Object.entries(update)) {
    storage[key] = isObject(value) && isObject(storage[key]) ? { ...storage[key], ...value } : value;
  }
  return { storage };
};
