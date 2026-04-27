// ═══════════════════════════════════════════════════════════════════════
//  FarmBase — firebase.js  v2.1
//  Shared Firebase + Firestore + Auth helpers loaded by every page.
//  Logos are stored as base64 data URLs on the farm doc itself — no
//  Firebase Storage required (avoids the Blaze/paid plan).
//
//  ─── PASTE YOUR CONFIG HERE ──────────────────────────────────────────
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyD6AqAbeTDZsAmdr_AzrF2YfeceHOHc37c",
  authDomain: "farmbase-fb5c7.firebaseapp.com",
  projectId: "farmbase-fb5c7",
  storageBucket: "farmbase-fb5c7.firebasestorage.app",
  messagingSenderId: "1023735344030",
  appId: "1:1023735344030:web:1a1338e8b796d4d4ac848f"
};
// ─────────────────────────────────────────────────────────────────────

import { initializeApp }
  from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js';
import {
  getAuth, createUserWithEmailAndPassword,
  signInWithEmailAndPassword, signOut as fbAuthSignOut,
  onAuthStateChanged, updateProfile
} from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, updateDoc,
  collection, addDoc, getDocs, deleteDoc,
  query, where, orderBy, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js';

// ── Init ──────────────────────────────────────────────────────────────
const app  = initializeApp(FIREBASE_CONFIG);
const auth = getAuth(app);
const db   = getFirestore(app);

// ══════════════════════════════════════════════════════════════════════
//  AUTH
// ══════════════════════════════════════════════════════════════════════

/** Register a new owner. Creates Auth account + user doc (no farm yet). */
async function fbRegister({ name, email, password, phone, farmName, location, currency, farmType = 'poultry' }) {
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  await updateProfile(cred.user, { displayName: name });

  const curr = (currency || 'UGX').toUpperCase();

  await setDoc(doc(db, 'users', email), {
    name, email, phone,
    // Retained for backward compatibility with onboarding pre-fill
    farmName: farmName || '', location: location || '',
    currency: curr, farmType,
    role: 'owner',
    parentEmail: null,
    farmIds: [],
    activeFarmId: null,
    createdAt: serverTimestamp()
  });

  return cred.user;
}

/** Sign in with email + password. Returns merged profile object. */
async function fbSignIn(email, password) {
  const cred = await signInWithEmailAndPassword(auth, email.toLowerCase().trim(), password);
  const snap = await getDoc(doc(db, 'users', cred.user.email));
  if (!snap.exists()) throw new Error('User profile not found in database.');
  return { uid: cred.user.uid, ...snap.data() };
}

/** Sign out and clear session cache. */
async function fbSignOut() {
  await fbAuthSignOut(auth);
  try { sessionStorage.clear(); } catch(e) {}
}

/** Get user profile document. */
async function fbGetProfile(email) {
  const snap = await getDoc(doc(db, 'users', email));
  return snap.exists() ? snap.data() : null;
}

// ══════════════════════════════════════════════════════════════════════
//  SUB-USERS
// ══════════════════════════════════════════════════════════════════════

/**
 * Create a sub-user under an owner.
 * Firebase Web SDK quirk: createUserWithEmailAndPassword auto-signs-in the
 * new user, kicking the parent out. We re-authenticate the parent after.
 * The parent's current password must be supplied so we can restore their session.
 */
async function fbAddSubUser({ parentEmail, parentPassword, name, email, password, role = 'viewer', farmIds = [] }) {
  const parentSnap = await getDoc(doc(db, 'users', parentEmail));
  if (!parentSnap.exists()) throw new Error('Parent account not found.');
  const p = parentSnap.data();

  // Create the sub-user's auth account (this signs THEM in)
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  await updateProfile(cred.user, { displayName: name });

  // Write the sub-user's profile doc
  await setDoc(doc(db, 'users', email), {
    name, email, phone: '',
    farmName: p.farmName || '', location: p.location || '',
    currency: p.currency || 'UGX', farmType: p.farmType || 'poultry',
    role, parentEmail,
    farmIds: [...farmIds],
    activeFarmId: farmIds[0] || null,
    createdAt: serverTimestamp()
  });

  // Add the sub-user to the members[] array of every farm they were granted
  for (const farmId of farmIds) {
    await _addMemberToFarm(farmId, { email, role });
  }

  // Restore the parent's session
  await fbReauthParent(parentEmail, parentPassword);

  return { email, name, role, farmIds };
}

