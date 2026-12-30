// Tests HTTP cibles de GET /factures/:commandeId/telecharger
// (routes/invoiceDownload.js). Emulateurs locaux demo-no-project uniquement.
//
// Garde-fous de securite :
// - Refus si MISSODORA_ENV n'est pas test, si le projet n'est pas demo-no-project,
//   si Firestore/Auth ne pointent pas vers 127.0.0.1:8180 / 127.0.0.1:9199,
//   si GOOGLE_APPLICATION_CREDENTIALS est present, ou si la cle Stripe n'est
//   pas une sk_test_ (sk_live_ refusee).
// - Inventaire Auth prealable : aucun UID temporaire en collision, aucune
//   suppression d'un compte preexistant.
// - Documents Firestore crees et supprimes uniquement par identifiant explicite.
// - Identifiants prefixes tidl* distincts des tests existants
//   (paiement-migre-*, middleware-*).
// - HTTP 500 et 503 hors perimetre : jamais attendus, jamais comptes comme testes.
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
const port = '10009';
const urlSuite = `http://127.0.0.1:${port}`;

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
let nettoyageOk = false;
const detailsNettoyage = [];
const comptesPreexistants = new Map();
const uidsCrees = new Set();
const docsCommandesCrees = [];
const docsFacturesCrees = [];
const docsGenerationsCrees = [];
const docsGenerationsHistoriqueCrees = [];
const docsAuditCibles = [];

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? '[OK]' : '[ECHEC]'} ${nom}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

async function verifierAsync(nom, fn) {
  try {
    const detail = await fn();
    noter(nom, true, typeof detail === 'string' ? detail : '');
  } catch (error) {
    noter(nom, false, error.message);
  }
}

function masquerSecrets(texte) {
  return String(texte).replace(/sk_[A-Za-z0-9_]+/g, 'sk_[masque]');
}

function afficherJournauxServeur() {
  const extrait = masquerSecrets(journal.join(''));
  if (extrait.trim()) console.error(extrait.slice(-2500));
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
        const sante = await lireTexte(`${urlSuite}/health`);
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

async function creerCompte({ uid, email }) {
  if (comptesPreexistants.has(uid)) {
    throw new Error(`UID temporaire en collision avec un compte preexistant : ${uid}`);
  }
  if (uidsCrees.has(uid)) {
    throw new Error(`UID temporaire deja cree : ${uid}`);
  }
  await auth.createUser({ uid, email });
  uidsCrees.add(uid);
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
    },
  );
  const corps = await echange.json();
  if (!echange.ok || !corps.idToken) {
    throw new Error(`jeton refuse pour ${uid}`);
  }
  return corps.idToken;
}

function decoderChargeUtile(jeton) {
  const partie = String(jeton || '').split('.')[1] || '';
  const normalise = partie.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(normalise, 'base64').toString('utf8'));
}

