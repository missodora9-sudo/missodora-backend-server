// Tests HTTP authentifiés de GET /admin/users/:uid/commercial-summary
// (routes/adminClientOrders.js). Émulateurs locaux demo-no-project uniquement.
//
// Garde-fous de sécurité :
// - Refus si MISSODORA_ENV n'est pas test, si le projet n'est pas demo-no-project,
//   si Firestore/Auth ne pointent pas vers 127.0.0.1:8180 / 127.0.0.1:9199,
//   si GOOGLE_APPLICATION_CREDENTIALS est présent, ou si la clé Stripe n'est
//   pas une sk_test_ (sk_live_ refusée).
// - Inventaire Auth préalable : aucun UID temporaire en collision, aucune
//   suppression d'un compte préexistant.
// - Documents Firestore : collision refusée avant écriture ; chaque document
//   porte un testRunId de session ; le nettoyage n'efface un document que si
//   ce marqueur, le userId, le statut et le montant correspondent exactement,
//   via une transaction de lecture puis suppression conditionnelle.
// - Si le nettoyage des commandes n'est pas confirmé, les comptes Auth
//   temporaires associés ne sont pas supprimés.
// - Aucune donnée de production, aucun changement du comportement serveur.
// - Assertions indépendantes de GET /admin/users/:uid/orders.
// - Un succès sur émulateur ne valide pas l'index composite de production.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.METADATA_SERVER_DETECTION = 'none';
const googleApplicationCredentialsInitial = process.env.GOOGLE_APPLICATION_CREDENTIALS;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const require = createRequire(import.meta.url);
const dossier = path.dirname(fileURLToPath(import.meta.url));
const port = '10010';
const { creerRouteurAdminClientOrders } = require('./routes/adminClientOrders.js');
const { identifiantClientAdmin } = require('./services/adminClientOrdersUtils.js');
const express = require('express');

const CLES_RESUME = [
  'chiffreAffaires',
  'commandesPayees',
  'commandesExpediees',
  'commandesLivrees',
  'commandesAnnulees',
  'commandesEnAttente',
  'totalCommandes',
];
const CLES_RACINE = ['success', 'userId', 'summary'];
const CHAMPS_INTERDITS = [
  'orders',
  'email',
  'totalUtilisateurs',
  'total',
  'chiffreAffairesCentimes',
  'stripePaymentIntentId',
  'PaymentIntent',
];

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
let uidVide = null;
let uidMulti = null;
let uidIso = null;
let uidIsoAutre = null;
let uidConv = null;
let uidSansDate = null;
let uidResiduel = null;
let tokenAdmin = null;
let tokenClient = null;
let nettoyageOk = false;
const detailsNettoyage = [];
const uidsCrees = new Set();
const comptesPreexistants = new Map();
const commandesPrevues = new Map();
const testRunId = `tcs-run-${randomUUID()}`;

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

function corpsCommande(uid, extras = {}) {
  const articles = extras.articles || [
    { productId: '101', quantite: 1, prix: 12.5 },
  ];
  const corps = {
    userId: uid,
    testRunId,
    statut: extras.statut || 'payée',
    total: extras.total ?? 12.5,
    montantRecalcule: extras.montantRecalcule ?? 1250,
    reductionAppliquee: extras.reductionAppliquee ?? 0,
    codePromo: extras.codePromo ?? null,
    articles,
    adresseLivraison: extras.adresseLivraison ?? { ville: 'Paris', pays: 'FR' },
    stripePaymentIntentId: extras.stripePaymentIntentId ?? 'pi_test_client_summary',
    stripePaymentStatus: extras.stripePaymentStatus ?? 'succeeded',
    datePaiement: extras.datePaiement ?? new Date('2026-06-15T10:00:00.000Z'),
    updatedAt: extras.updatedAt ?? new Date('2026-06-15T10:05:00.000Z'),
  };
  if (!extras.sansDate) {
    corps.createdAt = extras.createdAt ?? new Date('2026-06-15T10:00:00.000Z');
  }
  return corps;
}

