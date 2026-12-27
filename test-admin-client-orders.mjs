// Tests HTTP authentifiés de GET /admin/users/:uid/orders
// (routes/adminClientOrders.js). Émulateurs locaux demo-no-project uniquement.
//
// Garde-fous de sécurité :
// - Refus si MISSODORA_ENV n'est pas test, si le projet n'est pas demo-no-project,
//   si Firestore/Auth ne pointent pas vers 127.0.0.1:8180 / 127.0.0.1:9199,
//   si GOOGLE_APPLICATION_CREDENTIALS est présent, ou si la clé Stripe n'est
//   pas une sk_test_ (sk_live_ refusée).
// - Inventaire Auth préalable : aucun UID temporaire en collision, aucune
//   suppression d'un compte préexistant.
// - Documents Firestore créés et supprimés uniquement par identifiant explicite.
// - Aucune donnée de production, aucun changement du comportement serveur.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.METADATA_SERVER_DETECTION = 'none';
const googleApplicationCredentialsInitial = process.env.GOOGLE_APPLICATION_CREDENTIALS;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const dossier = path.dirname(fileURLToPath(import.meta.url));
const port = '10006';
// Aligné sur TAILLE_PAGE_COMMANDES_CLIENT dans server.js (non importé exprès).
const TAILLE_PAGE = 100;
const NB_DATEES = 105;
const NB_SANS_DATE = 105;

function arret(message) {
  console.error(`SECURITE : ${message}`);
  process.exit(2);
}

if (process.env.MISSODORA_ENV !== 'test') arret('MISSODORA_ENV doit valoir test.');
if (process.env.GCLOUD_PROJECT !== 'demo-no-project') {
  arret('GCLOUD_PROJECT doit valoir demo-no-project.');
}
if (process.env.GOOGLE_CLOUD_PROJECT !== 'demo-no-project') {
  arret('GOOGLE_CLOUD_PROJECT doit valoir demo-no-project.');
}
if (process.env.FIREBASE_PROJECT_ID !== 'demo-no-project') {
  arret('FIREBASE_PROJECT_ID doit valoir demo-no-project.');
}
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8180') {
  arret('Firestore Emulator inattendu.');
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9199') {
  arret('Auth Emulator inattendu.');
}
if (googleApplicationCredentialsInitial !== undefined) {
  arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
}
if (!String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_')) {
  arret('la cle Stripe factice sk_test_ est absente.');
}
if (String(process.env.STRIPE_SECRET_KEY).startsWith('sk_live_')) {
  arret('une cle Stripe live est refusee.');
}

const resultats = [];
let enfant = null;
let db = null;
let auth = null;
let journal = [];
let uidAdmin = null;
let uidClient = null;
let uidDate = null;
let uidSansDate = null;
let uidAutre = null;
let tokenAdmin = null;
let tokenClient = null;
let nettoyageOk = false;
const detailsNettoyage = [];
const uidsCrees = new Set();
const comptesPreexistants = new Map();
const docsCommandesCrees = [];

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? '[OK]' : '[ECHEC]'} ${nom}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

function verifier(nom, fn) {
  try {
    const detail = fn();
    noter(nom, true, typeof detail === 'string' ? detail : '');
  } catch (error) {
    noter(nom, false, error.message);
  }
}

function encoderCurseur(curseur) {
  return Buffer.from(JSON.stringify(curseur), 'utf8').toString('base64url');
}

function decoderCurseur(valeur) {
  return JSON.parse(Buffer.from(String(valeur), 'base64url').toString('utf8'));
}

