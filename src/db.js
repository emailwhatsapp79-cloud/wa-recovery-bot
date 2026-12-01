// Tiny JSON-file database for accounts and invite codes.
// Writes are atomic (write temp file, then rename) so a crash can't corrupt it.
// For an invite-only service with tens of users this is plenty; it can be swapped
// for SQLite later without touching the rest of the app (only this file talks to disk).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('./config');

const FILE = path.join(DATA_DIR, 'db.json');
const BAK = FILE + '.bak';
let data = { users: [], invites: [] };

// Read + parse a db file. Returns the parsed object, or null if the file is
// missing, empty (0 bytes — the tell-tale sign of an unclean-reboot truncation)
// or unparseable.
function tryRead(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return null;            // empty/whitespace => treat as corrupt
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    return obj;
  } catch { return null; }
}

function load() {
  let loaded = tryRead(FILE);
  if (!loaded) {
    // db.json is missing/empty/corrupt. Before starting empty, fall back to the
    // last known-good snapshot (written after every successful load/save).
    const fromBak = tryRead(BAK);
    if (fs.existsSync(FILE)) {
      try { fs.copyFileSync(FILE, FILE + '.corrupt-' + Date.now()); } catch {}
    }
    if (fromBak) {
      loaded = fromBak;
      console.error('[db] db.json was empty/corrupt; recovered from db.json.bak (' +
        (fromBak.users ? fromBak.users.length : 0) + ' users).');
    } else {
      console.error('[db] db.json unreadable and no usable backup; started empty.');
    }
  }
  if (loaded) data = loaded;
  data.users ||= [];
  data.invites ||= [];
  data.requests ||= [];
  // Refresh the known-good snapshot whenever we have real data to protect.
  if (data.users.length) { try { writeFileAtomic(BAK); } catch {} }
}

// Atomic + durable write: write a temp file, fsync its contents to disk, rename
// it into place, then fsync the directory so the rename itself is durable.
// Without the fsyncs an unclean reboot can leave a zero-length file (the rename's
// metadata reaches disk but the data blocks do not) — which is how db.json got
// wiped on a reboot before.
function writeFileAtomic(target) {
  const tmp = target + '.tmp';
  const body = JSON.stringify(data, null, 2);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, body);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
  try {
    const dfd = fs.openSync(path.dirname(target), 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch {}
}

function save() {
  writeFileAtomic(FILE);
  // Keep a durable second copy so a future truncation is always recoverable.
  if (data.users && data.users.length) { try { writeFileAtomic(BAK); } catch {} }
}
load();

const id = () => crypto.randomBytes(8).toString('hex');
const norm = (e) => String(e || '').trim().toLowerCase();

// ---------- users ----------
function listUsers() { return data.users; }
function getUser(uid) { return data.users.find((u) => u.id === uid) || null; }
function getUserByEmail(email) { return data.users.find((u) => u.email === norm(email)) || null; }
function createUser({ email, passHash, isAdmin = false, invite = null }) {
  const u = {
    id: id(), email: norm(email), passHash, isAdmin, disabled: false,
    invite, createdAt: Date.now(), tokenVersion: 1, phone: null,
  };
  data.users.push(u); save(); return u;
}
function updateUser(uid, patch) {
  const u = getUser(uid); if (!u) return null;
  Object.assign(u, patch); save(); return u;
}
function deleteUser(uid) {
  data.users = data.users.filter((u) => u.id !== uid); save();
}
function hasAdmin() { return data.users.some((u) => u.isAdmin); }

// ---------- invites ----------
function makeCode() {
  // 10 chars, no look-alike letters (0/O, 1/I/L) so it's easy to type on a phone
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = '';
  const bytes = crypto.randomBytes(10);
  for (const b of bytes) s += abc[b % abc.length];
  return s.slice(0, 5) + '-' + s.slice(5);
}
function createInvite({ note = '', createdBy = null, admin = false, uses = 1 }) {
  const inv = { code: makeCode(), note: String(note).slice(0, 80), createdBy, admin, usesLeft: uses, createdAt: Date.now(), usedBy: [] };
  data.invites.push(inv); save(); return inv;
}
function listInvites() { return data.invites; }
function findInvite(code) {
  const c = String(code || '').trim().toUpperCase();
  return data.invites.find((i) => i.code === c && i.usesLeft > 0) || null;
}
function consumeInvite(code, userId) {
  const inv = findInvite(code); if (!inv) return null;
  inv.usesLeft -= 1; inv.usedBy.push(userId); save(); return inv;
}
function revokeInvite(code) {
  const inv = data.invites.find((i) => i.code === code);
  if (inv && inv.usesLeft > 0) { inv.usesLeft = 0; inv.revoked = true; inv.revokedAt = Date.now(); save(); }
}

// ---------- invite requests (people without a code asking for one) ----------
function listRequests() { return data.requests; }
function pendingRequestFor(phone) { return data.requests.find((r) => r.phone === phone && r.status === 'pending') || null; }
function addRequest({ name, phone }) {
  const r = { id: id(), name: String(name || '').trim().slice(0, 60), phone, status: 'pending', createdAt: Date.now() };
  data.requests.push(r);
  if (data.requests.length > 500) data.requests.splice(0, data.requests.length - 500);
  save(); return r;
}
function updateRequest(rid, patch) {
  const r = data.requests.find((x) => x.id === rid); if (!r) return null;
  Object.assign(r, patch, { updatedAt: Date.now() }); save(); return r;
}

module.exports = {
  listUsers, getUser, getUserByEmail, createUser, updateUser, deleteUser, hasAdmin,
  createInvite, listInvites, findInvite, consumeInvite, revokeInvite,
  listRequests, pendingRequestFor, addRequest, updateRequest,
};