/** Update a sub-user's role, name, or farm access. */
async function fbUpdateSubUser(subEmail, { name, role, farmIds }) {
  const patch = { updatedAt: serverTimestamp() };
  if (typeof name === 'string') patch.name = name;
  if (typeof role === 'string') patch.role = role;
  if (Array.isArray(farmIds)) patch.farmIds = farmIds;
  await updateDoc(doc(db, 'users', subEmail), patch);

  // If farmIds or role changed, sync membership on each farm
  if (Array.isArray(farmIds) || typeof role === 'string') {
    const snap = await getDoc(doc(db, 'users', subEmail));
    const u = snap.data();
    const newIds = u.farmIds || [];

    // Find all farms currently listing this email as member (to detect removals)
    // Cheap approach: only touch the farms in newIds; if a farm was removed from
    // newIds we also need to strip membership there. Caller should pass the full
    // new list; we diff against the old farm docs via a secondary query below.
    const q = query(collection(db, 'farms'), where('ownerEmail', '==', u.parentEmail));
    const farms = await getDocs(q);
    for (const f of farms.docs) {
      const data = f.data();
      const has = (data.members || []).some(m => m.email === subEmail);
      const shouldHave = newIds.includes(f.id);
      if (shouldHave && !has) await _addMemberToFarm(f.id, { email: subEmail, role: u.role });
      if (!shouldHave && has) await _removeMemberFromFarm(f.id, subEmail);
      if (shouldHave && has && typeof role === 'string') {
        // Update role on the farm member entry
        const members = (data.members || []).map(m => m.email === subEmail ? { ...m, role: u.role } : m);
        await updateDoc(doc(db, 'farms', f.id), { members, updatedAt: serverTimestamp() });
      }
    }
  }
}

/** Delete a sub-user's profile doc and strip them from every farm's members. */
async function fbDeleteSubUser(subEmail) {
  const snap = await getDoc(doc(db, 'users', subEmail));
  if (snap.exists()) {
    const u = snap.data();
    for (const farmId of (u.farmIds || [])) {
      try { await _removeMemberFromFarm(farmId, subEmail); } catch(e) {}
    }
  }
  await deleteDoc(doc(db, 'users', subEmail));
  // Note: Firebase Auth account deletion needs Admin SDK; the auth entry remains
  // but the profile doc is gone so they lose all access on next sign-in.
}

/** List all sub-users under a parent email. */
async function fbListSubUsers(parentEmail) {
  const q    = query(collection(db, 'users'), where('parentEmail', '==', parentEmail));
  const snap = await getDocs(q);
  return snap.docs.map(d => d.data());
}

/** Sign out the current user and sign in the parent (used after sub-user creation). */
async function fbReauthParent(parentEmail, parentPassword) {
  await fbAuthSignOut(auth);
  try { sessionStorage.clear(); } catch(e) {}
  await signInWithEmailAndPassword(auth, parentEmail.toLowerCase().trim(), parentPassword);
}

// ══════════════════════════════════════════════════════════════════════
//  FARMS  (multi-farm per owner)
// ══════════════════════════════════════════════════════════════════════

/**
 * Default poultry bird types seeded onto every new farm. Settings page lets
 * owners add/edit/remove entries (Turkey, Quail, Guinea fowl, etc.) — and
 * opps.html populates its category selector from this same list.
 */
const DEFAULT_BIRD_TYPES = [
  { id: 'layer',   name: 'Layer',   icon: 'fa-egg' },
  { id: 'broiler', name: 'Broiler', icon: 'fa-drumstick-bite' },
  { id: 'duck',    name: 'Duck',    icon: 'fa-feather' }
];