function triDateDescPuisIdDesc(a, b) {
  const delta = b.createdAt.getTime() - a.createdAt.getTime();
  if (delta !== 0) return delta;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function triIdAsc(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function idsUniques(ids) {
  return new Set(ids).size === ids.length;
}

function corpsCommande(uid, extras = {}) {
  const articles = extras.articles || [
    { productId: '101', quantite: 1, prix: 12.5 },
  ];
  const corps = {
    userId: uid,
    statut: extras.statut || 'payée',
    total: extras.total ?? 12.5,
    montantRecalcule: extras.montantRecalcule ?? 1250,
    reductionAppliquee: extras.reductionAppliquee ?? 0,
    codePromo: extras.codePromo ?? null,
    articles,
    adresseLivraison: extras.adresseLivraison ?? { ville: 'Paris', pays: 'FR' },
    stripePaymentIntentId: extras.stripePaymentIntentId ?? 'pi_test_client_orders',
    stripePaymentStatus: extras.stripePaymentStatus ?? 'succeeded',
    datePaiement: extras.datePaiement ?? new Date('2026-06-15T10:00:00.000Z'),
    updatedAt: extras.updatedAt ?? new Date('2026-06-15T10:05:00.000Z'),
  };
  if (!extras.sansDate) {
    corps.createdAt = extras.createdAt ?? new Date('2026-06-15T10:00:00.000Z');
  }
  return corps;
}

async function lireTexte(url) {
  const response = await fetch(url);
  return { status: response.status, texte: await response.text() };
}

async function verifierEmulateurs() {
  let firestore;
  let authReponse;
  try {
    firestore = await lireTexte('http://127.0.0.1:8180/');
    authReponse = await lireTexte('http://127.0.0.1:9199/');
  } catch (error) {
    arret(`emulateurs injoignables : ${error.message}`);
  }
  if (firestore.status !== 200 || !firestore.texte.includes('Ok')) {
    arret('le port 8180 ne repond pas comme l emulateur Firestore.');
  }
  if (authReponse.status !== 200 || !authReponse.texte.includes('authEmulator')) {
    arret('le port 9199 ne repond pas comme l emulateur Auth.');
  }
}

function portOccupe() {
  return new Promise((resolve, reject) => {
    const serveur = net.createServer();
    serveur.once('error', (error) => {
      if (error.code === 'EADDRINUSE') resolve(true);
      else reject(error);
    });
    serveur.listen(Number(port), '127.0.0.1', () => {
      serveur.close(() => resolve(false));
    });
  });
}

function attendreSante(processus) {
  return new Promise((resolve, reject) => {
    let termine = false;
    let timer;
    let expiration;
    const fin = (erreur) => {
      if (termine) return;
      termine = true;
      clearInterval(timer);
      clearTimeout(expiration);
      if (erreur) reject(erreur);
      else resolve();
    };
    expiration = setTimeout(() => {
      fin(new Error('sante HTTP indisponible'));
    }, 20000);
    timer = setInterval(async () => {
      if (termine) return;
      if (processus.exitCode !== null) {
        fin(new Error('le serveur s est arrete'));
        return;
      }
      try {
        const sante = await lireTexte(`http://127.0.0.1:${port}/health`);
        if (termine) return;
        if (sante.status === 200) fin();
      } catch (_) {
        // encore en demarrage
      }
    }, 200);
  });
}

function arreterServeur(processus) {
  if (!processus) return Promise.resolve();
  if (processus.exitCode !== null || processus.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let termine = false;
    let premierDelai;
    let secondDelai;
    const fin = (erreur) => {
      if (termine) return;
      termine = true;
      clearTimeout(premierDelai);
      clearTimeout(secondDelai);
      if (erreur) reject(erreur);
      else resolve();
    };
    processus.once('exit', () => fin());
    if (processus.exitCode !== null || processus.signalCode !== null) {
      fin();
      return;
    }
    processus.kill();
    premierDelai = setTimeout(() => {
      try { processus.kill('SIGKILL'); } catch (_) { /* deja arrete */ }
    }, 5000);
    secondDelai = setTimeout(() => {
      fin(new Error('le processus enfant ne s est pas arrete'));
    }, 10000);
  });
}

async function inventorierComptesAuth() {
  let pageToken;
  do {
    const page = await auth.listUsers(1000, pageToken);
    for (const user of page.users) {
      comptesPreexistants.set(user.uid, {
        disabled: user.disabled === true,
        tokensValidAfterTime: user.tokensValidAfterTime || null,
      });
    }
    pageToken = page.pageToken;
  } while (pageToken);
}

async function creerCompte({ uid, email, admin = false }) {
  if (comptesPreexistants.has(uid)) {
    throw new Error(`UID temporaire en collision avec un compte preexistant : ${uid}`);
  }
  if (uidsCrees.has(uid)) {
    throw new Error(`UID temporaire deja cree : ${uid}`);
  }
  await auth.createUser({ uid, email });
  uidsCrees.add(uid);
  if (admin) {
    await auth.setCustomUserClaims(uid, { admin: true });
    const verifie = await auth.getUser(uid);
    if (verifie.customClaims?.admin !== true) {
      throw new Error(`claim admin absent pour ${uid}`);
    }
  }
  return auth.getUser(uid);
}

async function jetonPour(uid) {
  const jetonPersonnalise = await auth.createCustomToken(uid);
  const echange = await fetch(
    'http://127.0.0.1:9199/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-no-project',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: jetonPersonnalise, returnSecureToken: true }),
    }
  );
  const corps = await echange.json();
  if (!echange.ok || !corps.idToken) {
    throw new Error(`jeton refuse pour ${uid}`);
  }
  return corps;
}

