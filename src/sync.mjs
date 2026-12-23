import { RelayError } from './errors.mjs';
import { digest, loadState, saveState } from './state.mjs';

// The router reuses indices. Include timestamp and content, never read/unread state.
export function identity(phone, row) {
  if (
    row == null
    || !/^\d+$/.test(String(row.index))
    || typeof row.date !== 'string'
    || !row.date.trim()
    || typeof row.content !== 'string'
  ) {
    throw new RelayError('FORMAT');
  }
  return digest(phone, String(row.index), row.date, row.content);
}

export function isIncoming(row) {
  if (['2', '4'].includes(String(row.smstat)) || ['7', '8'].includes(String(row.smstype))) return false;
  if (row.curbox == null) throw new RelayError('FORMAT');
  return String(row.curbox) === '0';
}

// No on-disk outbox of private messages. Previous heads stay in place until every
// pending message is acknowledged, while acknowledged IDs persist individually.
export async function syncOnce(reader, stateFile, send, { check = false, full = false, maxSeen = 5000 } = {}) {
  const prior = loadState(stateFile);
  const seen = prior?.seen ?? new Set();
  const activeIds = full ? new Set() : null;
  const heads = {};
  const contacts = await reader.contacts();
  if (!Array.isArray(contacts)) throw new RelayError('CHANGED');
  const batch = new Map();
  let scanned = 0;

  for (const head of contacts) {
    const phone = head?.phone;
    if (typeof phone !== 'string' || !phone.trim()) throw new RelayError('FORMAT');
    const key = digest(phone);
    if (Object.hasOwn(heads, key)) throw new RelayError('CHANGED');
    heads[key] = identity(phone, head);
    if (!check && !full && prior?.heads[key] === heads[key]) continue;
    const rows = await reader.thread(phone);
    if (!Array.isArray(rows) || !rows.length) throw new RelayError('CHANGED');
    for (const row of rows) {
      if (!isIncoming(row)) continue;
      const id = identity(phone, row);
      scanned++;
      if (activeIds) activeIds.add(id);
      if (!seen.has(id)) {
        batch.set(id, { phone, text: row.content, date: row.date, index: Number(row.index) });
      }
    }
  }

  const counts = { contacts: contacts.length, scanned, baseline: !prior, delivered: 0 };
  if (check) return counts;
  if (!prior) {
    // Never turn a partially read inbox into a baseline.
    saveState(stateFile, new Set(batch.keys()), heads, { maxSeen, activeIds });
    return counts;
  }

  const ordered = [...batch].sort((a, b) => a[1].date.localeCompare(b[1].date) || (a[1].index - b[1].index));
  for (const [id, message] of ordered) {
    await send(message);
    seen.add(id);
    saveState(stateFile, seen, prior.heads, { maxSeen });
    counts.delivered++;
  }

  if (JSON.stringify(heads) !== JSON.stringify(prior.heads) || (activeIds && seen.size > maxSeen)) {
    saveState(stateFile, seen, heads, { maxSeen, activeIds });
  }
  return counts;
}
