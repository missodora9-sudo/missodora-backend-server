// Tests HTTP authentifies de GET /admin/orders, GET /admin/orders/:id
// et PUT /admin/orders/:id/status (routes/adminOrders.js).
// Emulateurs locaux demo-no-project uniquement.
//
// Garde-fous de securite :
// - Refus si MISSODORA_ENV n'est pas test, si le projet n'est pas demo-no-project,
//   si Firestore/Auth ne pointent pas vers 127.0.0.1:8180 / 127.0.0.1:9199,
//   si GOOGLE_APPLICATION_CREDENTIALS est present, ou si la cle Stripe n'est
//   pas une sk_test_ (sk_live_ refusee).
// - Inventaire Auth prealable : aucun UID temporaire en collision, aucune
//   suppression d'un compte preexistant.
// - Documents Firestore crees et supprimes uniquement par identifiant explicite.
// - Journaux d'audit supprimes uniquement pour l'UID administrateur temporaire.
// - Aucune donnee de production, aucun changement du comportement serveur.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.METADATA_SERVER_DETECTION = 'none';
const googleApplicationCredentialsInitial = process.env.GOOGLE_APPLICATION_CREDENTIALS;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const dossier = path.dirname(fileURLToPath(import.meta.url));
const port = '10007';
const STATUTS_AUTORISES = ['payée', 'expédiée', 'livrée', 'annulée'];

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

async function verifierAsync(nom, fn) {
  try {
    const detail = await fn();
    noter(nom, true, typeof detail === 'string' ? detail : '');
  } catch (error) {
    noter(nom, false, error.message);
  }
}

function idsUniques(ids) {
  return new Set(ids).size === ids.length;
}

function instantaneClient(extras = {}) {
  return {
    email: extras.email,
    displayName: extras.displayName,
    prenom: extras.prenom || 'Camille',
    nom: extras.nom || 'Test',
    telephone: extras.telephone || '0600000000',
  };
}

function corpsCommande({ uid, extras = {}, snapshot }) {
  const articles = extras.articles || [
    { productId: '101', quantite: 1, prix: 12.5 },
  ];
  return {
    userId: uid,
    statut: extras.statut || 'payée',
    total: extras.total ?? 12.5,
    montantRecalcule: extras.montantRecalcule ?? 1250,
    reductionAppliquee: extras.reductionAppliquee ?? 0,
    codePromo: extras.codePromo ?? null,
    articles,
    adresseLivraison: extras.adresseLivraison ?? { ville: 'Paris', pays: 'FR' },
    stripePaymentIntentId: extras.stripePaymentIntentId ?? 'pi_test_admin_orders',
    stripePaymentStatus: extras.stripePaymentStatus ?? 'succeeded',
    datePaiement: extras.datePaiement ?? new Date('2026-06-15T10:00:00.000Z'),
    createdAt: extras.createdAt ?? new Date('2026-06-15T10:00:00.000Z'),
    updatedAt: extras.updatedAt ?? new Date('2026-06-15T10:05:00.000Z'),
    clientSnapshot: snapshot,
  };
}

function cheminListe(params = {}) {
  const search = new URLSearchParams();
  for (const [cle, valeur] of Object.entries(params)) {
    if (valeur !== undefined && valeur !== null && valeur !== '') {
      search.set(cle, String(valeur));
    }
  }
  const query = search.toString();
  return query ? `/admin/orders?${query}` : '/admin/orders';
}

function cheminDetail(id) {
  return `/admin/orders/${encodeURIComponent(id)}`;
}

function cheminStatut(id) {
  return `/admin/orders/${encodeURIComponent(id)}/status`;
}

function decoderCurseurIso(valeur) {
  return Buffer.from(String(valeur), 'base64url').toString('utf8');
}

function decrireValeurTemporelle(valeur) {
  if (valeur == null) return 'null';
  const nom = valeur.constructor?.name || typeof valeur;
  const aToDate = typeof valeur.toDate === 'function';
  const estDate = valeur instanceof Date;
  const aSeconds = typeof valeur === 'object' && typeof valeur.seconds === 'number';
  return `${nom} toDate=${aToDate} Date=${estDate} seconds=${aSeconds}`;
}