function _newFarmId() {
  return 'f_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

/** Create a new farm under an owner. Returns farmId. */
async function fbCreateFarm(ownerEmail, data = {}) {
  const farmId = data.id || _newFarmId();
  const farmDoc = {
    id: farmId,
    name: data.name || 'My Farm',
    ownerEmail,
    location: data.location || '',
    currency: (data.currency || 'UGX').toUpperCase(),
    type: data.type || 'mixed',
    logoUrl: data.logoUrl || '',
    logoPath: data.logoPath || '',
    sections: data.sections || [],
    batches:  data.batches  || [],
    ratios:   data.ratios   || [],
    birdTypes: Array.isArray(data.birdTypes) && data.birdTypes.length
                 ? data.birdTypes
                 : DEFAULT_BIRD_TYPES.map(t => ({ ...t })),
    batchIngredients: data.batchIngredients || {},
    members: [{ email: ownerEmail, role: 'owner' }],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
  await setDoc(doc(db, 'farms', farmId), farmDoc, { merge: true });

  // Append to owner's farmIds and set as active if first
  const uSnap = await getDoc(doc(db, 'users', ownerEmail));
  const u = uSnap.exists() ? uSnap.data() : {};
  const farmIds = Array.from(new Set([...(u.farmIds || []), farmId]));
  const activeFarmId = u.activeFarmId || farmId;
  await setDoc(doc(db, 'users', ownerEmail), { farmIds, activeFarmId }, { merge: true });

  invalidateFarmCache(farmId);
  try { sessionStorage.removeItem('fb_farms_' + ownerEmail); } catch(e) {}
  return farmId;
}

/** Load a single farm doc by farmId. */
async function fbGetFarmById(farmId) {
  if (!farmId) return null;
  const snap = await getDoc(doc(db, 'farms', farmId));
  return snap.exists() ? { id: farmId, ...snap.data() } : null;
}

/** Load every farm in a user's farmIds list. */
async function fbListFarmsForUser(email) {
  const uSnap = await getDoc(doc(db, 'users', email));
  if (!uSnap.exists()) return [];
  const farmIds = uSnap.data().farmIds || [];
  const farms = await Promise.all(farmIds.map(id => fbGetFarmById(id)));
  return farms.filter(f => f);
}

/** Set the user's active farm. */
async function fbSetActiveFarm(email, farmId) {
  await updateDoc(doc(db, 'users', email), { activeFarmId: farmId });
  try { sessionStorage.removeItem('fb_activeFarm_' + email); } catch(e) {}
}

/** Merge-update a farm doc. */
async function fbUpdateFarm(farmId, data) {
  if (!farmId) throw new Error('fbUpdateFarm: farmId required');
  await setDoc(
    doc(db, 'farms', farmId),
    { ...data, updatedAt: serverTimestamp() },
    { merge: true }
  );
  invalidateFarmCache(farmId);
}

/** Delete a farm and strip it from every member's farmIds. */
async function fbDeleteFarm(farmId) {
  const snap = await getDoc(doc(db, 'farms', farmId));
  if (!snap.exists()) return;
  const farm = snap.data();

  // Strip farmId from every member's user doc
  for (const m of (farm.members || [])) {
    try {
      const uSnap = await getDoc(doc(db, 'users', m.email));
      if (!uSnap.exists()) continue;
      const u = uSnap.data();
      const newIds = (u.farmIds || []).filter(id => id !== farmId);
      const newActive = u.activeFarmId === farmId ? (newIds[0] || null) : u.activeFarmId;
      await updateDoc(doc(db, 'users', m.email), {
        farmIds: newIds,
        activeFarmId: newActive
      });
    } catch(e) { console.warn('fbDeleteFarm user-strip failed for', m.email, e); }
  }

  // Delete the farm doc itself (subcollections stay — would need Admin SDK to cascade)
  await deleteDoc(doc(db, 'farms', farmId));
  invalidateFarmCache(farmId);
}

// Legacy aliases kept so existing pages keep working. farmIdOrEmail is the
// same path segment — for migrated owners it's their email; for new farms, a
// generated id.
async function fbGetFarm(farmIdOrEmail)        { return fbGetFarmById(farmIdOrEmail); }
async function fbSaveFarm(farmIdOrEmail, data) { return fbUpdateFarm(farmIdOrEmail, data); }

// ══════════════════════════════════════════════════════════════════════
//  FARM MEMBERSHIP HELPERS (internal)
// ══════════════════════════════════════════════════════════════════════

async function _addMemberToFarm(farmId, { email, role }) {
  const snap = await getDoc(doc(db, 'farms', farmId));
  if (!snap.exists()) return;
  const data = snap.data();
  const members = (data.members || []).filter(m => m.email !== email);
  members.push({ email, role });
  await updateDoc(doc(db, 'farms', farmId), { members, updatedAt: serverTimestamp() });
  invalidateFarmCache(farmId);
}

async function _removeMemberFromFarm(farmId, email) {
  const snap = await getDoc(doc(db, 'farms', farmId));
  if (!snap.exists()) return;
  const members = (snap.data().members || []).filter(m => m.email !== email);
  await updateDoc(doc(db, 'farms', farmId), { members, updatedAt: serverTimestamp() });
  invalidateFarmCache(farmId);
}

// ══════════════════════════════════════════════════════════════════════
//  LOGOS  (no Firebase Storage required — base64 in the farm doc)
// ══════════════════════════════════════════════════════════════════════

/** Resize an image file to a max square of `maxDim` and return a JPEG data URL. */
async function _resizeToDataUrl(file, maxDim = 384, quality = 0.82) {
  const bitmap = await createImageBitmap(file);
  const { width, height } = bitmap;
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.max(1, Math.round(width  * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', quality);
}

/**
 * "Upload" a logo for a farm — actually just resizes to a small base64 JPEG
 * and returns it. Caller writes it to the farm doc's logoUrl field.
 * Returns { url, path } for backwards compat; path is always ''.
 */
async function fbUploadLogo(farmId, file) {
  if (!farmId) throw new Error('fbUploadLogo: farmId required');
  if (!file)   throw new Error('fbUploadLogo: file required');
  const url = await _resizeToDataUrl(file, 384, 0.82);
  // Sanity: a 384px JPEG at q=0.82 is typically <70KB (base64 ~95KB).
  // Firestore single-doc limit is 1 MiB. Warn loudly if we somehow exceed 500KB.
  if (url.length > 500 * 1024) {
    console.warn('[fbUploadLogo] logo data URL is', url.length, 'bytes — consider a smaller image.');
  }
  return { url, path: '' };
}

/** No-op kept for backwards compatibility. With base64 logos there's nothing to delete remotely. */
async function fbDeleteLogo(_path) { return; }

// ══════════════════════════════════════════════════════════════════════
//  DATA COLLECTIONS  (eggs, sales, opps, tasks)
//  Path: farms/{farmId}/{collName}
//  NOTE: the first arg is named `farmIdOrEmail` for backward compat — any
//  existing call site passing `farmEmail` keeps working because requireAuth
//  now returns farmEmail === farmId.
// ══════════════════════════════════════════════════════════════════════

async function fbAdd(farmIdOrEmail, collName, data) {
  const ref = await addDoc(
    collection(db, 'farms', farmIdOrEmail, collName),
    { ...data, createdAt: serverTimestamp() }
  );
  return ref.id;
}

async function fbGetAll(farmIdOrEmail, collName) {
  const q    = query(
    collection(db, 'farms', farmIdOrEmail, collName),
    orderBy('createdAt', 'desc')
  );
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

async function fbUpdate(farmIdOrEmail, collName, docId, data) {
  await updateDoc(
    doc(db, 'farms', farmIdOrEmail, collName, docId),
    { ...data, updatedAt: serverTimestamp() }
  );
}

async function fbDelete(farmIdOrEmail, collName, docId) {
  await deleteDoc(doc(db, 'farms', farmIdOrEmail, collName, docId));
}

// ══════════════════════════════════════════════════════════════════════
//  SESSION CACHE
// ══════════════════════════════════════════════════════════════════════

function cacheSet(key, val) {
  try { sessionStorage.setItem('fb_' + key, JSON.stringify(val)); } catch(e) {}
}
function cacheGet(key) {
  try { return JSON.parse(sessionStorage.getItem('fb_' + key) || 'null'); } catch(e) { return null; }
}

async function getOrFetchFarm(farmId) {
  const hit = cacheGet('farm_' + farmId);
  if (hit) return hit;
  const farm = await fbGetFarmById(farmId);
  if (farm) cacheSet('farm_' + farmId, farm);
  return farm;
}

function invalidateFarmCache(farmId) {
  try { sessionStorage.removeItem('fb_farm_' + farmId); } catch(e) {}
}

// ══════════════════════════════════════════════════════════════════════
//  MIGRATION — legacy single-farm owners get farmIds / activeFarmId
// ══════════════════════════════════════════════════════════════════════

/**
 * One-shot: for users whose profile has no farmIds but who own a legacy
 * farms/{email} doc, adopt that doc as their first farm. No data is moved —
 * the existing doc becomes the new-schema farm. Subcollections under
 * farms/{email}/* stay reachable because the farmId is the same email string.
 */
async function fbMigrateLegacyFarm(email) {
  try {
    const uSnap = await getDoc(doc(db, 'users', email));
    if (!uSnap.exists()) return;
    const u = uSnap.data();
    if (Array.isArray(u.farmIds) && u.farmIds.length > 0) return; // already migrated

    const fSnap = await getDoc(doc(db, 'farms', email));
    if (!fSnap.exists()) {
      // No legacy farm — just initialize the empty arrays so the UI knows
      await setDoc(doc(db, 'users', email), { farmIds: [], activeFarmId: null }, { merge: true });
      return;
    }
    const legacy = fSnap.data();
    const patch = {
      id: email,
      ownerEmail: u.parentEmail || email,
      members: [{ email: u.parentEmail || email, role: 'owner' }],
      updatedAt: serverTimestamp()
    };
    await setDoc(doc(db, 'farms', email), patch, { merge: true });
    await setDoc(doc(db, 'users', email), {
      farmIds: [email],
      activeFarmId: email
    }, { merge: true });
  } catch(e) {
    console.warn('[fbMigrateLegacyFarm]', e);
  }
}

// ══════════════════════════════════════════════════════════════════════
//  AUTH GUARD
// ══════════════════════════════════════════════════════════════════════

function requireAuth(onReady) {
  const unsub = onAuthStateChanged(auth, async (user) => {
    unsub();
    if (!user) { window.location.href = 'index.html'; return; }

    try {
      const email = user.email;
      await fbMigrateLegacyFarm(email);

      const profile = await fbGetProfile(email);
      if (!profile) { window.location.href = 'index.html'; return; }

      const farmIds = profile.farmIds || [];
      const activeFarmId = profile.activeFarmId && farmIds.includes(profile.activeFarmId)
        ? profile.activeFarmId
        : (farmIds[0] || null);

      const currentPath = window.location.pathname;
      const isOnboarding = currentPath.includes('onboarding.html');

      if (!activeFarmId && profile.role === 'owner' && !isOnboarding) {
        window.location.href = 'onboarding.html';
        return;
      }

      let farm = {};
      let allFarms = [];
      if (activeFarmId) {
        farm = (await getOrFetchFarm(activeFarmId)) || {};
      }
      if (farmIds.length) {
        allFarms = (await Promise.all(farmIds.map(id => fbGetFarmById(id)))).filter(f => f);
      }

      const member = (farm.members || []).find(m => m.email === email);
      const isOwner = (farm.ownerEmail === email) || profile.role === 'owner';
      const roleOnFarm = member ? member.role : (isOwner ? 'owner' : (profile.role || 'viewer'));

      onReady({
        user, profile, farm,
        farmId: activeFarmId,
        farmEmail: activeFarmId, // legacy alias
        allFarms, isOwner, roleOnFarm
      });
    } catch(err) {
      console.error('[requireAuth]', err && err.message);
      window.location.href = 'index.html';
    }
  });
}

// ══════════════════════════════════════════════════════════════════════
//  FORMAT HELPERS
// ══════════════════════════════════════════════════════════════════════

function formatCurrency(n, farm) {
  const curr = (farm && farm.currency) ? farm.currency : 'UGX';
  if (n === null || n === undefined || n === '') return '—';
  return curr + ' ' + Number(n).toLocaleString(undefined, { maximumFractionDigits: 0 });
}

function formatDate(d) {
  if (!d) return '—';
  if (d && typeof d.toDate === 'function') d = d.toDate();
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  if (d instanceof Date && !isNaN(d))
    return d.getDate() + '-' + months[d.getMonth()] + '-' + d.getFullYear();
  if (typeof d === 'string') {
    try { const p = new Date(d); if (!isNaN(p)) return formatDate(p); } catch(e) {}
  }
  return String(d);
}

export {
  auth, db,
  // Auth
  fbRegister, fbSignIn, fbSignOut, fbGetProfile,
  // Sub-users
  fbAddSubUser, fbDeleteSubUser, fbListSubUsers, fbUpdateSubUser, fbReauthParent,
  // Farms
  fbGetFarm, fbSaveFarm, fbGetFarmById,
  fbCreateFarm, fbListFarmsForUser, fbSetActiveFarm, fbUpdateFarm, fbDeleteFarm,
  fbUploadLogo, fbDeleteLogo,
  // Data collections
  fbAdd, fbGetAll, fbUpdate, fbDelete,
  // Cache
  cacheSet, cacheGet, getOrFetchFarm, invalidateFarmCache,
  // Migration
  fbMigrateLegacyFarm,
  // Guard
  requireAuth,
  // Format
  formatCurrency, formatDate,
  // Schema seeds
  DEFAULT_BIRD_TYPES
};