function cheminResume(uid) {
  return `/admin/users/${encodeURIComponent(uid)}/commercial-summary`;
}

function champsInterditsPresents(objet) {
  if (!objet || typeof objet !== 'object') return [];
  return CHAMPS_INTERDITS.filter((cle) => Object.prototype.hasOwnProperty.call(objet, cle));
}

function assertResume(reponse, uid, attendu) {
  assert.equal(reponse.status, 200, `HTTP ${reponse.status}`);
  assert.equal(reponse.json?.success, true);
  assert.equal(reponse.json?.userId, uid);
  assert.ok(reponse.json?.summary && typeof reponse.json.summary === 'object', 'summary absent');
  assert.deepEqual(Object.keys(reponse.json).sort(), [...CLES_RACINE].sort());
  assert.deepEqual(Object.keys(reponse.json.summary).sort(), [...CLES_RESUME].sort());
  assert.deepEqual(champsInterditsPresents(reponse.json), []);
  assert.deepEqual(champsInterditsPresents(reponse.json.summary), []);
  assert.equal(typeof reponse.json.summary.chiffreAffaires, 'number');
  for (const cle of CLES_RESUME) {
    if (cle === 'chiffreAffaires') continue;
    assert.equal(
      Number.isInteger(reponse.json.summary[cle]),
      true,
      `${cle} n'est pas un entier`
    );
  }
  assert.equal(reponse.json.summary.chiffreAffaires, attendu.chiffreAffaires);
  assert.equal(reponse.json.summary.commandesPayees, attendu.commandesPayees);
  assert.equal(reponse.json.summary.commandesExpediees, attendu.commandesExpediees);
  assert.equal(reponse.json.summary.commandesLivrees, attendu.commandesLivrees);
  assert.equal(reponse.json.summary.commandesAnnulees, attendu.commandesAnnulees);
  assert.equal(reponse.json.summary.commandesEnAttente, attendu.commandesEnAttente);
  assert.equal(reponse.json.summary.totalCommandes, attendu.totalCommandes);
}

function zeros() {
  return {
    chiffreAffaires: 0,
    commandesPayees: 0,
    commandesExpediees: 0,
    commandesLivrees: 0,
    commandesAnnulees: 0,
    commandesEnAttente: 0,
    totalCommandes: 0,
  };
}

function depsIsoles(instanceDb) {
  return {
    db: instanceDb,
    requireAdmin(_req, _res, next) {
      next();
    },
    identifiantClientAdmin,
    FieldPath: {},
    TAILLE_PAGE_COMMANDES_CLIENT: 100,
    commandeDuClient: () => true,
    formaterCommandeClient: () => null,
    decoderCurseurCommandesClient: () => ({ phase: 'dated' }),
    requeteRefuseeFauteIndex: () => false,
    valeurCurseurDate: () => undefined,
    decrireDateCurseur: () => null,
    encoderCurseurCommandesClient: () => '',
    champDatePresent: () => false,
    comparerDatesCommandes: () => 0,
  };
}