function versMillis(valeur, nom) {
  const description = decrireValeurTemporelle(valeur);
  if (valeur && typeof valeur.toDate === 'function') {
    const date = valeur.toDate();
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
      throw new Error(`${nom} toDate() invalide (${description})`);
    }
    return { millis: date.getTime(), nature: description };
  }
  if (valeur instanceof Date) {
    return { millis: valeur.getTime(), nature: description };
  }
  if (valeur && typeof valeur.seconds === 'number') {
    const nanos = typeof valeur.nanoseconds === 'number' ? valeur.nanoseconds : 0;
    return {
      millis: valeur.seconds * 1000 + Math.floor(nanos / 1e6),
      nature: description,
    };
  }
  throw new Error(`${nom} type inattendu (${description})`);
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

async function journauxAdminTemporaire() {
  if (!db || !uidAdmin) return [];
  const snap = await db.collection('admin_audit_log').where('actorUid', '==', uidAdmin).get();
  return snap.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
}

function assertListeStructuree(reponse, { minCount = 0, maxCount = 100 } = {}) {
  assert.equal(reponse.status, 200, `HTTP ${reponse.status}`);
  assert.equal(reponse.json?.success, true);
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
  uidAdmin = `taoa${suffixe}`;
  uidClient = `taoc${suffixe}`;
  const prefixe = `tao${suffixe}`;
  const emailClient = `${uidClient}@test.local`;
  const emailPagination = `pager${suffixe}@test.local`;
  const nomRecherche = `NomUnique${suffixe}`;
  const datePaiement = new Date('2026-06-15T10:00:00.000Z');
  const updatedAt = new Date('2026-06-15T10:05:00.000Z');
  const instantPagination = Date.UTC(2099, 0, 1, 12, 0, 0);

  await creerCompte({ uid: uidAdmin, email: `${uidAdmin}@test.local`, admin: true });
  await creerCompte({ uid: uidClient, email: emailClient, admin: false });

  const sessionAdmin = await jetonPour(uidAdmin);
  const sessionClient = await jetonPour(uidClient);
  tokenAdmin = sessionAdmin.idToken;
  tokenClient = sessionClient.idToken;

  const snapshotDefaut = instantaneClient({
    email: emailClient,
    displayName: `Client ${suffixe}`,
  });
  const snapshotPagination = instantaneClient({
    email: emailPagination,
    displayName: `Pager ${suffixe}`,
  });
  const snapshotRecherche = instantaneClient({
    email: `search${suffixe}@test.local`,
    displayName: nomRecherche,
  });

  const commandesPagination = [0, 1, 2, 3].map((i) => {
    const id = `${prefixe}-pag-${i}`;
    const createdAt = new Date(instantPagination + (3 - i) * 1000);
    return {
      id,
      createdAt,
      data: corpsCommande({
        uid: uidClient,
        snapshot: snapshotPagination,
        extras: {
          createdAt,
          datePaiement,
          updatedAt,
          total: 40 + i,
          montantRecalcule: 4000 + i,
          stripePaymentIntentId: `pi_pag_${i}`,
        },
      }),
    };
  });

  const commandeStatut = {
    id: `${prefixe}-expediee`,
    data: corpsCommande({
      uid: uidClient,
      snapshot: snapshotDefaut,
      extras: {
        statut: 'expédiée',
        createdAt: new Date('2026-06-15T11:00:00.000Z'),
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_filtre_expediee',
      },
    }),
  };

  const commandeRecherche = {
    id: `${prefixe}-search`,
    data: corpsCommande({
      uid: uidClient,
      snapshot: snapshotRecherche,
      extras: {
        createdAt: new Date('2026-06-15T11:30:00.000Z'),
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_search',
      },
    }),
  };

  const commandeChangement = {
    id: `${prefixe}-change`,
    data: corpsCommande({
      uid: uidClient,
      snapshot: snapshotDefaut,
      extras: {
        statut: 'payée',
        createdAt: new Date('2026-06-15T12:00:00.000Z'),
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_change',
      },
    }),
  };

  const commandeAnnulee = {
    id: `${prefixe}-annulee`,
    data: corpsCommande({
      uid: uidClient,
      snapshot: snapshotDefaut,
      extras: {
        statut: 'annulée',
        createdAt: new Date('2026-06-15T12:10:00.000Z'),
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_annulee',
      },
    }),
  };

  const commandeExpedieeBloquee = {
    id: `${prefixe}-exp-bloc`,
    data: corpsCommande({
      uid: uidClient,
      snapshot: snapshotDefaut,
      extras: {
        statut: 'expédiée',
        createdAt: new Date('2026-06-15T12:20:00.000Z'),
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_exp_bloc',
      },
    }),
  };

  const commandeLivreeBloquee = {
    id: `${prefixe}-liv-bloc`,
    data: corpsCommande({
      uid: uidClient,
      snapshot: snapshotDefaut,
      extras: {
        statut: 'livrée',
        createdAt: new Date('2026-06-15T12:30:00.000Z'),
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_liv_bloc',
      },
    }),
  };

  const documents = [
    ...commandesPagination.map((item) => ({ id: item.id, data: item.data })),
    { id: commandeStatut.id, data: commandeStatut.data },
    { id: commandeRecherche.id, data: commandeRecherche.data },
    { id: commandeChangement.id, data: commandeChangement.data },
    { id: commandeAnnulee.id, data: commandeAnnulee.data },
    { id: commandeExpedieeBloquee.id, data: commandeExpedieeBloquee.data },
    { id: commandeLivreeBloquee.id, data: commandeLivreeBloquee.data },
  ];
  await ecrireCommandes(documents);

  const idsPaginationAttendus = commandesPagination.map((item) => item.id);
  const idInexistant = `${prefixe}-inexistant`;

  const sansTokenListe = await appel('GET', '/admin/orders');
  const sansTokenDetail = await appel('GET', cheminDetail(commandeChangement.id));
  const sansTokenStatut = await appel('PUT', cheminStatut(commandeChangement.id), {
    body: { statut: 'expédiée' },
  });
  verifier('authentification 401 sans jeton', () => {
    assert.equal(sansTokenListe.status, 401);
    assert.equal(sansTokenDetail.status, 401);
    assert.equal(sansTokenStatut.status, 401);
    return `liste=${sansTokenListe.status} detail=${sansTokenDetail.status} statut=${sansTokenStatut.status}`;
  });

  const nonAdminListe = await appel('GET', '/admin/orders', { token: tokenClient });
  const nonAdminDetail = await appel('GET', cheminDetail(commandeChangement.id), {
    token: tokenClient,
  });
  const nonAdminStatut = await appel('PUT', cheminStatut(commandeChangement.id), {
    token: tokenClient,
    body: { statut: 'expédiée' },
  });
  verifier('authentification 403 utilisateur non-admin', () => {
    assert.equal(nonAdminListe.status, 403);
    assert.equal(nonAdminDetail.status, 403);
    assert.equal(nonAdminStatut.status, 403);
    return `liste=${nonAdminListe.status} detail=${nonAdminDetail.status} statut=${nonAdminStatut.status}`;
  });

  const liste = await appel('GET', cheminListe({ search: prefixe }), { token: tokenAdmin });
  verifier('GET /admin/orders reponse JSON', () => {
    assertListeStructuree(liste, { minCount: documents.length, maxCount: documents.length });
    const ids = liste.json.orders.map((order) => order.id);
    assert.ok(idsUniques(ids), 'doublons liste');
    for (const id of documents.map((doc) => doc.id)) {
      assert.ok(ids.includes(id), `commande absente ${id}`);
    }
    const echantillon = liste.json.orders.find((order) => order.id === commandeRecherche.id);
    assert.ok(echantillon, 'echantillon liste absent');
    assert.equal(echantillon.userId, uidClient);
    assert.equal(echantillon.clientEmail, snapshotRecherche.email);
    assert.equal(echantillon.clientName, nomRecherche);
    assert.equal(echantillon.clientDisabled, null);
    assert.equal(echantillon.statut, 'payée');
    assert.equal(echantillon.total, 12.5);
    assert.equal(echantillon.montantRecalcule, 1250);
    assert.equal(echantillon.reductionAppliquee, 0);
    assert.equal(echantillon.codePromo, null);
    assert.equal(echantillon.articlesCount, 1);
    assert.deepEqual(echantillon.articles, commandeRecherche.data.articles);
    assert.deepEqual(echantillon.adresseLivraison, commandeRecherche.data.adresseLivraison);
    assert.equal(echantillon.stripePaymentStatus, 'succeeded');
    assert.equal(echantillon.datePaiement, datePaiement.toISOString());
    assert.equal(echantillon.createdAt, commandeRecherche.data.createdAt.toISOString());
    assert.equal(echantillon.updatedAt, updatedAt.toISOString());
    return `count=${liste.json.count}`;
  });

  const listeLimite = await appel(
    'GET',
    cheminListe({ search: prefixe, limit: 1 }),
    { token: tokenAdmin }
  );
  verifier('GET /admin/orders limite', () => {
    assertListeStructuree(listeLimite, { minCount: 1, maxCount: 1 });
    assert.equal(typeof listeLimite.json.nextCursor, 'string');
    return `count=${listeLimite.json.count}`;
  });

  const listeStatut = await appel(
    'GET',
    cheminListe({ search: prefixe, statut: 'expédiée' }),
    { token: tokenAdmin }
  );
  verifier('GET /admin/orders filtre statut', () => {
    assertListeStructuree(listeStatut, { minCount: 2, maxCount: 2 });
    const ids = listeStatut.json.orders.map((order) => order.id).sort();
    assert.deepEqual(
      ids,
      [commandeStatut.id, commandeExpedieeBloquee.id].sort()
    );
    for (const order of listeStatut.json.orders) {
      assert.equal(order.statut, 'expédiée');
    }
    return `count=${listeStatut.json.count}`;
  });

  const listeRecherche = await appel(
    'GET',
    cheminListe({ search: nomRecherche.toLowerCase() }),
    { token: tokenAdmin }
  );
  verifier('GET /admin/orders recherche', () => {
    assertListeStructuree(listeRecherche, { minCount: 1, maxCount: 1 });
    assert.equal(listeRecherche.json.orders[0].id, commandeRecherche.id);
    assert.equal(listeRecherche.json.orders[0].clientName, nomRecherche);
    return `id=${listeRecherche.json.orders[0].id}`;
  });

  const listeVide = await appel(
    'GET',
    cheminListe({ search: `inexistant-${suffixe}-xyz` }),
    { token: tokenAdmin }
  );
  verifier('GET /admin/orders absence de resultats', () => {
    assertListeStructuree(listeVide, { minCount: 0, maxCount: 0 });
    assert.deepEqual(listeVide.json.orders, []);
    assert.equal(listeVide.json.nextCursor, null);
    return `count=${listeVide.json.count}`;
  });

  const page1 = await appel(
    'GET',
    cheminListe({ search: emailPagination, limit: 2 }),
    { token: tokenAdmin }
  );
  verifier('GET /admin/orders pagination page 1 curseur valide', () => {
    assertListeStructuree(page1, { minCount: 2, maxCount: 2 });
    const ids = page1.json.orders.map((order) => order.id);
    assert.ok(idsUniques(ids), 'doublons page 1');
    assert.deepEqual(ids, [idsPaginationAttendus[0], idsPaginationAttendus[1]]);
    assert.equal(typeof page1.json.nextCursor, 'string');
    const iso = decoderCurseurIso(page1.json.nextCursor);
    assert.equal(iso, commandesPagination[1].createdAt.toISOString());
    assert.ok(!Number.isNaN(new Date(iso).getTime()), 'curseur non datable');
    return `ids=${ids.join(',')} curseur=${iso}`;
  });

  const page2 = await appel(
    'GET',
    cheminListe({ search: emailPagination, limit: 2, cursor: page1.json?.nextCursor }),
    { token: tokenAdmin }
  );
  verifier('GET /admin/orders pagination page suivante', () => {
    assertListeStructuree(page2, { minCount: 2, maxCount: 2 });
    const ids = page2.json.orders.map((order) => order.id);
    assert.ok(idsUniques(ids), 'doublons page 2');
    assert.deepEqual(ids, [idsPaginationAttendus[2], idsPaginationAttendus[3]]);
    const idsPage1 = new Set((page1.json?.orders || []).map((order) => order.id));
    for (const id of ids) {
      assert.ok(!idsPage1.has(id), `chevauchement ${id}`);
    }
    return `ids=${ids.join(',')} nextCursor=${page2.json.nextCursor}`;
  });

  const curseurInvalide = await appel(
    'GET',
    cheminListe({ limit: 2, cursor: 'pas-une-date' }),
    { token: tokenAdmin }
  );
  const curseurTexte = Buffer.from('hello', 'utf8').toString('base64url');
  const curseurHello = await appel(
    'GET',
    cheminListe({ limit: 2, cursor: curseurTexte }),
    { token: tokenAdmin }
  );
  verifier('GET /admin/orders curseur invalide', () => {
    assert.equal(curseurInvalide.status, 400);
    assert.equal(curseurInvalide.json?.error, 'Curseur de pagination invalide');
    assert.equal(curseurHello.status, 400);
    assert.equal(curseurHello.json?.error, 'Curseur de pagination invalide');
    return `brut=${curseurInvalide.status} texte=${curseurHello.status}`;
  });

  const detail = await appel('GET', cheminDetail(commandeRecherche.id), { token: tokenAdmin });
  verifier('GET /admin/orders/:id commande existante', () => {
    assert.equal(detail.status, 200);
    assert.equal(detail.json?.success, true);
    const order = detail.json?.order;
    assert.ok(order, 'order absent');
    assert.equal(order.id, commandeRecherche.id);
    assert.equal(order.userId, uidClient);
    assert.equal(order.statut, 'payée');
    assert.equal(order.total, 12.5);
    assert.equal(order.montantRecalcule, 1250);
    assert.equal(order.reductionAppliquee, 0);
    assert.equal(order.codePromo, null);
    assert.deepEqual(order.articles, commandeRecherche.data.articles);
    assert.deepEqual(order.adresseLivraison, commandeRecherche.data.adresseLivraison);
    assert.equal(order.stripePaymentIntentId, 'pi_search');
    assert.equal(order.stripePaymentStatus, 'succeeded');
    assert.equal(order.datePaiement, datePaiement.toISOString());
    assert.equal(order.createdAt, commandeRecherche.data.createdAt.toISOString());
    assert.equal(order.updatedAt, updatedAt.toISOString());
    assert.equal(order.client?.email, snapshotRecherche.email);
    assert.equal(order.client?.displayName, nomRecherche);
    assert.equal(order.client?.disabled, null);
    assert.equal(order.client?.prenom, 'Camille');
    assert.equal(order.client?.nom, 'Test');
    assert.equal(order.client?.telephone, '0600000000');
    return `id=${order.id}`;
  });

  const detailInexistant = await appel('GET', cheminDetail(idInexistant), { token: tokenAdmin });
  verifier('GET /admin/orders/:id commande inexistante', () => {
    assert.equal(detailInexistant.status, 404);
    assert.equal(detailInexistant.json?.error, 'Commande introuvable');
    return `HTTP ${detailInexistant.status}`;
  });

  const detailVide = await appel('GET', '/admin/orders/%20', { token: tokenAdmin });
  verifier('GET /admin/orders/:id identifiant vide', () => {
    assert.equal(detailVide.status, 400);
    assert.equal(detailVide.json?.error, 'ID commande requis');
    return `HTTP ${detailVide.status}`;
  });

  const statutInvalide = await appel('PUT', cheminStatut(commandeChangement.id), {
    token: tokenAdmin,
    body: { statut: 'en_cours' },
  });
  verifier('PUT /admin/orders/:id/status statut invalide', () => {
    assert.equal(statutInvalide.status, 400);
    assert.equal(statutInvalide.json?.error, 'Statut invalide');
    assert.deepEqual(statutInvalide.json?.statutsAutorises, STATUTS_AUTORISES);
    return `HTTP ${statutInvalide.status}`;
  });

  const statutAnnulee = await appel('PUT', cheminStatut(commandeAnnulee.id), {
    token: tokenAdmin,
    body: { statut: 'payée' },
  });
  verifier('PUT /admin/orders/:id/status commande annulee', () => {
    assert.equal(statutAnnulee.status, 409);
    assert.equal(
      statutAnnulee.json?.error,
      'Une commande annulée ne peut plus changer de statut.'
    );
    return `HTTP ${statutAnnulee.status}`;
  });

  const statutAnnulerExpediee = await appel('PUT', cheminStatut(commandeExpedieeBloquee.id), {
    token: tokenAdmin,
    body: { statut: 'annulée' },
  });
  const statutAnnulerLivree = await appel('PUT', cheminStatut(commandeLivreeBloquee.id), {
    token: tokenAdmin,
    body: { statut: 'annulée' },
  });
  verifier('PUT /admin/orders/:id/status interdiction d annuler expediee ou livree', () => {
    assert.equal(statutAnnulerExpediee.status, 409);
    assert.equal(
      statutAnnulerExpediee.json?.error,
      'Une commande expédiée ou livrée ne peut pas être annulée.'
    );
    assert.equal(statutAnnulerLivree.status, 409);
    assert.equal(
      statutAnnulerLivree.json?.error,
      'Une commande expédiée ou livrée ne peut pas être annulée.'
    );
    return `expediee=${statutAnnulerExpediee.status} livree=${statutAnnulerLivree.status}`;
  });

  const statutInexistant = await appel('PUT', cheminStatut(idInexistant), {
    token: tokenAdmin,
    body: { statut: 'expédiée' },
  });
  verifier('PUT /admin/orders/:id/status commande inexistante', () => {
    assert.equal(statutInexistant.status, 404);
    assert.equal(statutInexistant.json?.error, 'Commande introuvable');
    return `HTTP ${statutInexistant.status}`;
  });

  const avantChangement = Date.now();
  const statutOk = await appel('PUT', cheminStatut(commandeChangement.id), {
    token: tokenAdmin,
    body: { statut: 'expédiée' },
  });
  verifier('PUT /admin/orders/:id/status transition autorisee', () => {
    assert.equal(statutOk.status, 200);
    assert.equal(statutOk.json?.success, true);
    assert.equal(statutOk.json?.commandeId, commandeChangement.id);
    assert.equal(statutOk.json?.ancienStatut, 'payée');
    assert.equal(statutOk.json?.nouveauStatut, 'expédiée');
    return `HTTP ${statutOk.status} ${statutOk.json.ancienStatut} -> ${statutOk.json.nouveauStatut}`;
  });

  await verifierAsync('persistance Firestore apres modification de statut', async () => {
    const snap = await db.collection('commandes').doc(commandeChangement.id).get();
    assert.equal(snap.exists, true, 'document commande absent');
    const data = snap.data();
    assert.equal(data.statut, 'expédiée');
    assert.equal(data.statutModifiePar, uidAdmin);
    const horodatage = versMillis(data.statutModifieLe, 'statutModifieLe');
    assert.ok(
      horodatage.millis >= avantChangement - 2000,
      `statutModifieLe trop ancien (${horodatage.nature})`
    );
    assert.ok(
      horodatage.millis <= Date.now() + 2000,
      `statutModifieLe dans le futur (${horodatage.nature})`
    );
    return `statut=${data.statut} par=${data.statutModifiePar} ${horodatage.nature}`;
  });

  await verifierAsync('document admin_audit_log apres changement de statut', async () => {
    const entrees = await journauxAdminTemporaire();
    const cible = entrees.find(
      (item) => item.action === 'change_order_status' && item.targetId === commandeChangement.id
    );
    assert.ok(cible, `journal absent (HTTP ${statutOk.status}, ${entrees.length} entree(s) pour l admin temporaire)`);
    assert.equal(cible.actorUid, uidAdmin);
    assert.equal(cible.action, 'change_order_status');
    assert.equal(cible.targetId, commandeChangement.id);
    assert.deepEqual(cible.before, { statut: 'payée' });
    assert.deepEqual(cible.after, { statut: 'expédiée' });
    assert.equal(cible.meta, null);
    const horodatage = versMillis(cible.timestamp, 'timestamp');
    assert.ok(
      horodatage.millis >= avantChangement - 2000,
      `timestamp trop ancien (${horodatage.nature})`
    );
    assert.ok(
      horodatage.millis <= Date.now() + 2000,
      `timestamp dans le futur (${horodatage.nature})`
    );
    const journauxEchec = entrees.filter((item) => item.targetId !== commandeChangement.id);
    assert.equal(
      journauxEchec.length,
      0,
      `journaux inattendus : ${journauxEchec.map((item) => item.targetId).join(', ')}`
    );
    return `id=${cible.id} ${horodatage.nature}`;
  });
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

  const okJournaux = await etapeNettoyage('journaux admin temporaires', async () => {
    if (!db || !uidAdmin) return;
    const journaux = await db
      .collection('admin_audit_log')
      .where('actorUid', '==', uidAdmin)
      .get();
    for (const docSnap of journaux.docs) {
      await docSnap.ref.delete();
    }
    const restants = await db
      .collection('admin_audit_log')
      .where('actorUid', '==', uidAdmin)
      .get();
    if (!restants.empty) {
      throw new Error(`journaux encore presents : ${restants.docs.map((docSnap) => docSnap.id).join(', ')}`);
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

  nettoyageOk = okPreexistants && okCommandes && okJournaux && okUtilisateurs && okServeur;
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

  if (!nettoyageOk) {
    process.exitCode = 1;
    console.log('Bilan : NON CONCLUANT (nettoyage echoue).');
  }
}