async function attendreCreationDistincte(uid) {
  const creation = (await auth.getUser(uid)).metadata.creationTime;
  const limite = Date.now() + 4000;
  while (Date.now() < limite && new Date().toUTCString() === creation) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function appel(methode, chemin, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${urlSuite}${chemin}`, {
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

async function jetonAvecGeneration(uid, email) {
  await creerCompte({ uid, email });
  docsGenerationsCrees.push(uid);
  await attendreCreationDistincte(uid);
  const tokenInitial = await jetonPour(uid);
  try {
    const initialisation = await appel('POST', '/account/generation', {
      token: tokenInitial,
      body: {},
    });
    if (initialisation.status !== 200 && initialisation.status !== 201) {
      throw new Error(
        `initialisation de generation refusee pour ${uid}: ${initialisation.status} ${initialisation.json?.code || initialisation.json?.error || ''}`,
      );
    }
    const tokenRenouvele = await jetonPour(uid);
    const charge = decoderChargeUtile(tokenRenouvele);
    if (!charge.missodoraGeneration || !charge.missodoraIncarnation) {
      throw new Error(`claims de generation absents apres renouvellement pour ${uid}`);
    }
    const generationSnap = await db.collection('generations_actives').doc(uid).get();
    if (!generationSnap.exists) {
      throw new Error(`generation active absente pour ${uid}`);
    }
    return tokenRenouvele;
  } finally {
    const generationSnap = await db.collection('generations_actives').doc(uid).get();
    const identifiantGeneration = generationSnap.exists
      ? generationSnap.data()?.generation
      : '';
    if (identifiantGeneration && !docsGenerationsHistoriqueCrees.includes(identifiantGeneration)) {
      docsGenerationsHistoriqueCrees.push(identifiantGeneration);
    }
  }
}

async function telechargerFacture(token, commandeId) {
  const response = await fetch(
    `${urlSuite}/factures/${encodeURIComponent(commandeId)}/telecharger`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  const buffer = Buffer.from(await response.arrayBuffer());
  let json = null;
  const contentType = String(response.headers.get('content-type') || '');
  if (contentType.toLowerCase().includes('application/json')) {
    try {
      json = JSON.parse(buffer.toString('utf8'));
    } catch {
      json = null;
    }
  }
  return {
    status: response.status,
    contentType,
    contentDisposition: String(response.headers.get('content-disposition') || ''),
    buffer,
    json,
  };
}

async function telechargerFactureAdmin(token, commandeId) {
  const response = await fetch(
    `${urlSuite}/admin/factures/${encodeURIComponent(commandeId)}/telecharger`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  const buffer = Buffer.from(await response.arrayBuffer());
  let json = null;
  const contentType = String(response.headers.get('content-type') || '');
  if (contentType.toLowerCase().includes('application/json')) {
    try {
      json = JSON.parse(buffer.toString('utf8'));
    } catch {
      json = null;
    }
  }
  return {
    status: response.status,
    contentType,
    contentDisposition: String(response.headers.get('content-disposition') || ''),
    buffer,
    json,
  };
}

function serialiser(data) {
  return JSON.stringify(data, (_, valeur) => {
    if (valeur && typeof valeur.toDate === 'function') {
      return valeur.toDate().toISOString();
    }
    if (valeur instanceof Date) return valeur.toISOString();
    return valeur;
  });
}

async function lireDocument(collection, id) {
  const snap = await db.collection(collection).doc(id).get();
  return snap.exists ? snap.data() : null;
}

async function listerAudits(cible) {
  const snaps = await db.collection('admin_audit_log')
    .where('targetId', '==', cible)
    .get();
  return snaps.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

async function lireCompteurAnnee(annee) {
  const snap = await db.collection('facturation').doc(`compteur_${annee}`).get();
  return snap.exists ? serialiser(snap.data()) : null;
}

function assertPdf(reponse) {
  assert.equal(reponse.status, 200, `HTTP ${reponse.status}`);
  assert.equal(
    String(reponse.contentType || '').toLowerCase().includes('application/pdf'),
    true,
    `contentType=${reponse.contentType}`,
  );
  assert.equal(
    reponse.buffer.length > 0
      && reponse.buffer.subarray(0, 4).toString('latin1') === '%PDF',
    true,
    `taille=${reponse.buffer.length}`,
  );
}

function corpsCommandePayee({ uid, email, extras = {} }) {
  return {
    userId: uid,
    statut: extras.statut || 'payée',
    montantRecalcule: extras.montantRecalcule ?? 14999,
    reductionAppliquee: extras.reductionAppliquee ?? 0,
    stripePaymentIntentId: extras.stripePaymentIntentId ?? 'pi_test_invoice_download',
    stripePaymentStatus: extras.stripePaymentStatus ?? 'succeeded',
    datePaiement: extras.datePaiement ?? new Date('2026-06-15T10:00:00.000Z'),
    createdAt: extras.createdAt ?? new Date('2026-06-15T09:00:00.000Z'),
    updatedAt: extras.updatedAt ?? new Date('2026-06-15T10:05:00.000Z'),
    detailFacturation: extras.detailFacturation ?? [
      {
        nom: 'Extrait test',
        contenance: '100ml',
        quantite: 1,
        prixUnitaire: 149.99,
        sousTotalCents: 14999,
      },
    ],
    adresseLivraison: extras.adresseLivraison ?? {
      adresse: '12 rue des Lilas',
      ville: 'Saint-Priest',
      codePostal: '69800',
    },
    clientSnapshot: extras.clientSnapshot ?? {
      prenom: 'Camille',
      nom: 'Martin',
      email,
      telephone: '0600000001',
    },
  };
}

async function assurerDocumentsAbsents(collection, ids) {
  if (ids.length === 0) return;
  const refs = ids.map((id) => db.collection(collection).doc(id));
  const snaps = await db.getAll(...refs);
  const collisions = snaps.filter((snap) => snap.exists).map((snap) => snap.id);
  if (collisions.length) {
    throw new Error(`documents ${collection} preexistants : ${collisions.join(', ')}`);
  }
}

async function ecrireCommande(id, data) {
  await assurerDocumentsAbsents('commandes', [id]);
  await db.collection('commandes').doc(id).set(data);
  docsCommandesCrees.push(id);
}

async function ecrireFacture(id, data) {
  await assurerDocumentsAbsents('factures', [id]);
  await db.collection('factures').doc(id).set(data);
  docsFacturesCrees.push(id);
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

async function supprimerParIds(collection, ids) {
  const restants = [];
  for (const id of ids) {
    await db.collection(collection).doc(id).delete();
    const snap = await db.collection(collection).doc(id).get();
    if (snap.exists) restants.push(id);
  }
  if (restants.length) {
    throw new Error(`${collection} encore presents : ${restants.join(', ')}`);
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
  try {
    await attendreSante(enfant);
  } catch (error) {
    afficherJournauxServeur();
    throw error;
  }

  const suffixe = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const uidA = `tidla${suffixe}`;
  const uidB = `tidlb${suffixe}`;
  const emailA = `${uidA}@test.local`;
  const emailB = `${uidB}@test.local`;
  const commandePayeeId = `tidl${suffixe}-payee`;
  const commandeImpayeeId = `tidl${suffixe}-impayee`;
  const commandeAbsenteId = `tidl${suffixe}-absente`;
  const commandeFichierManquantId = `tidl${suffixe}-manquant`;
  const commandeAdminId = `tidl${suffixe}-admin-statuts`;
  const commandeAttenteValideId = `tidl${suffixe}-attente-valide`;
  const commandeAnnuleeId = `tidl${suffixe}-annulee`;
  const commandeInconnuId = `tidl${suffixe}-inconnu`;
  const commandeExpedieeSansPiId = `tidl${suffixe}-exp-sans-pi`;
  const commandeExpedieeSansDetailId = `tidl${suffixe}-exp-sans-detail`;
  const commandeExpedieeMontantId = `tidl${suffixe}-exp-montant`;
  const commandeExpedieeClientId = `tidl${suffixe}-exp-client`;
  const uidAdmin = `tidladm${suffixe}`;
  let factureReadySerialisee = null;
  let compteurApresGeneration = null;
  let anneeCompteur = null;

  const tokenA = await jetonAvecGeneration(uidA, emailA);
  const tokenB = await jetonAvecGeneration(uidB, emailB);
  await creerCompte({ uid: uidAdmin, email: `${uidAdmin}@test.local` });
  await auth.setCustomUserClaims(uidAdmin, { admin: true });
  const tokenAdmin = await jetonPour(uidAdmin);

  await ecrireCommande(commandePayeeId, corpsCommandePayee({ uid: uidA, email: emailA }));
  await ecrireCommande(
    commandeImpayeeId,
    corpsCommandePayee({
      uid: uidA,
      email: emailA,
      extras: {
        statut: 'en_attente',
        stripePaymentIntentId: '',
        stripePaymentStatus: null,
        datePaiement: null,
      },
    }),
  );
  await assurerDocumentsAbsents('commandes', [commandeAbsenteId]);
  await assurerDocumentsAbsents('factures', [
    commandePayeeId,
    commandeImpayeeId,
    commandeAbsenteId,
    commandeFichierManquantId,
  ]);

  await ecrireCommande(
    commandeFichierManquantId,
    corpsCommandePayee({ uid: uidA, email: emailA }),
  );
  const factureFichierManquant = {
    orderId: commandeFichierManquantId,
    uid: uidA,
    invoiceNumber: 'FAC-2026-900001',
    year: 2026,
    status: 'ready',
    storageProvider: 'gcs',
    storageObjectName: `factures/2026/FAC-2026-900001_${commandeFichierManquantId}_absent.pdf`,
    storageFileName: `FAC-2026-900001_${commandeFichierManquantId}_absent.pdf`,
    amountCents: 14999,
    reduction: 0,
    issuedAt: new Date('2026-06-15T10:05:00.000Z'),
    completedAt: new Date('2026-06-15T10:05:00.000Z'),
    createdAt: new Date('2026-06-15T10:05:00.000Z'),
    updatedAt: new Date('2026-06-15T10:05:00.000Z'),
  };
  await ecrireFacture(commandeFichierManquantId, factureFichierManquant);
  docsAuditCibles.push(commandeFichierManquantId);

  await verifierAsync('commande inexistante : 404 sans facture', async () => {
    const avantCommande = await lireDocument('commandes', commandeAbsenteId);
    const avantFacture = await lireDocument('factures', commandeAbsenteId);
    const reponse = await telechargerFacture(tokenA, commandeAbsenteId);
    const apresCommande = await lireDocument('commandes', commandeAbsenteId);
    const apresFacture = await lireDocument('factures', commandeAbsenteId);
    assert.equal(reponse.status, 404, `HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, 'Commande introuvable');
    assert.equal(avantCommande, null);
    assert.equal(apresCommande, null);
    assert.equal(avantFacture, null);
    assert.equal(apresFacture, null);
  });

  await verifierAsync('commande non payee : 409 sans mutation', async () => {
    const avantCommande = serialiser(await lireDocument('commandes', commandeImpayeeId));
    const avantFacture = await lireDocument('factures', commandeImpayeeId);
    const reponse = await telechargerFacture(tokenA, commandeImpayeeId);
    const apresCommande = serialiser(await lireDocument('commandes', commandeImpayeeId));
    const apresFacture = await lireDocument('factures', commandeImpayeeId);
    assert.equal(reponse.status, 409, `HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, 'Commande non payée');
    assert.equal(apresCommande, avantCommande);
    assert.equal(avantFacture, null);
    assert.equal(apresFacture, null);
  });

  await verifierAsync('facture ready fichier absent : 409 client sans mutation', async () => {
    const avantCommande = serialiser(await lireDocument('commandes', commandeFichierManquantId));
    const avantFacture = serialiser(await lireDocument('factures', commandeFichierManquantId));
    const reponse = await telechargerFacture(tokenA, commandeFichierManquantId);
    const apresCommande = serialiser(await lireDocument('commandes', commandeFichierManquantId));
    const apresFacture = serialiser(await lireDocument('factures', commandeFichierManquantId));
    assert.equal(reponse.status, 409, `HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, 'FACTURE_FICHIER_INTROUVABLE');
    assert.equal(
      String(reponse.contentType || '').toLowerCase().includes('application/pdf'),
      false,
      `contentType=${reponse.contentType}`,
    );
    assert.equal(apresCommande, avantCommande);
    assert.equal(apresFacture, avantFacture);
  });

  await verifierAsync('facture ready fichier absent : 409 admin sans mutation', async () => {
    const avantCommande = serialiser(await lireDocument('commandes', commandeFichierManquantId));
    const avantFacture = serialiser(await lireDocument('factures', commandeFichierManquantId));
    const reponse = await telechargerFactureAdmin(tokenAdmin, commandeFichierManquantId);
    const apresCommande = serialiser(await lireDocument('commandes', commandeFichierManquantId));
    const apresFacture = serialiser(await lireDocument('factures', commandeFichierManquantId));
    assert.equal(reponse.status, 409, `HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, 'FACTURE_FICHIER_INTROUVABLE');
    assert.equal(
      String(reponse.contentType || '').toLowerCase().includes('application/pdf'),
      false,
      `contentType=${reponse.contentType}`,
    );
    assert.equal(apresCommande, avantCommande);
    assert.equal(apresFacture, avantFacture);
  });

  await ecrireCommande(commandeAdminId, corpsCommandePayee({ uid: uidA, email: emailA }));
  docsAuditCibles.push(commandeAdminId);
  await ecrireCommande(
    commandeAttenteValideId,
    corpsCommandePayee({
      uid: uidA,
      email: emailA,
      extras: { statut: 'en_attente' },
    }),
  );
  docsAuditCibles.push(commandeAttenteValideId);
  await ecrireCommande(
    commandeAnnuleeId,
    corpsCommandePayee({
      uid: uidA,
      email: emailA,
      extras: { statut: 'annulée' },
    }),
  );
  docsAuditCibles.push(commandeAnnuleeId);
  await ecrireCommande(
    commandeInconnuId,
    corpsCommandePayee({
      uid: uidA,
      email: emailA,
      extras: { statut: 'inconnu' },
    }),
  );
  docsAuditCibles.push(commandeInconnuId);
  await ecrireCommande(
    commandeExpedieeSansPiId,
    corpsCommandePayee({
      uid: uidA,
      email: emailA,
      extras: { statut: 'expédiée', stripePaymentIntentId: '' },
    }),
  );
  docsAuditCibles.push(commandeExpedieeSansPiId);
  await ecrireCommande(
    commandeExpedieeSansDetailId,
    corpsCommandePayee({
      uid: uidA,
      email: emailA,
      extras: { statut: 'expédiée', detailFacturation: [] },
    }),
  );
  docsAuditCibles.push(commandeExpedieeSansDetailId);
  await ecrireCommande(
    commandeExpedieeMontantId,
    corpsCommandePayee({
      uid: uidA,
      email: emailA,
      extras: { statut: 'expédiée', montantRecalcule: 0 },
    }),
  );
  docsAuditCibles.push(commandeExpedieeMontantId);
  await ecrireCommande(
    commandeExpedieeClientId,
    corpsCommandePayee({
      uid: uidA,
      email: emailA,
      extras: { statut: 'expédiée' },
    }),
  );

  await verifierAsync('telechargement PDF par le proprietaire', async () => {
    const reponse = await telechargerFacture(tokenA, commandePayeeId);
    assert.equal(reponse.status, 200, `HTTP ${reponse.status}`);
    assert.equal(
      reponse.contentType.toLowerCase().includes('application/pdf'),
      true,
      `contentType=${reponse.contentType}`,
    );
    assert.equal(
      reponse.buffer.length > 0 && reponse.buffer.subarray(0, 4).toString('latin1') === '%PDF',
      true,
      `taille=${reponse.buffer.length}`,
    );
    const facture = await lireDocument('factures', commandePayeeId);
    assert.ok(facture, 'facture absente apres telechargement');
    docsFacturesCrees.push(commandePayeeId);
    assert.equal(facture.uid, uidA);
    assert.equal(facture.orderId, commandePayeeId);
    assert.equal(facture.status, 'ready');
    assert.match(String(facture.invoiceNumber || ''), /^FAC-\d{4}-\d{6}$/);
    assert.equal(
      reponse.contentDisposition.includes(`${facture.invoiceNumber}.pdf`),
      true,
      `content-disposition=${reponse.contentDisposition}`,
    );
  });

  await verifierAsync('admin payee : PDF et facture ready reutilisee', async () => {
    const auditsAvant = await listerAudits(commandeAdminId);
    const reponse = await telechargerFactureAdmin(tokenAdmin, commandeAdminId);
    assertPdf(reponse);
    const facture = await lireDocument('factures', commandeAdminId);
    assert.ok(facture, 'facture absente apres telechargement admin');
    docsFacturesCrees.push(commandeAdminId);
    assert.equal(facture.uid, uidA);
    assert.equal(facture.orderId, commandeAdminId);
    assert.equal(facture.status, 'ready');
    assert.match(String(facture.invoiceNumber || ''), /^FAC-\d{4}-\d{6}$/);
    assert.equal(facture.amountCents, 14999);
    assert.equal(
      reponse.contentDisposition.includes(`${facture.invoiceNumber}.pdf`),
      true,
      `content-disposition=${reponse.contentDisposition}`,
    );
    factureReadySerialisee = serialiser(facture);
    anneeCompteur = facture.year;
    compteurApresGeneration = await lireCompteurAnnee(anneeCompteur);
    const audits = await listerAudits(commandeAdminId);
    const idsAvant = new Set(auditsAvant.map((audit) => audit.id));
    const nouveaux = audits.filter((audit) => !idsAvant.has(audit.id));
    assert.equal(nouveaux.length, 1);
    assert.equal(nouveaux[0].action, 'admin_download_invoice');
    assert.equal(nouveaux[0].actorUid, uidAdmin);
    assert.equal(nouveaux[0].targetId, commandeAdminId);
    assert.equal(nouveaux[0].meta?.userId, uidA);
  });

  await verifierAsync('admin payee : second telechargement immuable', async () => {
    const auditsAvant = await listerAudits(commandeAdminId);
    const reponse = await telechargerFactureAdmin(tokenAdmin, commandeAdminId);
    assertPdf(reponse);
    assert.equal(serialiser(await lireDocument('factures', commandeAdminId)), factureReadySerialisee);
    assert.equal(await lireCompteurAnnee(anneeCompteur), compteurApresGeneration);
    const audits = await listerAudits(commandeAdminId);
    const idsAvant = new Set(auditsAvant.map((audit) => audit.id));
    assert.equal(audits.filter((audit) => !idsAvant.has(audit.id)).length, 1);
    assert.equal(
      audits.filter((audit) => !idsAvant.has(audit.id))[0].action,
      'admin_download_invoice',
    );
  });

  await verifierAsync('admin expediee : PDF sans mutation de facture ready', async () => {
    await db.collection('commandes').doc(commandeAdminId).update({ statut: 'expédiée' });
    const auditsAvant = await listerAudits(commandeAdminId);
    const reponse = await telechargerFactureAdmin(tokenAdmin, commandeAdminId);
    assertPdf(reponse);
    assert.equal(serialiser(await lireDocument('factures', commandeAdminId)), factureReadySerialisee);
    assert.equal(await lireCompteurAnnee(anneeCompteur), compteurApresGeneration);
    const audits = await listerAudits(commandeAdminId);
    const idsAvant = new Set(auditsAvant.map((audit) => audit.id));
    const nouveaux = audits.filter((audit) => !idsAvant.has(audit.id));
    assert.equal(nouveaux.length, 1);
    assert.equal(nouveaux[0].actorUid, uidAdmin);
    assert.equal(nouveaux[0].meta?.userId, uidA);
  });

  await verifierAsync('admin livree : PDF sans mutation de facture ready', async () => {
    await db.collection('commandes').doc(commandeAdminId).update({ statut: 'livrée' });
    const auditsAvant = await listerAudits(commandeAdminId);
    const reponse = await telechargerFactureAdmin(tokenAdmin, commandeAdminId);
    assertPdf(reponse);
    assert.equal(serialiser(await lireDocument('factures', commandeAdminId)), factureReadySerialisee);
    assert.equal(await lireCompteurAnnee(anneeCompteur), compteurApresGeneration);
    const audits = await listerAudits(commandeAdminId);
    const idsAvant = new Set(auditsAvant.map((audit) => audit.id));
    assert.equal(audits.filter((audit) => !idsAvant.has(audit.id)).length, 1);
    assert.equal(
      audits.filter((audit) => !idsAvant.has(audit.id))[0].action,
      'admin_download_invoice',
    );
  });

  async function assertRefusAdminSansAudit(commandeId, erreurAttendue) {
    const avantCommande = serialiser(await lireDocument('commandes', commandeId));
    const avantFacture = await lireDocument('factures', commandeId);
    const auditsAvant = await listerAudits(commandeId);
    const reponse = await telechargerFactureAdmin(tokenAdmin, commandeId);
    const apresCommande = serialiser(await lireDocument('commandes', commandeId));
    const apresFacture = await lireDocument('factures', commandeId);
    const auditsApres = await listerAudits(commandeId);
    assert.equal(reponse.status, 409, `HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, erreurAttendue);
    assert.equal(apresCommande, avantCommande);
    assert.equal(serialiser(apresFacture), serialiser(avantFacture));
    assert.equal(auditsApres.length, auditsAvant.length);
    assert.equal(auditsApres.length, 0);
  }

  await verifierAsync('admin en_attente : 409 sans audit', async () => {
    await assertRefusAdminSansAudit(commandeAttenteValideId, 'Commande non payée');
  });

  await verifierAsync('admin annulee : 409 sans audit', async () => {
    await assertRefusAdminSansAudit(commandeAnnuleeId, 'Commande non payée');
  });

  await verifierAsync('admin statut inconnu : 409 sans audit', async () => {
    await assertRefusAdminSansAudit(commandeInconnuId, 'Commande non payée');
  });

  await verifierAsync('admin expediee sans PaymentIntent : 409 sans audit', async () => {
    await assertRefusAdminSansAudit(commandeExpedieeSansPiId, 'Commande non payée');
  });

  await verifierAsync('admin expediee sans detailFacturation : 409 sans audit', async () => {
    await assertRefusAdminSansAudit(commandeExpedieeSansDetailId, 'Données de facture indisponibles');
  });

  await verifierAsync('admin expediee montant invalide : 409 sans audit', async () => {
    await assertRefusAdminSansAudit(commandeExpedieeMontantId, 'Données de facture indisponibles');
  });

  await verifierAsync('client expediee : 409 non regression', async () => {
    const avantCommande = serialiser(await lireDocument('commandes', commandeExpedieeClientId));
    const avantFacture = await lireDocument('factures', commandeExpedieeClientId);
    const reponse = await telechargerFacture(tokenA, commandeExpedieeClientId);
    const apresCommande = serialiser(await lireDocument('commandes', commandeExpedieeClientId));
    const apresFacture = await lireDocument('factures', commandeExpedieeClientId);
    assert.equal(reponse.status, 409, `HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, 'Commande non payée');
    assert.equal(apresCommande, avantCommande);
    assert.equal(avantFacture, null);
    assert.equal(apresFacture, null);
  });

  await verifierAsync('refus d un autre utilisateur : 404 sans mutation', async () => {
    const avantCommande = serialiser(await lireDocument('commandes', commandePayeeId));
    const avantFacture = serialiser(await lireDocument('factures', commandePayeeId));
    const reponse = await telechargerFacture(tokenB, commandePayeeId);
    const apresCommande = serialiser(await lireDocument('commandes', commandePayeeId));
    const apresFacture = serialiser(await lireDocument('factures', commandePayeeId));
    assert.equal(reponse.status, 404, `HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, 'Commande introuvable');
    assert.equal(apresCommande, avantCommande);
    assert.equal(apresFacture, avantFacture);
  });

  await verifierAsync('identite de generation incoherente : 403 sans mutation', async () => {
    const avantCommande = serialiser(await lireDocument('commandes', commandePayeeId));
    const avantFacture = serialiser(await lireDocument('factures', commandePayeeId));
    await db.collection('generations_actives').doc(uidA).update({
      incarnation: 'c'.repeat(64),
    });
    const reponse = await telechargerFacture(tokenA, commandePayeeId);
    const apresCommande = serialiser(await lireDocument('commandes', commandePayeeId));
    const apresFacture = serialiser(await lireDocument('factures', commandePayeeId));
    assert.equal(reponse.status, 403, `HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, 'IDENTITE_GENERATION_INCOHERENTE');
    assert.equal(apresCommande, avantCommande);
    assert.equal(apresFacture, avantFacture);
  });
} catch (error) {
  console.error('ECHEC TEST:', error.message);
  afficherJournauxServeur();
  process.exitCode = 1;
} finally {
  const okAudit = await etapeNettoyage('journaux audit temporaires', async () => {
    if (!db) return;
    const ids = [];
    for (const cible of docsAuditCibles) {
      const snaps = await db.collection('admin_audit_log')
        .where('targetId', '==', cible)
        .get();
      ids.push(...snaps.docs.map((doc) => doc.id));
    }
    await supprimerParIds('admin_audit_log', ids);
  });

  const okFactures = await etapeNettoyage('factures temporaires', async () => {
    if (!db) return;
    const ids = [...new Set([...docsFacturesCrees, ...docsCommandesCrees])];
    await supprimerParIds('factures', ids);
  });

  const okCommandes = await etapeNettoyage('commandes temporaires', async () => {
    if (!db) return;
    await supprimerParIds('commandes', docsCommandesCrees);
  });

  const okGenerationsIdentites = await etapeNettoyage('generations_identites temporaires', async () => {
    if (!db) return;
    await supprimerParIds('generations_identites', docsGenerationsHistoriqueCrees);
  });

  const okGenerations = await etapeNettoyage('generations actives temporaires', async () => {
    if (!db) return;
    await supprimerParIds('generations_actives', docsGenerationsCrees);
  });

  const okUtilisateurs = await etapeNettoyage('utilisateurs Auth temporaires', async () => {
    const aSupprimer = [...uidsCrees];
    const echecsUid = [];
    for (const uid of aSupprimer) {
      try {
        await supprimerUtilisateur(uid);
      } catch (err) {
        echecsUid.push(`${uid} (${err.message})`);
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

  nettoyageOk = okAudit && okFactures && okCommandes && okGenerationsIdentites && okGenerations && okUtilisateurs && okServeur;
  const reussis = resultats.filter((item) => item.ok).length;
  const echecs = resultats.filter((item) => item.ok === false).length;

  console.log('');
  console.log(`Tests reussis : ${reussis}`);
  console.log(`Tests echoues : ${echecs}`);
  console.log(nettoyageOk
    ? 'Nettoyage : confirme'
    : `Nettoyage : ECHEC — ${detailsNettoyage.join(' ; ')}`);
  console.log(
    'Emulateurs exclusifs : Firestore 127.0.0.1:8180, Auth 127.0.0.1:9199, projet demo-no-project',
  );

  if (!nettoyageOk) {
    process.exitCode = 1;
    console.log('Bilan : NON CONCLUANT (nettoyage echoue).');
  }
}