async function avecRouteurIsole(instanceDb, fn) {
  const app = express();
  app.use(creerRouteurAdminClientOrders(depsIsoles(instanceDb)));
  const serveur = http.createServer(app);
  await new Promise((resolve, reject) => {
    serveur.listen(0, '127.0.0.1', (erreur) => (erreur ? reject(erreur) : resolve()));
  });
  const adresse = serveur.address();
  try {
    return await fn(`http://127.0.0.1:${adresse.port}`);
  } finally {
    await new Promise((resolve) => serveur.close(resolve));
  }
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

function commandeAppartientAuTest(snap) {
  if (!snap?.exists) return false;
  const attendu = commandesPrevues.get(snap.id);
  if (!attendu) return false;
  const data = snap.data() || {};
  const marqueur = String(data.testRunId || '');
  if (!marqueur || marqueur !== testRunId) return false;
  if (marqueur !== String(attendu.testRunId || '')) return false;
  const userId = String(data.userId || '');
  if (!uidsCrees.has(userId)) return false;
  if (userId !== String(attendu.userId || '')) return false;
  if (String(data.statut || '') !== String(attendu.statut || '')) return false;
  if (Number(data.montantRecalcule) !== Number(attendu.montantRecalcule)) return false;
  return true;
}

async function supprimerCommandeSiAppartientAuTest(id) {
  await db.runTransaction(async (transaction) => {
    const ref = db.collection('commandes').doc(id);
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return;
    if (!commandeAppartientAuTest(snapshot)) {
      throw new Error(`refus de supprimer un document hors test : ${id}`);
    }
    transaction.delete(ref);
  });
}

async function confirmerCommandesEcrites(lot) {
  const snaps = await db.getAll(
    ...lot.map((doc) => db.collection('commandes').doc(doc.id))
  );
  const absents = [];
  const etrangers = [];
  for (const snap of snaps) {
    if (!snap.exists) {
      absents.push(snap.id);
    } else if (!commandeAppartientAuTest(snap)) {
      etrangers.push(snap.id);
    }
  }
  if (absents.length || etrangers.length) {
    throw new Error(
      [
        absents.length ? `non confirmes : ${absents.join(', ')}` : '',
        etrangers.length ? `appartenance incertaine : ${etrangers.join(', ')}` : '',
      ].filter(Boolean).join(' | ')
    );
  }
}

async function ecrireCommandes(documents) {
  const ids = documents.map((doc) => doc.id);
  await assurerDocumentsAbsents(ids);
  for (const doc of documents) {
    commandesPrevues.set(doc.id, doc.data);
  }
  for (let i = 0; i < documents.length; i += 400) {
    const lot = documents.slice(i, i + 400);
    const batch = db.batch();
    for (const doc of lot) {
      batch.set(db.collection('commandes').doc(doc.id), doc.data);
    }
    await batch.commit();
    await confirmerCommandesEcrites(lot);
  }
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
  uidAdmin = `tcsa${suffixe}`;
  uidVide = `tcsv${suffixe}`;
  uidMulti = `tcsm${suffixe}`;
  uidIso = `tcsi${suffixe}`;
  uidIsoAutre = `tcsb${suffixe}`;
  uidConv = `tcsc${suffixe}`;
  uidSansDate = `tcsu${suffixe}`;
  uidResiduel = `tcsr${suffixe}`;

  await creerCompte({ uid: uidAdmin, email: `${uidAdmin}@test.local`, admin: true });
  await creerCompte({ uid: uidVide, email: `${uidVide}@test.local`, admin: false });
  await creerCompte({ uid: uidMulti, email: `${uidMulti}@test.local`, admin: false });
  await creerCompte({ uid: uidIso, email: `${uidIso}@test.local`, admin: false });
  await creerCompte({ uid: uidIsoAutre, email: `${uidIsoAutre}@test.local`, admin: false });
  await creerCompte({ uid: uidConv, email: `${uidConv}@test.local`, admin: false });
  await creerCompte({ uid: uidSansDate, email: `${uidSansDate}@test.local`, admin: false });
  await creerCompte({ uid: uidResiduel, email: `${uidResiduel}@test.local`, admin: false });

  const sessionAdmin = await jetonPour(uidAdmin);
  const sessionClient = await jetonPour(uidVide);
  tokenAdmin = sessionAdmin.idToken;
  tokenClient = sessionClient.idToken;

  const prefixe = `tcs${suffixe}`;
  const datePaiement = new Date('2026-06-15T10:00:00.000Z');
  const updatedAt = new Date('2026-06-15T10:05:00.000Z');

  await ecrireCommandes([
    {
      id: `${prefixe}-m-payee`,
      data: corpsCommande(uidMulti, {
        statut: 'payée',
        montantRecalcule: 2100,
        total: 21,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_multi_payee',
      }),
    },
    {
      id: `${prefixe}-m-expediee`,
      data: corpsCommande(uidMulti, {
        statut: 'expédiée',
        montantRecalcule: 1000,
        total: 10,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_multi_expediee',
      }),
    },
    {
      id: `${prefixe}-m-livree`,
      data: corpsCommande(uidMulti, {
        statut: 'livrée',
        montantRecalcule: 400,
        total: 4,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_multi_livree',
      }),
    },
    {
      id: `${prefixe}-m-annulee`,
      data: corpsCommande(uidMulti, {
        statut: 'annulée',
        montantRecalcule: 9999,
        total: 99.99,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_multi_annulee',
      }),
    },
    {
      id: `${prefixe}-m-attente`,
      data: corpsCommande(uidMulti, {
        statut: 'en_attente',
        montantRecalcule: 500,
        total: 5,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_multi_attente',
      }),
    },
    {
      id: `${prefixe}-i-payee`,
      data: corpsCommande(uidIso, {
        statut: 'payée',
        montantRecalcule: 1000,
        total: 10,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_iso_payee',
      }),
    },
    {
      id: `${prefixe}-b-livree-1`,
      data: corpsCommande(uidIsoAutre, {
        statut: 'livrée',
        montantRecalcule: 99999,
        total: 999.99,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_iso_autre_1',
      }),
    },
    {
      id: `${prefixe}-b-livree-2`,
      data: corpsCommande(uidIsoAutre, {
        statut: 'livrée',
        montantRecalcule: 88888,
        total: 888.88,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_iso_autre_2',
      }),
    },
    {
      id: `${prefixe}-c-1999`,
      data: corpsCommande(uidConv, {
        statut: 'payée',
        montantRecalcule: 1999,
        total: 19.99,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_conv_1999',
      }),
    },
    {
      id: `${prefixe}-u-sans-date`,
      data: corpsCommande(uidSansDate, {
        statut: 'payée',
        montantRecalcule: 2500,
        total: 25,
        sansDate: true,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_sans_date',
      }),
    },
    {
      id: `${prefixe}-r-preparation`,
      data: corpsCommande(uidResiduel, {
        statut: 'en_preparation',
        montantRecalcule: 777,
        total: 7.77,
        datePaiement,
        updatedAt,
        stripePaymentIntentId: 'pi_residuel',
      }),
    },
  ]);

  const sansToken = await appel('GET', cheminResume(uidMulti));
  verifier('GET /admin/users/:uid/commercial-summary sans jeton', () => {
    assert.equal(sansToken.status, 401);
    return `HTTP ${sansToken.status}`;
  });

  const nonAdmin = await appel('GET', cheminResume(uidMulti), { token: tokenClient });
  verifier('GET /admin/users/:uid/commercial-summary non administrateur', () => {
    assert.equal(nonAdmin.status, 403);
    return `HTTP ${nonAdmin.status}`;
  });

  const uidGuest = 'guest_client_invalide';
  const uidEmail = 'client@test.local';
  const uidTropLong = `x${'y'.repeat(128)}`;
  const uidEspaces = 'uid avec espaces';

  const invalideGuest = await appel('GET', cheminResume(uidGuest), { token: tokenAdmin });
  const invalideEmail = await appel('GET', cheminResume(uidEmail), { token: tokenAdmin });
  const invalideLong = await appel('GET', cheminResume(uidTropLong), { token: tokenAdmin });
  const invalideEspaces = await appel('GET', cheminResume(uidEspaces), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/commercial-summary UID client invalide', () => {
    assert.equal(invalideGuest.status, 400);
    assert.equal(invalideGuest.json?.error, 'Identifiant client invalide');
    assert.equal(invalideEmail.status, 400);
    assert.equal(invalideLong.status, 400);
    assert.equal(invalideEspaces.status, 400);
    return `guest=${invalideGuest.status} email=${invalideEmail.status} long=${invalideLong.status} espaces=${invalideEspaces.status}`;
  });

  const vide = await appel('GET', cheminResume(uidVide), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/commercial-summary client sans commandes', () => {
    assertResume(vide, uidVide, zeros());
    return `HTTP ${vide.status} CA=${vide.json.summary.chiffreAffaires}`;
  });

  const multi = await appel('GET', cheminResume(uidMulti), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/commercial-summary multi-statuts CA 35', () => {
    assertResume(multi, uidMulti, {
      chiffreAffaires: 35,
      commandesPayees: 1,
      commandesExpediees: 1,
      commandesLivrees: 1,
      commandesAnnulees: 1,
      commandesEnAttente: 1,
      totalCommandes: 5,
    });
    return `CA=${multi.json.summary.chiffreAffaires}`;
  });

  const isole = await appel('GET', cheminResume(uidIso), { token: tokenAdmin });
  const isoleAutre = await appel('GET', cheminResume(uidIsoAutre), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/commercial-summary isolation entre UID', () => {
    assertResume(isole, uidIso, {
      chiffreAffaires: 10,
      commandesPayees: 1,
      commandesExpediees: 0,
      commandesLivrees: 0,
      commandesAnnulees: 0,
      commandesEnAttente: 0,
      totalCommandes: 1,
    });
    assertResume(isoleAutre, uidIsoAutre, {
      chiffreAffaires: 1888.87,
      commandesPayees: 0,
      commandesExpediees: 0,
      commandesLivrees: 2,
      commandesAnnulees: 0,
      commandesEnAttente: 0,
      totalCommandes: 2,
    });
    return `iso=${isole.json.summary.chiffreAffaires} autre=${isoleAutre.json.summary.chiffreAffaires}`;
  });

  const conversion = await appel('GET', cheminResume(uidConv), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/commercial-summary 1999 centimes = 19.99 €', () => {
    assertResume(conversion, uidConv, {
      chiffreAffaires: 19.99,
      commandesPayees: 1,
      commandesExpediees: 0,
      commandesLivrees: 0,
      commandesAnnulees: 0,
      commandesEnAttente: 0,
      totalCommandes: 1,
    });
    assert.equal(conversion.json.summary.chiffreAffaires.toFixed(2), '19.99');
    return `CA=${conversion.json.summary.chiffreAffaires}`;
  });

  const sansDate = await appel('GET', cheminResume(uidSansDate), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/commercial-summary payee sans createdAt', () => {
    assertResume(sansDate, uidSansDate, {
      chiffreAffaires: 25,
      commandesPayees: 1,
      commandesExpediees: 0,
      commandesLivrees: 0,
      commandesAnnulees: 0,
      commandesEnAttente: 0,
      totalCommandes: 1,
    });
    return `CA=${sansDate.json.summary.chiffreAffaires}`;
  });

  const residuel = await appel('GET', cheminResume(uidResiduel), { token: tokenAdmin });
  verifier('GET /admin/users/:uid/commercial-summary seau residuel not-in', () => {
    assertResume(residuel, uidResiduel, {
      chiffreAffaires: 0,
      commandesPayees: 0,
      commandesExpediees: 0,
      commandesLivrees: 0,
      commandesAnnulees: 0,
      commandesEnAttente: 1,
      totalCommandes: 1,
    });
    return `enAttente=${residuel.json.summary.commandesEnAttente}`;
  });

  verifier('GET /admin/users/:uid/commercial-summary absence de fuite de champs', () => {
    const echantillons = [vide, multi, isole, conversion, sansDate];
    for (const reponse of echantillons) {
      assert.deepEqual(champsInterditsPresents(reponse.json), []);
      assert.deepEqual(champsInterditsPresents(reponse.json.summary), []);
      assert.equal(reponse.json.orders, undefined);
      assert.equal(reponse.json.email, undefined);
      assert.equal(reponse.json.totalUtilisateurs, undefined);
      assert.equal(reponse.json.summary.totalUtilisateurs, undefined);
    }
    return `echantillons=${echantillons.length}`;
  });

  await verifierAsync('resume isole : UID invalide prioritaire sur Firestore absent : 400', async () => {
    return avecRouteurIsole(null, async (origine) => {
      const response = await fetch(`${origine}${cheminResume('guest_invalide')}`);
      const json = await response.json();
      assert.equal(response.status, 400);
      assert.equal(json.error, 'Identifiant client invalide');
      return `HTTP ${response.status}`;
    });
  });

  await verifierAsync('resume isole : Firestore indisponible : 503', async () => {
    return avecRouteurIsole(null, async (origine) => {
      const response = await fetch(`${origine}${cheminResume('uid-valide-resume')}`);
      const json = await response.json();
      assert.equal(response.status, 503);
      assert.equal(json.error, 'Firestore indisponible');
      return `HTTP ${response.status}`;
    });
  });

  await verifierAsync('resume isole : aggregation Firestore echoue : 500', async () => {
    const dbQuiEchoue = {
      collection() {
        throw new Error('FIRESTORE_SIMULE_KO');
      },
    };
    return avecRouteurIsole(dbQuiEchoue, async (origine) => {
      const response = await fetch(`${origine}${cheminResume('uid-valide-resume')}`);
      const json = await response.json();
      assert.equal(response.status, 500);
      assert.equal(json.error, 'Impossible de charger le résumé commercial du client');
      return `HTTP ${response.status}`;
    });
  });
} catch (error) {
  noter('harnais HTTP résumé commercial', false, error.message);
} finally {
  const okPreexistants = await etapeNettoyage('comptes Auth preexistants inchanges', async () => {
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
    if (!db) {
      throw new Error('Firestore indisponible pendant le nettoyage des commandes');
    }
    const idsCandidats = [...commandesPrevues.keys()];
    for (const id of idsCandidats) {
      await supprimerCommandeSiAppartientAuTest(id);
    }
    const restantsConfirmes = [];
    const restantsIncertains = [];
    for (let i = 0; i < idsCandidats.length; i += 100) {
      const lot = idsCandidats.slice(i, i + 100);
      const snaps = await db.getAll(...lot.map((id) => db.collection('commandes').doc(id)));
      for (const snap of snaps) {
        if (!snap.exists) continue;
        if (commandeAppartientAuTest(snap)) restantsConfirmes.push(snap.id);
        else restantsIncertains.push(snap.id);
      }
    }
    if (restantsConfirmes.length || restantsIncertains.length) {
      throw new Error(
        [
          restantsConfirmes.length
            ? `encore presents (appartenance test confirmee) : ${restantsConfirmes.join(', ')}`
            : '',
          restantsIncertains.length
            ? `encore presents (appartenance incertaine) : ${restantsIncertains.join(', ')}`
            : '',
        ].filter(Boolean).join(' | ')
      );
    }
  });

  let okUtilisateurs = false;
  if (!okCommandes) {
    detailsNettoyage.push(
      'utilisateurs Auth temporaires: suppression volontairement bloquee (nettoyage commandes non confirme)'
    );
    try {
      if (auth) {
        for (const uid of uidsCrees) {
          if (comptesPreexistants.has(uid)) {
            throw new Error(`refus de supprimer un compte preexistant : ${uid}`);
          }
          await auth.getUser(uid);
        }
      }
      detailsNettoyage.push('verification comptes Auth temporaires conserves: ok');
    } catch (error) {
      detailsNettoyage.push(
        `verification comptes Auth temporaires conserves: echec (${error.message})`
      );
    }
  } else {
    okUtilisateurs = await etapeNettoyage('utilisateurs Auth temporaires', async () => {
      const aSupprimer = [...uidsCrees];
      const echecsUid = [];
      for (const uid of aSupprimer) {
        if (comptesPreexistants.has(uid)) {
          echecsUid.push(`${uid} (refus de supprimer un compte preexistant)`);
          continue;
        }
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
  }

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
    'Index Firestore manquant : non teste (un succes sur emulateur ne valide pas l index composite de production).'
  );

  if (!nettoyageOk) {
    process.exitCode = 1;
    console.log('Bilan : NON CONCLUANT (nettoyage echoue).');
  }
}