async function appel(methode, chemin, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`http://127.0.0.1:${port}${chemin}`, {
    method: methode,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const texte = await response.text();
  let json = null;
  if (texte) {
    try {
      json = JSON.parse(texte);
    } catch {
      json = { brut: texte.slice(0, 200) };
    }
  }
  return { status: response.status, json };
}

function cheminCommandes(uid, cursor) {
  const base = `/admin/users/${encodeURIComponent(uid)}/orders`;
  if (!cursor) return base;
  return `${base}?cursor=${encodeURIComponent(cursor)}`;
}

async function etapeNettoyage(nom, action) {
  try {
    await action();
    detailsNettoyage.push(`${nom}: ok`);
    return true;
  } catch (error) {
    detailsNettoyage.push(`${nom}: echec (${error.message})`);
    return false;
  }
}

async function supprimerUtilisateur(uid) {
  if (!auth || !uid) return;
  if (comptesPreexistants.has(uid)) {
    throw new Error(`refus de supprimer un compte preexistant : ${uid}`);
  }
  if (!uidsCrees.has(uid)) return;
  try {
    await auth.deleteUser(uid);
    uidsCrees.delete(uid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    uidsCrees.delete(uid);
  }
}

async function assurerDocumentsAbsents(ids) {
  for (let i = 0; i < ids.length; i += 100) {
    const lot = ids.slice(i, i + 100);
    const refs = lot.map((id) => db.collection('commandes').doc(id));
    const snaps = await db.getAll(...refs);
    const collisions = snaps.filter((snap) => snap.exists).map((snap) => snap.id);
    if (collisions.length) {
      throw new Error(`documents Firestore preexistants : ${collisions.join(', ')}`);
    }
  }
}

async function ecrireCommandes(documents) {
  const ids = documents.map((doc) => doc.id);
  await assurerDocumentsAbsents(ids);
  for (let i = 0; i < documents.length; i += 400) {
    const lot = documents.slice(i, i + 400);
    const batch = db.batch();
    for (const doc of lot) {
      docsCommandesCrees.push(doc.id);
      batch.set(db.collection('commandes').doc(doc.id), doc.data);
    }
    await batch.commit();
  }
}

async function journalContient(texte, delaiMs = 2000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (journal.join('').includes(texte)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return journal.join('').includes(texte);
}

function assertPageStructuree(reponse, uid, { minCount = 0, maxCount = TAILLE_PAGE } = {}) {
  assert.equal(reponse.status, 200, `HTTP ${reponse.status}`);
  assert.equal(reponse.json?.success, true);
  assert.equal(reponse.json?.userId, uid);
  assert.ok(Array.isArray(reponse.json?.orders), 'orders absent');
  assert.equal(reponse.json.count, reponse.json.orders.length);
  assert.ok(
    reponse.json.count >= minCount && reponse.json.count <= maxCount,
    `count=${reponse.json.count} hors [${minCount}, ${maxCount}]`
  );
  assert.ok(
    reponse.json.nextCursor === null || typeof reponse.json.nextCursor === 'string',
    'nextCursor invalide'
  );
}

try {
  await verifierEmulateurs();
  if (await portOccupe()) arret(`le port ${port} est deja occupe.`);

  const { initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getAuth } = await import('firebase-admin/auth');
  initializeApp({ projectId: 'demo-no-project' });
  db = getFirestore();
  auth = getAuth();

  await inventorierComptesAuth();

  const envServeur = {
    ...process.env,
    METADATA_SERVER_DETECTION: 'none',
    MISSODORA_ENV: 'test',
    MISSODORA_STRIPE_SIMULE: 'emulator',
    GCLOUD_PROJECT: 'demo-no-project',
    GOOGLE_CLOUD_PROJECT: 'demo-no-project',
    FIREBASE_PROJECT_ID: 'demo-no-project',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8180',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9199',
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    PORT: port,
  };
  delete envServeur.GOOGLE_APPLICATION_CREDENTIALS;

  enfant = spawn(process.execPath, ['server.js'], {
    cwd: dossier,
    env: envServeur,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  enfant.stdout.on('data', (morceau) => journal.push(String(morceau)));
  enfant.stderr.on('data', (morceau) => journal.push(String(morceau)));
  await attendreSante(enfant);

  const suffixe = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  uidAdmin = `tcoa${suffixe}`;
  uidClient = `tcoc${suffixe}`;
  uidDate = `tcod${suffixe}`;
  uidSansDate = `tcou${suffixe}`;
  uidAutre = `tcob${suffixe}`;

  await creerCompte({ uid: uidAdmin, email: `${uidAdmin}@test.local`, admin: true });
  await creerCompte({ uid: uidClient, email: `${uidClient}@test.local`, admin: false });
  await creerCompte({ uid: uidDate, email: `${uidDate}@test.local`, admin: false });
  await creerCompte({ uid: uidSansDate, email: `${uidSansDate}@test.local`, admin: false });
  await creerCompte({ uid: uidAutre, email: `${uidAutre}@test.local`, admin: false });

  const sessionAdmin = await jetonPour(uidAdmin);
  const sessionClient = await jetonPour(uidClient);
  tokenAdmin = sessionAdmin.idToken;
  tokenClient = sessionClient.idToken;

  const prefixe = `tco${suffixe}`;
  const datePaiement = new Date('2026-06-15T10:00:00.000Z');
  const updatedAt = new Date('2026-06-15T10:05:00.000Z');
  const instantBase = Date.UTC(2026, 5, 15, 12, 0, 0);

  const commandesDatees = [];
  for (let i = 0; i < NB_DATEES; i += 1) {
    const id = `${prefixe}-d-${String(i).padStart(3, '0')}`;
    // Les deux plus récentes partagent l'instant pour exercer le tri secondaire documentId desc.
    const ms = i >= NB_DATEES - 2 ? instantBase + (NB_DATEES - 2) * 1000 : instantBase + i * 1000;
    const createdAt = new Date(ms);
    commandesDatees.push({
      id,
      createdAt,
      data: corpsCommande(uidDate, {
        createdAt,
        datePaiement,
        updatedAt,
        total: 20 + i,
        montantRecalcule: 2000 + i,
        articles: [{ productId: '101', quantite: 1, prix: 20 + i }],
        stripePaymentIntentId: `pi_date_${i}`,
      }),
    });
  }

  const commandesSansDate = [];
  for (let i = 0; i < NB_SANS_DATE; i += 1) {
    const id = `${prefixe}-u-${String(i).padStart(3, '0')}`;
    commandesSansDate.push({
      id,
      data: corpsCommande(uidSansDate, {
        sansDate: true,
        datePaiement,
        updatedAt,
        total: 30 + i,
        montantRecalcule: 3000 + i,
        articles: [{ productId: '202', quantite: 2, prix: 15 }],
        stripePaymentIntentId: `pi_undated_${i}`,
      }),
    });
  }

  const commandesAutres = [0, 1, 2].map((i) => {
    const id = `${prefixe}-b-${String(i).padStart(3, '0')}`;
    const createdAt = new Date(instantBase + 60_000 + i * 1000);
    return {
      id,
      createdAt,
      data: corpsCommande(uidAutre, {
        createdAt,
        datePaiement,
        updatedAt,
        total: 99,
        montantRecalcule: 9900,
        stripePaymentIntentId: `pi_autre_${i}`,
      }),
    };
  });

  await ecrireCommandes([
    ...commandesDatees.map((item) => ({ id: item.id, data: item.data })),
    ...commandesSansDate.map((item) => ({ id: item.id, data: item.data })),
    ...commandesAutres.map((item) => ({ id: item.id, data: item.data })),
  ]);

  const attendusDatees = [...commandesDatees].sort(triDateDescPuisIdDesc).map((item) => item.id);
  const attendusSansDate = [...commandesSansDate].sort(triIdAsc).map((item) => item.id);
  const idsAutres = new Set(commandesAutres.map((item) => item.id));
  const idsDatees = new Set(commandesDatees.map((item) => item.id));
  const idsSansDate = new Set(commandesSansDate.map((item) => item.id));

  const sansToken = await appel('GET', cheminCommandes(uidDate));
  verifier('GET /admin/users/:uid/orders sans jeton', () => {
    assert.equal(sansToken.status, 401);
    return `HTTP ${sansToken.status}`;
  });

  const nonAdmin = await appel('GET', cheminCommandes(uidDate), { token: tokenClient });
  verifier('GET /admin/users/:uid/orders non administrateur', () => {
    assert.equal(nonAdmin.status, 403);
    return `HTTP ${nonAdmin.status}`;
  });

  const uidGuillemet = 'guest_client_invalide';
  const uidEmail = 'client@test.local';
  const uidTropLong = `x${'y'.repeat(128)}`;
  const uidEspaces = 'uid avec espaces';

  const invalideGuest = await appel('GET', cheminCommandes(uidGuillemet), { token: tokenAdmin });
  const invalideEmail = await appel('GET', cheminCommandes(uidEmail), { token: tokenAdmin });
  const invalideLong = await appel('GET', cheminCommandes(uidTropLong), { token: tokenAdmin });
  const invalideEspaces = await appel('GET', cheminCommandes(uidEspaces), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/orders UID client invalide', () => {
    assert.equal(invalideGuest.status, 400);
    assert.equal(invalideGuest.json?.error, 'Identifiant client invalide');
    assert.equal(invalideEmail.status, 400);
    assert.equal(invalideLong.status, 400);
    assert.equal(invalideEspaces.status, 400);
    return `guest=${invalideGuest.status} email=${invalideEmail.status} long=${invalideLong.status} espaces=${invalideEspaces.status}`;
  });

  const curseurBrut = await appel(
    'GET',
    cheminCommandes(uidDate, 'pas-un-curseur'),
    { token: tokenAdmin }
  );
  const curseurPhase = await appel(
    'GET',
    cheminCommandes(uidDate, encoderCurseur({ phase: 'autre', id: 'abc' })),
    { token: tokenAdmin }
  );
  const curseurSansId = await appel(
    'GET',
    cheminCommandes(uidDate, encoderCurseur({ phase: 'dated', createdAt: { kind: 'null' } })),
    { token: tokenAdmin }
  );
  const curseurDateInvalide = await appel(
    'GET',
    cheminCommandes(uidDate, encoderCurseur({
      phase: 'dated',
      id: commandesDatees[0].id,
      createdAt: { kind: 'inconnu' },
    })),
    { token: tokenAdmin }
  );
  verifier('GET /admin/users/:uid/orders curseur invalide', () => {
    assert.equal(curseurBrut.status, 400);
    assert.equal(curseurBrut.json?.error, 'Curseur de pagination invalide');
    assert.equal(curseurPhase.status, 400);
    assert.equal(curseurSansId.status, 400);
    assert.equal(curseurDateInvalide.status, 400);
    return `brut=${curseurBrut.status} phase=${curseurPhase.status} id=${curseurSansId.status} date=${curseurDateInvalide.status}`;
  });

  const vide = await appel('GET', cheminCommandes(uidClient), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/orders client sans commandes', () => {
    assertPageStructuree(vide, uidClient, { minCount: 0, maxCount: 0 });
    assert.deepEqual(vide.json.orders, []);
    assert.equal(vide.json.nextCursor, null);
    return `HTTP ${vide.status} count=${vide.json.count}`;
  });

  const pageDate1 = await appel('GET', cheminCommandes(uidDate), { token: tokenAdmin });
  verifier('pagination datee page 1', () => {
    assertPageStructuree(pageDate1, uidDate, { minCount: TAILLE_PAGE, maxCount: TAILLE_PAGE });
    const ids = pageDate1.json.orders.map((order) => order.id);
    assert.ok(idsUniques(ids), 'doublons page 1 datee');
    assert.deepEqual(ids, attendusDatees.slice(0, TAILLE_PAGE));
    for (const order of pageDate1.json.orders) {
      assert.equal(order.userId, uidDate);
      assert.ok(!idsSansDate.has(order.id), `fuite sans-date ${order.id}`);
      assert.ok(!idsAutres.has(order.id), `fuite autre client ${order.id}`);
    }
    assert.equal(typeof pageDate1.json.nextCursor, 'string');
    const curseur = decoderCurseur(pageDate1.json.nextCursor);
    assert.equal(curseur.phase, 'dated');
    assert.equal(curseur.id, attendusDatees[TAILLE_PAGE - 1]);
    const echantillon = pageDate1.json.orders[0];
    const source = commandesDatees.find((item) => item.id === echantillon.id);
    assert.ok(source);
    assert.equal(echantillon.statut, 'payée');
    assert.equal(echantillon.total, source.data.total);
    assert.equal(echantillon.montantRecalcule, source.data.montantRecalcule);
    assert.equal(echantillon.reductionAppliquee, 0);
    assert.equal(echantillon.codePromo, null);
    assert.equal(echantillon.articlesCount, source.data.articles.length);
    assert.deepEqual(echantillon.articles, source.data.articles);
    assert.deepEqual(echantillon.adresseLivraison, source.data.adresseLivraison);
    assert.equal(echantillon.stripePaymentIntentId, source.data.stripePaymentIntentId);
    assert.equal(echantillon.stripePaymentStatus, 'succeeded');
    assert.equal(Date.parse(echantillon.createdAt), source.createdAt.getTime());
    assert.equal(Date.parse(echantillon.updatedAt), updatedAt.getTime());
    return `count=${pageDate1.json.count} curseur=${curseur.id}`;
  });

  const pageDate2 = await appel(
    'GET',
    cheminCommandes(uidDate, pageDate1.json?.nextCursor),
    { token: tokenAdmin }
  );
  verifier('pagination datee page 2 tri curseur sans doublon', () => {
    const reste = attendusDatees.slice(TAILLE_PAGE);
    assertPageStructuree(pageDate2, uidDate, { minCount: reste.length, maxCount: reste.length });
    const ids = pageDate2.json.orders.map((order) => order.id);
    assert.ok(idsUniques(ids), 'doublons page 2 datee');
    assert.deepEqual(ids, reste);
    const idsPage1 = new Set((pageDate1.json?.orders || []).map((order) => order.id));
    for (const id of ids) {
      assert.ok(!idsPage1.has(id), `doublon inter-pages ${id}`);
      assert.equal(
        pageDate2.json.orders.find((order) => order.id === id)?.userId,
        uidDate
      );
    }
    assert.equal(pageDate2.json.nextCursor, null);
    return `count=${pageDate2.json.count} nextCursor=${pageDate2.json.nextCursor}`;
  });

  const pageSansDate1 = await appel('GET', cheminCommandes(uidSansDate), { token: tokenAdmin });
  verifier('pagination sans date page 1 parcours de secours', () => {
    assertPageStructuree(pageSansDate1, uidSansDate, {
      minCount: TAILLE_PAGE,
      maxCount: TAILLE_PAGE,
    });
    const ids = pageSansDate1.json.orders.map((order) => order.id);
    assert.ok(idsUniques(ids), 'doublons page 1 sans date');
    assert.deepEqual(ids, attendusSansDate.slice(0, TAILLE_PAGE));
    for (const order of pageSansDate1.json.orders) {
      assert.equal(order.userId, uidSansDate);
      assert.equal(order.createdAt, null);
      assert.ok(!idsDatees.has(order.id), `fuite datee ${order.id}`);
      assert.ok(!idsAutres.has(order.id), `fuite autre client ${order.id}`);
    }
    assert.equal(typeof pageSansDate1.json.nextCursor, 'string');
    const curseur = decoderCurseur(pageSansDate1.json.nextCursor);
    assert.equal(curseur.phase, 'undated');
    assert.equal(curseur.id, attendusSansDate[TAILLE_PAGE - 1]);
    return `count=${pageSansDate1.json.count} phase=${curseur.phase}`;
  });

  const pageSansDate2 = await appel(
    'GET',
    cheminCommandes(uidSansDate, pageSansDate1.json?.nextCursor),
    { token: tokenAdmin }
  );
  verifier('pagination sans date page 2 progression', () => {
    const reste = attendusSansDate.slice(TAILLE_PAGE);
    assertPageStructuree(pageSansDate2, uidSansDate, {
      minCount: reste.length,
      maxCount: reste.length,
    });
    const ids = pageSansDate2.json.orders.map((order) => order.id);
    assert.ok(idsUniques(ids), 'doublons page 2 sans date');
    assert.deepEqual(ids, reste);
    const idsPage1 = new Set((pageSansDate1.json?.orders || []).map((order) => order.id));
    for (const id of ids) {
      assert.ok(!idsPage1.has(id), `doublon inter-pages sans date ${id}`);
    }
    assert.equal(pageSansDate2.json.nextCursor, null);
    return `count=${pageSansDate2.json.count} nextCursor=${pageSansDate2.json.nextCursor}`;
  });

  const curseurEtrangerDate = encoderCurseur({
    phase: 'dated',
    id: commandesAutres[0].id,
    createdAt: { kind: 'time', value: commandesAutres[0].createdAt.toISOString() },
  });
  const etrangerDate = await appel(
    'GET',
    cheminCommandes(uidDate, curseurEtrangerDate),
    { token: tokenAdmin }
  );
  const curseurEtrangerSansDate = encoderCurseur({
    phase: 'undated',
    id: commandesSansDate[0].id,
  });
  const etrangerSansDate = await appel(
    'GET',
    cheminCommandes(uidDate, curseurEtrangerSansDate),
    { token: tokenAdmin }
  );
  verifier('curseur cree pour un autre client', () => {
    assert.equal(etrangerDate.status, 400);
    assert.equal(etrangerDate.json?.error, 'Curseur de pagination invalide');
    assert.equal(etrangerSansDate.status, 400);
    assert.equal(etrangerSansDate.json?.error, 'Curseur de pagination invalide');
    return `date=${etrangerDate.status} undated=${etrangerSansDate.status}`;
  });

  const isolationDate = await appel('GET', cheminCommandes(uidDate), { token: tokenAdmin });
  const isolationSansDate = await appel(
    'GET',
    cheminCommandes(uidSansDate),
    { token: tokenAdmin }
  );
  const isolationAutre = await appel('GET', cheminCommandes(uidAutre), { token: tokenAdmin });
  const isolationVide = await appel('GET', cheminCommandes(uidClient), { token: tokenAdmin });
  verifier('isolation des commandes entre UID', () => {
    assertPageStructuree(isolationDate, uidDate);
    assertPageStructuree(isolationSansDate, uidSansDate);
    assertPageStructuree(isolationAutre, uidAutre);
    assertPageStructuree(isolationVide, uidClient, { minCount: 0, maxCount: 0 });
    const idsD = isolationDate.json.orders.map((order) => order.id);
    const idsU = isolationSansDate.json.orders.map((order) => order.id);
    const idsB = isolationAutre.json.orders.map((order) => order.id);
    for (const id of idsD) {
      assert.ok(idsDatees.has(id), `id inattendu pour uidDate ${id}`);
      assert.ok(!idsSansDate.has(id));
      assert.ok(!idsAutres.has(id));
    }
    for (const id of idsU) {
      assert.ok(idsSansDate.has(id), `id inattendu pour uidSansDate ${id}`);
      assert.ok(!idsDatees.has(id));
      assert.ok(!idsAutres.has(id));
    }
    for (const id of idsB) {
      assert.ok(idsAutres.has(id), `id inattendu pour uidAutre ${id}`);
      assert.ok(!idsDatees.has(id));
      assert.ok(!idsSansDate.has(id));
    }
    assert.equal(isolationVide.json.orders.length, 0);
    return `date=${idsD.length} undated=${idsU.length} autre=${idsB.length} vide=${isolationVide.json.count}`;
  });

  // Fallback réel : curseur dated opaque dont le document n'existe pas.
  // pageCommandesClientTriee lève « Curseur opaque sans document » (hors index),
  // puis pageCommandesClientSecours sert la première page.
  const curseurOpaqueAbsent = encoderCurseur({
    phase: 'dated',
    id: `${prefixe}-absent-opaque`,
    createdAt: { kind: 'opaque' },
  });
  const fallback = await appel(
    'GET',
    cheminCommandes(uidDate, curseurOpaqueAbsent),
    { token: tokenAdmin }
  );
  const fallbackVu = await journalContient('parcours de secours');
  verifier('fallback apres erreur Firestore hors index', () => {
    assert.equal(
      fallbackVu,
      true,
      'le journal serveur ne contient pas le parcours de secours : scénario non déclenché'
    );
    assertPageStructuree(fallback, uidDate, { minCount: TAILLE_PAGE, maxCount: TAILLE_PAGE });
    const ids = fallback.json.orders.map((order) => order.id);
    assert.ok(idsUniques(ids), 'doublons fallback');
    assert.deepEqual(ids, attendusDatees.slice(0, TAILLE_PAGE));
    assert.equal(typeof fallback.json.nextCursor, 'string');
    return `HTTP ${fallback.status} count=${fallback.json.count}`;
  });

  // Scénario index Firestore manquant (requeteRefuseeFauteIndex) volontairement
  // omis : l'émulateur n'expose pas de façon fiable FAILED_PRECONDITION /
  // « requires an index » pour userId + createdAt + documentId, et le déclencher
  // exigerait de modifier le code de production ou d'injecter une erreur.
} catch (error) {
  if (!resultats.some((item) => item.nom === error.message && !item.ok)) {
    console.error(error);
  }
  const extrait = journal.join('').replace(/sk_[A-Za-z0-9_]+/g, 'sk_[masque]');
  if (extrait.trim()) console.error(extrait.slice(-2500));
  process.exitCode = 1;
} finally {
  const okPreexistants = await etapeNettoyage('comptes Auth preexistants intacts', async () => {
    if (!auth) return;
    for (const [uid, etat] of comptesPreexistants) {
      const actuel = await auth.getUser(uid);
      if (actuel.disabled !== etat.disabled) {
        throw new Error(`${uid} disabled ${etat.disabled} -> ${actuel.disabled}`);
      }
      if ((actuel.tokensValidAfterTime || null) !== etat.tokensValidAfterTime) {
        throw new Error(
          `${uid} tokensValidAfterTime ${etat.tokensValidAfterTime} -> ${actuel.tokensValidAfterTime || null}`
        );
      }
    }
  });

  const okCommandes = await etapeNettoyage('documents commandes temporaires', async () => {
    if (!db) return;
    const restants = [];
    const echecs = [];
    for (let i = 0; i < docsCommandesCrees.length; i += 400) {
      const lot = docsCommandesCrees.slice(i, i + 400);
      try {
        const batch = db.batch();
        for (const id of lot) {
          batch.delete(db.collection('commandes').doc(id));
        }
        await batch.commit();
      } catch (error) {
        echecs.push(`${lot.join(', ')} (${error.message})`);
      }
    }
    for (let i = 0; i < docsCommandesCrees.length; i += 100) {
      const lot = docsCommandesCrees.slice(i, i + 100);
      const snaps = await db.getAll(...lot.map((id) => db.collection('commandes').doc(id)));
      for (const snap of snaps) {
        if (snap.exists) restants.push(snap.id);
      }
    }
    if (echecs.length || restants.length) {
      throw new Error(
        [
          echecs.length ? `lots : ${echecs.join(' ; ')}` : '',
          restants.length ? `encore presents : ${restants.join(', ')}` : '',
        ].filter(Boolean).join(' | ')
      );
    }
  });

  const okUtilisateurs = await etapeNettoyage('utilisateurs Auth temporaires', async () => {
    const aSupprimer = [...uidsCrees];
    const echecsUid = [];
    for (const uid of aSupprimer) {
      try {
        await supprimerUtilisateur(uid);
      } catch (error) {
        echecsUid.push(`${uid} (${error.message})`);
      }
    }
    if (echecsUid.length) {
      throw new Error(echecsUid.join(' ; '));
    }
    if (uidsCrees.size > 0) {
      throw new Error(`uids encore presents : ${[...uidsCrees].join(', ')}`);
    }
  });

  const okServeur = await etapeNettoyage('arret du backend local', async () => {
    await arreterServeur(enfant);
  });

  nettoyageOk = okPreexistants && okCommandes && okUtilisateurs && okServeur;
  const reussis = resultats.filter((item) => item.ok).length;
  const echecs = resultats.filter((item) => item.ok === false).length;

  console.log('');
  console.log(`Tests reussis : ${reussis}`);
  console.log(`Tests echoues : ${echecs}`);
  console.log(nettoyageOk
    ? 'Nettoyage : confirme'
    : `Nettoyage : ECHEC — ${detailsNettoyage.join(' ; ')}`);
  console.log(
    'Emulateurs exclusifs : Firestore 127.0.0.1:8180, Auth 127.0.0.1:9199, projet demo-no-project'
  );
  console.log(
    'Index Firestore manquant : non teste (declenchement non fiable sans modifier la production).'
  );

  if (!nettoyageOk) {
    process.exitCode = 1;
    console.log('Bilan : NON CONCLUANT (nettoyage echoue).');
  }
}
