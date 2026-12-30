// Tests HTTP authentifies des routes admin utilisateurs.
// Emulateurs locaux demo-no-project uniquement.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.METADATA_SERVER_DETECTION = 'none';
const googleApplicationCredentialsInitial = process.env.GOOGLE_APPLICATION_CREDENTIALS;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const dossier = path.dirname(fileURLToPath(import.meta.url));
const port = '10000';
const UID_PROTEGE = 'RjXNXKxqjUfOdzeR5rD1pvFYLkL2';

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
if (googleApplicationCredentialsInitial !== undefined) arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
if (!String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_')) {
  arret('la cle Stripe factice sk_test_ est absente.');
}
if (String(process.env.STRIPE_SECRET_KEY).startsWith('sk_live_')) arret('une cle Stripe live est refusee.');

const resultats = [];
let enfant = null;
let db = null;
let auth = null;
let journal = [];
let uidAdmin = null;
let uidAdminCible = null;
let uidClient = null;
let uidEmailsDiff = null;
let uidComplet = null;
let uidContactDecale = null;
let uidAuthVerifie = null;
let uidEmailsMalformes = null;
let uidEmailCasse = null;
let uidInexistant = null;
let emailClient = null;
let emailContactDiff = null;
let emailComplet = null;
let emailContactDecale = null;
let emailAuthVerifie = null;
let tokenAdmin = null;
let tokenClient = null;
let protegeCree = false;
let nettoyageOk = false;
const profilsTemporaires = new Set();
const detailsNettoyage = [];
const uidsCrees = new Set();
const comptesPreexistants = new Map();

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? '[OK]' : '[ECHEC]'} ${nom}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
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
  if (processus.exitCode !== null || processus.signalCode !== null) return Promise.resolve();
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

async function creerCompte({ uid, email, admin = false, emailVerified = false, displayName }) {
  if (comptesPreexistants.has(uid)) {
    throw new Error(`UID temporaire en collision avec un compte preexistant : ${uid}`);
  }
  if (uidsCrees.has(uid)) {
    throw new Error(`UID temporaire deja cree : ${uid}`);
  }
  const champs = { uid, email, emailVerified };
  if (displayName !== undefined) champs.displayName = displayName;
  await auth.createUser(champs);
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

function tokensMs(user) {
  return Date.parse(user?.tokensValidAfterTime || '') || 0;
}

async function jetonEncoreValide(idToken) {
  try {
    await auth.verifyIdToken(idToken, true);
    return true;
  } catch {
    return false;
  }
}

async function listerTousLesUtilisateurs(token) {
  const users = [];
  let pageToken = null;
  let premiere = null;
  do {
    const chemin = pageToken
      ? `/admin/users?pageToken=${encodeURIComponent(pageToken)}`
      : '/admin/users';
    const reponse = await appel('GET', chemin, { token });
    if (!premiere) premiere = reponse;
    if (reponse.status !== 200 || !Array.isArray(reponse.json?.users)) {
      return { premiere, status: reponse.status, json: reponse.json, users };
    }
    users.push(...reponse.json.users);
    pageToken = reponse.json.nextPageToken || null;
  } while (pageToken);
  return { premiere, status: 200, json: premiere.json, users };
}

function trouver(users, uid) {
  return (users || []).find((item) => item?.uid === uid) || null;
}

function cheminFiche(uid) {
  return `/admin/users/${encodeURIComponent(uid)}`;
}

function estIso8601(valeur) {
  if (typeof valeur !== 'string' || !valeur) return false;
  const date = new Date(valeur);
  return !Number.isNaN(date.getTime()) && valeur === date.toISOString();
}

function clesInterditesPresentes(valeur, trouvees = new Set()) {
  if (!valeur || typeof valeur !== 'object') return [...trouvees];
  for (const [cle, contenu] of Object.entries(valeur)) {
    if (
      [
        'passwordHash',
        'passwordSalt',
        'salt',
        'customClaims',
        'multiFactor',
        'tokensValidAfterTime',
        'providerData',
        'refreshToken',
        'idToken',
      ].includes(cle)
    ) {
      trouvees.add(cle);
    }
    clesInterditesPresentes(contenu, trouvees);
  }
  return [...trouvees];
}

async function journauxAdmin() {
  if (!db || !uidAdmin) return [];
  const snap = await db.collection('admin_audit_log').where('actorUid', '==', uidAdmin).get();
  return snap.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
}

function trouverJournal(entrees, action, targetId) {
  return entrees.find((item) => item.action === action && item.targetId === targetId) || null;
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
  uidAdmin = `adm${suffixe}`;
  uidAdminCible = `adc${suffixe}`;
  uidClient = `cli${suffixe}`;
  uidEmailsDiff = `emd${suffixe}`;
  uidComplet = `cpl${suffixe}`;
  uidContactDecale = `dec${suffixe}`;
  uidAuthVerifie = `ver${suffixe}`;
  uidEmailsMalformes = `mal${suffixe}`;
  uidEmailCasse = `cas${suffixe}`;
  uidInexistant = `abs${suffixe}`;
  emailClient = `${uidClient}@test.local`;
  emailContactDiff = `contact-${uidEmailsDiff}@test.local`;
  emailComplet = `${uidComplet}@test.local`;
  emailContactDecale = `actuel-${uidContactDecale}@test.local`;
  emailAuthVerifie = `${uidAuthVerifie}@test.local`;

  await creerCompte({ uid: uidAdmin, email: `${uidAdmin}@test.local`, admin: true });
  await creerCompte({ uid: uidAdminCible, email: `${uidAdminCible}@test.local`, admin: true });
  await creerCompte({ uid: uidClient, email: emailClient, admin: false });
  await creerCompte({
    uid: uidEmailsDiff,
    email: `${uidEmailsDiff}@test.local`,
    admin: false,
  });
  await creerCompte({
    uid: uidComplet,
    email: emailComplet,
    admin: false,
    displayName: 'Lea Martin',
  });
  await creerCompte({
    uid: uidContactDecale,
    email: `${uidContactDecale}@test.local`,
    admin: false,
  });
  await creerCompte({
    uid: uidAuthVerifie,
    email: emailAuthVerifie,
    admin: false,
    emailVerified: true,
  });
  await creerCompte({
    uid: uidEmailsMalformes,
    email: `${uidEmailsMalformes}@test.local`,
    admin: false,
  });
  await creerCompte({
    uid: uidEmailCasse,
    email: `${uidEmailCasse}@test.local`,
    admin: false,
  });

  const sessionAdmin = await jetonPour(uidAdmin);
  const sessionClient = await jetonPour(uidClient);
  tokenAdmin = sessionAdmin.idToken;
  tokenClient = sessionClient.idToken;

  if (comptesPreexistants.has(UID_PROTEGE)) {
    protegeCree = false;
  } else {
    await creerCompte({
      uid: UID_PROTEGE,
      email: `protege${suffixe}@test.local`,
      admin: false,
    });
    protegeCree = true;
  }
  const etatProtegeInitial = await auth.getUser(UID_PROTEGE);

  const refProfilClient = db.collection('users').doc(uidClient);
  const snapProfilClient = await refProfilClient.get();
  if (snapProfilClient.exists) {
    throw new Error(`profil Firestore temporaire deja present : ${uidClient}`);
  }
  await refProfilClient.set({
    email: emailClient,
    verifiedContactEmail: emailClient,
    emailContactVerified: true,
    emailContactVerifiedAt: new Date('2026-01-15T10:00:00.000Z'),
  });
  profilsTemporaires.add(uidClient);

  const refProfilEmailsDiff = db.collection('users').doc(uidEmailsDiff);
  const snapProfilEmailsDiff = await refProfilEmailsDiff.get();
  if (snapProfilEmailsDiff.exists) {
    throw new Error(`profil Firestore temporaire deja present : ${uidEmailsDiff}`);
  }
  await refProfilEmailsDiff.set({
    email: emailContactDiff,
    prenom: 'Camille',
    nom: 'Dupont',
    verifiedContactEmail: emailContactDiff,
    emailContactVerified: true,
    emailContactVerifiedAt: new Date('2026-02-01T12:00:00.000Z'),
  });
  profilsTemporaires.add(uidEmailsDiff);

  const refProfilComplet = db.collection('users').doc(uidComplet);
  if ((await refProfilComplet.get()).exists) {
    throw new Error(`profil Firestore temporaire deja present : ${uidComplet}`);
  }
  await refProfilComplet.set({
    email: emailComplet,
    prenom: 'Lea',
    nom: 'Martin',
    telephone: '0601020304',
    adresse: { adresse: '1 rue Test', ville: 'Lyon', codePostal: '69001' },
    avatar: 'https://example.test/avatar.png',
    createdAt: new Date('2026-03-01T08:00:00.000Z'),
    isGuest: false,
    emailContactVerified: true,
    verifiedContactEmail: emailComplet,
    emailContactVerifiedAt: new Date('2026-03-02T08:00:00.000Z'),
  });
  profilsTemporaires.add(uidComplet);

  const refProfilDecale = db.collection('users').doc(uidContactDecale);
  if ((await refProfilDecale.get()).exists) {
    throw new Error(`profil Firestore temporaire deja present : ${uidContactDecale}`);
  }
  await refProfilDecale.set({
    email: emailContactDecale,
    prenom: 'Nora',
    verifiedContactEmail: `ancien-${uidContactDecale}@test.local`,
    emailContactVerified: true,
    emailContactVerifiedAt: new Date('2026-04-01T09:00:00.000Z'),
  });
  profilsTemporaires.add(uidContactDecale);

  const refProfilAuthVerifie = db.collection('users').doc(uidAuthVerifie);
  if ((await refProfilAuthVerifie.get()).exists) {
    throw new Error(`profil Firestore temporaire deja present : ${uidAuthVerifie}`);
  }
  await refProfilAuthVerifie.set({
    email: emailAuthVerifie,
    emailContactVerified: false,
    verifiedContactEmail: null,
    emailContactVerifiedAt: null,
  });
  profilsTemporaires.add(uidAuthVerifie);

  const refProfilMalforme = db.collection('users').doc(uidEmailsMalformes);
  if ((await refProfilMalforme.get()).exists) {
    throw new Error(`profil Firestore temporaire deja present : ${uidEmailsMalformes}`);
  }
  await refProfilMalforme.set({
    email: { invalide: true },
    verifiedContactEmail: 42,
    emailContactVerified: true,
    prenom: 'Malo',
  });
  profilsTemporaires.add(uidEmailsMalformes);

  const refProfilCasse = db.collection('users').doc(uidEmailCasse);
  if ((await refProfilCasse.get()).exists) {
    throw new Error(`profil Firestore temporaire deja present : ${uidEmailCasse}`);
  }
  await refProfilCasse.set({
    email: '  Contact@Test.Local  ',
    verifiedContactEmail: 'contact@test.local',
    emailContactVerified: true,
    emailContactVerifiedAt: new Date('2026-05-01T10:00:00.000Z'),
  });
  profilsTemporaires.add(uidEmailCasse);

  const sansTokenListe = await appel('GET', '/admin/users');
  noter(
    'GET /admin/users sans token',
    sansTokenListe.status === 401,
    `HTTP ${sansTokenListe.status}`
  );

  const sansTokenBlock = await appel('POST', `/admin/users/${uidClient}/block`);
  noter(
    'POST /admin/users/:uid/block sans token',
    sansTokenBlock.status === 401,
    `HTTP ${sansTokenBlock.status}`
  );

  const sansTokenUnblock = await appel('POST', `/admin/users/${uidClient}/unblock`);
  noter(
    'POST /admin/users/:uid/unblock sans token',
    sansTokenUnblock.status === 401,
    `HTTP ${sansTokenUnblock.status}`
  );

  const clientListe = await appel('GET', '/admin/users', { token: tokenClient });
  noter(
    'GET /admin/users non administrateur',
    clientListe.status === 403,
    `HTTP ${clientListe.status}`
  );

  const clientBlock = await appel('POST', `/admin/users/${uidClient}/block`, {
    token: tokenClient,
  });
  noter(
    'POST /admin/users/:uid/block non administrateur',
    clientBlock.status === 403,
    `HTTP ${clientBlock.status}`
  );

  const clientUnblock = await appel('POST', `/admin/users/${uidClient}/unblock`, {
    token: tokenClient,
  });
  noter(
    'POST /admin/users/:uid/unblock non administrateur',
    clientUnblock.status === 403,
    `HTTP ${clientUnblock.status}`
  );

  const liste = await listerTousLesUtilisateurs(tokenAdmin);
  const ligneAdmin = trouver(liste.users, uidAdmin);
  const ligneClient = trouver(liste.users, uidClient);
  const ligneAdminCible = trouver(liste.users, uidAdminCible);
  const ligneEmailsDiff = trouver(liste.users, uidEmailsDiff);
  noter(
    'GET /admin/users',
    liste.premiere?.status === 200
      && liste.premiere?.json?.success === true
      && Array.isArray(liste.premiere?.json?.users)
      && (liste.premiere.json.nextPageToken === null
        || typeof liste.premiere.json.nextPageToken === 'string')
      && !!ligneAdmin
      && ligneAdmin.isAdmin === true
      && ligneAdmin.disabled === false
      && ligneAdmin.email === `${uidAdmin}@test.local`
      && ligneAdmin.profileExists === false
      && ligneAdmin.prenom === null
      && ligneAdmin.nom === null
      && !!ligneClient
      && ligneClient.isAdmin === false
      && ligneClient.disabled === false
      && ligneClient.email === emailClient
      && ligneClient.contactEmail === emailClient
      && ligneClient.verifiedContactEmail === emailClient
      && ligneClient.emailContactVerified === true
      && ligneClient.profileExists === true
      && !!ligneAdminCible
      && ligneAdminCible.isAdmin === true
      && !!ligneEmailsDiff
      && ligneEmailsDiff.email === `${uidEmailsDiff}@test.local`
      && ligneEmailsDiff.contactEmail === emailContactDiff,
    `HTTP ${liste.premiere?.status} (${liste.users.length} utilisateurs)`
  );

  const listeDefaut = await appel('GET', '/admin/users', { token: tokenAdmin });
  const listeLimite100 = await appel('GET', '/admin/users?limit=100', { token: tokenAdmin });
  noter(
    'GET /admin/users limite par defaut',
    listeDefaut.status === 200
      && Array.isArray(listeDefaut.json?.users)
      && listeDefaut.json.users.length <= 100
      && listeLimite100.status === 200
      && listeLimite100.json?.users?.length === listeDefaut.json.users.length
      && (listeDefaut.json.users[0]?.uid || null)
        === (listeLimite100.json.users[0]?.uid || null)
      && (listeDefaut.json.nextPageToken || null)
        === (listeLimite100.json.nextPageToken || null),
    `HTTP ${listeDefaut.status} count=${listeDefaut.json?.users?.length}`
  );

  const pageLimit2 = await appel('GET', '/admin/users?limit=2', { token: tokenAdmin });
  noter(
    'GET /admin/users limit=2 page 1',
    pageLimit2.status === 200
      && pageLimit2.json?.success === true
      && Array.isArray(pageLimit2.json?.users)
      && pageLimit2.json.users.length === 2
      && typeof pageLimit2.json.nextPageToken === 'string'
      && pageLimit2.json.nextPageToken.length > 0,
    `HTTP ${pageLimit2.status} count=${pageLimit2.json?.users?.length}`
  );

  const pagesLimite2 = [];
  if (pageLimit2.status === 200 && Array.isArray(pageLimit2.json?.users)) {
    pagesLimite2.push(pageLimit2);
    let jeton = pageLimit2.json.nextPageToken || null;
    let gardeFou = 0;
    while (jeton && gardeFou < 50) {
      gardeFou += 1;
      const suivante = await appel(
        'GET',
        `/admin/users?limit=2&pageToken=${encodeURIComponent(jeton)}`,
        { token: tokenAdmin }
      );
      pagesLimite2.push(suivante);
      if (suivante.status !== 200 || !Array.isArray(suivante.json?.users)) break;
      jeton = suivante.json.nextPageToken || null;
    }
  }

  const uidsPagesLimite2 = pagesLimite2.flatMap((page) =>
    (page.json?.users || []).map((item) => item.uid)
  );
  const uidsPagesUniques = new Set(uidsPagesLimite2);
  const dernierePageLimite2 = pagesLimite2[pagesLimite2.length - 1];
  const page2Limite2 = pagesLimite2[1];
  noter(
    'GET /admin/users limit=2 pagination reelle',
    pagesLimite2.length >= 2
      && page2Limite2?.status === 200
      && Array.isArray(page2Limite2?.json?.users)
      && page2Limite2.json.users.length >= 1
      && page2Limite2.json.users.length <= 2
      && uidsPagesUniques.size === uidsPagesLimite2.length
      && uidsPagesLimite2.length >= 3
      && uidsPagesLimite2.includes(uidAdmin)
      && uidsPagesLimite2.includes(uidClient)
      && uidsPagesLimite2.includes(uidEmailsDiff),
    `pages=${pagesLimite2.length} uids=${uidsPagesLimite2.length}`
  );

  noter(
    'GET /admin/users derniere page',
    !!dernierePageLimite2
      && dernierePageLimite2.status === 200
      && Array.isArray(dernierePageLimite2.json?.users)
      && dernierePageLimite2.json.nextPageToken === null
      && dernierePageLimite2.json.users.length <= 2
      && uidsPagesLimite2.length >= 3
      && (
        dernierePageLimite2.json.users.length >= 1
        || pagesLimite2.slice(0, -1).some((page) => (page.json?.users || []).length > 0)
      ),
    `HTTP ${dernierePageLimite2?.status} count=${dernierePageLimite2?.json?.users?.length} nextPageToken=${dernierePageLimite2?.json?.nextPageToken}`
  );

  const authOrdre = [];
  let jetonAuth;
  do {
    const pageAuth = await auth.listUsers(2, jetonAuth);
    authOrdre.push(...pageAuth.users.map((user) => user.uid));
    jetonAuth = pageAuth.pageToken;
  } while (jetonAuth);
  noter(
    'GET /admin/users ordre Auth conserve',
    uidsPagesLimite2.length === authOrdre.length
      && uidsPagesLimite2.every((uid, index) => uid === authOrdre[index]),
    `api=${uidsPagesLimite2.length} auth=${authOrdre.length}`
  );

  const limiteZero = await appel('GET', '/admin/users?limit=0', { token: tokenAdmin });
  const limiteTropGrande = await appel('GET', '/admin/users?limit=1001', { token: tokenAdmin });
  const limiteTexte = await appel('GET', '/admin/users?limit=abc', { token: tokenAdmin });
  noter(
    'GET /admin/users limite invalide',
    limiteZero.status === 400
      && limiteZero.json?.error === 'Paramètre limit invalide'
      && limiteTropGrande.status === 400
      && limiteTropGrande.json?.error === 'Paramètre limit invalide'
      && limiteTexte.status === 400
      && limiteTexte.json?.error === 'Paramètre limit invalide',
    `0=${limiteZero.status} 1001=${limiteTropGrande.status} abc=${limiteTexte.status}`
  );

  const limiteDupliqueAbc = await appel(
    'GET',
    '/admin/users?limit=2&limit=abc',
    { token: tokenAdmin }
  );
  const limiteDupliqueNombres = await appel(
    'GET',
    '/admin/users?limit=2&limit=3',
    { token: tokenAdmin }
  );
  const limiteVide = await appel('GET', '/admin/users?limit=', { token: tokenAdmin });
  const limiteDeux = await appel('GET', '/admin/users?limit=2', { token: tokenAdmin });
  noter(
    'GET /admin/users limit duplique ou vide',
    limiteDupliqueAbc.status === 400
      && limiteDupliqueAbc.json?.error === 'Paramètre limit invalide'
      && limiteDupliqueNombres.status === 400
      && limiteDupliqueNombres.json?.error === 'Paramètre limit invalide'
      && limiteVide.status === 400
      && limiteVide.json?.error === 'Paramètre limit invalide'
      && limiteDeux.status === 200
      && limiteDeux.json?.success === true
      && Array.isArray(limiteDeux.json?.users)
      && limiteDeux.json.users.length === 2,
    `2+abc=${limiteDupliqueAbc.status} 2+3=${limiteDupliqueNombres.status} vide=${limiteVide.status} limit2=${limiteDeux.status}`
  );

  noter(
    'GET /admin/users profil Firestore absent',
    ligneAdmin?.profileExists === false
      && ligneAdmin?.prenom === null
      && ligneAdmin?.nom === null
      && ligneAdmin?.contactEmail === null
      && ligneAdmin?.email === `${uidAdmin}@test.local`
      && ligneAdminCible?.profileExists === false,
    `admin.profileExists=${ligneAdmin?.profileExists}`
  );

  noter(
    'GET /admin/users profil incomplet',
    ligneClient?.profileExists === true
      && ligneClient?.prenom === null
      && ligneClient?.nom === null
      && ligneClient?.contactEmail === emailClient
      && ligneClient?.emailContactVerified === true,
    `prenom=${ligneClient?.prenom} nom=${ligneClient?.nom}`
  );

  noter(
    'GET /admin/users emails Auth et contact differents',
    ligneEmailsDiff?.profileExists === true
      && ligneEmailsDiff?.email === `${uidEmailsDiff}@test.local`
      && ligneEmailsDiff?.contactEmail === emailContactDiff
      && ligneEmailsDiff?.verifiedContactEmail === emailContactDiff
      && ligneEmailsDiff?.emailContactVerified === true
      && ligneEmailsDiff?.prenom === 'Camille'
      && ligneEmailsDiff?.nom === 'Dupont'
      && ligneEmailsDiff?.email !== ligneEmailsDiff?.contactEmail,
    `auth=${ligneEmailsDiff?.email} contact=${ligneEmailsDiff?.contactEmail}`
  );

  noter(
    'GET /admin/users dates Firestore normalisees',
    ligneClient?.emailContactVerifiedAt === '2026-01-15T10:00:00.000Z'
      && ligneEmailsDiff?.emailContactVerifiedAt === '2026-02-01T12:00:00.000Z'
      && ligneAdmin?.emailContactVerifiedAt === null,
    `client=${ligneClient?.emailContactVerifiedAt}`
  );

  const jetonInvalide = await appel(
    'GET',
    '/admin/users?pageToken=pas-un-jeton&pageToken=invalide',
    { token: tokenAdmin }
  );
  const jetonOpaque = await appel(
    'GET',
    '/admin/users?pageToken=pas-un-jeton',
    { token: tokenAdmin }
  );
  noter(
    'GET /admin/users pageToken invalide',
    jetonInvalide.status === 400
      && jetonInvalide.json?.error === 'Jeton de pagination invalide'
      && jetonOpaque.status !== 500,
    `duplique=${jetonInvalide.status} opaque=${jetonOpaque.status}`
  );

  if (liste.premiere?.json?.nextPageToken) {
    const page2 = await appel(
      'GET',
      `/admin/users?pageToken=${encodeURIComponent(liste.premiere.json.nextPageToken)}`,
      { token: tokenAdmin }
    );
    noter(
      'GET /admin/users pagination',
      page2.status === 200
        && page2.json?.success === true
        && Array.isArray(page2.json?.users),
      `HTTP ${page2.status}`
    );
  } else {
    noter(
      'GET /admin/users pagination (une seule page)',
      liste.premiere?.json?.nextPageToken === null,
      'nextPageToken=null'
    );
  }

  const ficheSansToken = await appel('GET', cheminFiche(uidClient));
  noter(
    'GET /admin/users/:uid sans token',
    ficheSansToken.status === 401,
    `HTTP ${ficheSansToken.status}`
  );

  const ficheTokenInvalide = await appel('GET', cheminFiche(uidClient), {
    token: 'pas-un-jeton',
  });
  noter(
    'GET /admin/users/:uid token invalide',
    ficheTokenInvalide.status === 401,
    `HTTP ${ficheTokenInvalide.status}`
  );

  const ficheNonAdmin = await appel('GET', cheminFiche(uidClient), {
    token: tokenClient,
  });
  noter(
    'GET /admin/users/:uid non administrateur',
    ficheNonAdmin.status === 403,
    `HTTP ${ficheNonAdmin.status}`
  );

  const ficheGuest = await appel('GET', cheminFiche('guest_client_invalide'), {
    token: tokenAdmin,
  });
  const ficheEmail = await appel('GET', cheminFiche('client@test.local'), {
    token: tokenAdmin,
  });
  const ficheLong = await appel('GET', cheminFiche(`x${'y'.repeat(128)}`), {
    token: tokenAdmin,
  });
  const ficheEspaces = await appel('GET', cheminFiche('uid avec espaces'), {
    token: tokenAdmin,
  });
  noter(
    'GET /admin/users/:uid UID invalide',
    ficheGuest.status === 400
      && ficheGuest.json?.error === 'Identifiant client invalide'
      && ficheEmail.status === 400
      && ficheLong.status === 400
      && ficheEspaces.status === 400,
    `guest=${ficheGuest.status} email=${ficheEmail.status} long=${ficheLong.status} espaces=${ficheEspaces.status}`
  );

  const ficheInexistante = await appel('GET', cheminFiche(uidInexistant), {
    token: tokenAdmin,
  });
  noter(
    'GET /admin/users/:uid Auth inexistant',
    ficheInexistante.status === 404
      && ficheInexistante.json?.error === 'Utilisateur introuvable'
      && ficheInexistante.json?.user === undefined,
    `HTTP ${ficheInexistante.status}`
  );

  const authAdminAvantFiche = await auth.getUser(uidAdmin);
  const ficheSansProfil = await appel('GET', cheminFiche(uidAdmin), {
    token: tokenAdmin,
  });
  const authAdminApresFiche = await auth.getUser(uidAdmin);
  const userSansProfil = ficheSansProfil.json?.user;
  noter(
    'GET /admin/users/:uid sans profil Firestore',
    ficheSansProfil.status === 200
      && ficheSansProfil.json?.success === true
      && userSansProfil?.uid === uidAdmin
      && userSansProfil?.profileExists === false
      && userSansProfil?.email === `${uidAdmin}@test.local`
      && userSansProfil?.prenom === null
      && userSansProfil?.nom === null
      && userSansProfil?.telephone === null
      && userSansProfil?.adresse === null
      && userSansProfil?.avatar === null
      && userSansProfil?.contactEmail === null
      && userSansProfil?.emailContactVerified === false
      && userSansProfil?.emailContactVerifiedAt === null
      && userSansProfil?.createdAt === null
      && userSansProfil?.isGuest === false
      && userSansProfil?.isAdmin === true
      && userSansProfil?.disabled === false
      && authAdminApresFiche.disabled === authAdminAvantFiche.disabled
      && (authAdminApresFiche.email || null) === (authAdminAvantFiche.email || null),
    `HTTP ${ficheSansProfil.status} profileExists=${userSansProfil?.profileExists}`
  );

  const ficheIncomplet = await appel('GET', cheminFiche(uidClient), {
    token: tokenAdmin,
  });
  const userIncomplet = ficheIncomplet.json?.user;
  noter(
    'GET /admin/users/:uid profil incomplet',
    ficheIncomplet.status === 200
      && userIncomplet?.profileExists === true
      && userIncomplet?.uid === uidClient
      && userIncomplet?.email === emailClient
      && userIncomplet?.contactEmail === emailClient
      && userIncomplet?.prenom === null
      && userIncomplet?.nom === null
      && userIncomplet?.telephone === null
      && userIncomplet?.adresse === null
      && userIncomplet?.avatar === null
      && userIncomplet?.createdAt === null
      && userIncomplet?.emailContactVerified === true
      && userIncomplet?.emailContactVerifiedAt === '2026-01-15T10:00:00.000Z'
      && userIncomplet?.emailVerified === false,
    `HTTP ${ficheIncomplet.status}`
  );

  const ficheComplet = await appel('GET', cheminFiche(uidComplet), {
    token: tokenAdmin,
  });
  const userComplet = ficheComplet.json?.user;
  noter(
    'GET /admin/users/:uid profil complet',
    ficheComplet.status === 200
      && userComplet?.uid === uidComplet
      && userComplet?.profileExists === true
      && userComplet?.displayName === 'Lea Martin'
      && userComplet?.prenom === 'Lea'
      && userComplet?.nom === 'Martin'
      && userComplet?.telephone === '0601020304'
      && userComplet?.adresse?.adresse === '1 rue Test'
      && userComplet?.adresse?.ville === 'Lyon'
      && userComplet?.adresse?.codePostal === '69001'
      && userComplet?.avatar === 'https://example.test/avatar.png'
      && userComplet?.contactEmail === emailComplet
      && userComplet?.emailContactVerified === true
      && userComplet?.emailContactVerifiedAt === '2026-03-02T08:00:00.000Z'
      && userComplet?.createdAt === '2026-03-01T08:00:00.000Z'
      && userComplet?.isGuest === false
      && userComplet?.isAdmin === false
      && typeof userComplet?.creationTime === 'string'
      && userComplet?.creationTime.length > 0,
    `HTTP ${ficheComplet.status}`
  );

  const ficheEmailsDiff = await appel('GET', cheminFiche(uidEmailsDiff), {
    token: tokenAdmin,
  });
  const userEmailsDiff = ficheEmailsDiff.json?.user;
  noter(
    'GET /admin/users/:uid emails Auth et contact differents',
    ficheEmailsDiff.status === 200
      && userEmailsDiff?.email === `${uidEmailsDiff}@test.local`
      && userEmailsDiff?.contactEmail === emailContactDiff
      && userEmailsDiff?.email !== userEmailsDiff?.contactEmail
      && userEmailsDiff?.emailContactVerified === true
      && userEmailsDiff?.prenom === 'Camille',
    `auth=${userEmailsDiff?.email} contact=${userEmailsDiff?.contactEmail}`
  );

  const ficheAuthVerifie = await appel('GET', cheminFiche(uidAuthVerifie), {
    token: tokenAdmin,
  });
  const userAuthVerifie = ficheAuthVerifie.json?.user;
  noter(
    'GET /admin/users/:uid email Firebase independant du contact',
    ficheAuthVerifie.status === 200
      && userAuthVerifie?.emailVerified === true
      && userAuthVerifie?.emailContactVerified === false
      && userAuthVerifie?.verifiedContactEmail === null
      && userAuthVerifie?.emailContactVerifiedAt === null,
    `emailVerified=${userAuthVerifie?.emailVerified} contact=${userAuthVerifie?.emailContactVerified}`
  );

  const ficheDecale = await appel('GET', cheminFiche(uidContactDecale), {
    token: tokenAdmin,
  });
  const userDecale = ficheDecale.json?.user;
  noter(
    'GET /admin/users/:uid contact verifie mais adresses differentes',
    ficheDecale.status === 200
      && userDecale?.profileExists === true
      && userDecale?.contactEmail === emailContactDecale
      && userDecale?.verifiedContactEmail === `ancien-${uidContactDecale}@test.local`
      && userDecale?.emailContactVerified === false
      && userDecale?.emailContactVerifiedAt === '2026-04-01T09:00:00.000Z',
    `contact=${userDecale?.contactEmail} verified=${userDecale?.emailContactVerified}`
  );

  const secretsFiches = [
    ficheSansProfil.json,
    ficheIncomplet.json,
    ficheComplet.json,
    ficheEmailsDiff.json,
    ficheAuthVerifie.json,
    ficheDecale.json,
  ].flatMap((corps) => clesInterditesPresentes(corps));
  noter(
    'GET /admin/users/:uid sans donnees sensibles',
    secretsFiches.length === 0,
    secretsFiches.length ? secretsFiches.join(',') : 'aucune cle interdite'
  );

  noter(
    'GET /admin/users/:uid ouvertures successives',
    ficheSansProfil.status === 200
      && ficheComplet.status === 200
      && ficheSansProfil.json?.user?.uid === uidAdmin
      && ficheComplet.json?.user?.uid === uidComplet
      && ficheSansProfil.json?.user?.uid !== ficheComplet.json?.user?.uid
      && ficheComplet.json?.user?.telephone === '0601020304'
      && ficheSansProfil.json?.user?.telephone === null,
    `a=${ficheSansProfil.json?.user?.uid} b=${ficheComplet.json?.user?.uid}`
  );

  noter(
    'GET /admin/users/:uid dates Auth valides',
    estIso8601(userIncomplet?.creationTime)
      && estIso8601(userIncomplet?.lastSignInTime)
      && estIso8601(ligneClient?.creationTime)
      && estIso8601(ligneClient?.lastSignInTime),
    `creation=${userIncomplet?.creationTime} lastSignIn=${userIncomplet?.lastSignInTime}`
  );

  noter(
    'GET /admin/users/:uid dates Auth normalisees',
    estIso8601(userComplet?.creationTime)
      && (userComplet?.lastSignInTime === null || estIso8601(userComplet.lastSignInTime))
      && !String(userComplet?.creationTime || '').includes('GMT')
      && userSansProfil?.createdAt === null
      && userSansProfil?.emailContactVerifiedAt === null
      && userIncomplet?.createdAt === null,
    `creation=${userComplet?.creationTime} lastSignIn=${userComplet?.lastSignInTime}`
  );

  noter(
    'GET /admin/users/:uid email de contact chaine',
    typeof userIncomplet?.contactEmail === 'string'
      && userIncomplet?.contactEmail === emailClient
      && typeof userIncomplet?.verifiedContactEmail === 'string'
      && userIncomplet?.verifiedContactEmail === emailClient,
    `contact=${userIncomplet?.contactEmail}`
  );

  noter(
    'GET /admin/users/:uid email de contact absent',
    userSansProfil?.contactEmail === null
      && userSansProfil?.verifiedContactEmail === null,
    `contact=${userSansProfil?.contactEmail}`
  );

  const ficheMalforme = await appel('GET', cheminFiche(uidEmailsMalformes), {
    token: tokenAdmin,
  });
  const userMalforme = ficheMalforme.json?.user;
  noter(
    'GET /admin/users/:uid email de contact malforme',
    ficheMalforme.status === 200
      && userMalforme?.profileExists === true
      && userMalforme?.contactEmail === null
      && userMalforme?.verifiedContactEmail === null
      && userMalforme?.emailContactVerified === false
      && userMalforme?.prenom === 'Malo'
      && clesInterditesPresentes(ficheMalforme.json).length === 0,
    `contact=${userMalforme?.contactEmail} verifiedField=${userMalforme?.verifiedContactEmail}`
  );

  noter(
    'GET /admin/users/:uid verifiedContactEmail malforme',
    userMalforme?.verifiedContactEmail === null
      && typeof userMalforme?.verifiedContactEmail !== 'number',
    `verifiedContactEmail=${userMalforme?.verifiedContactEmail}`
  );

  const ficheCasse = await appel('GET', cheminFiche(uidEmailCasse), {
    token: tokenAdmin,
  });
  const userCasse = ficheCasse.json?.user;
  noter(
    'GET /admin/users/:uid verification stricte conservee',
    ficheCasse.status === 200
      && userCasse?.contactEmail === '  Contact@Test.Local  '
      && userCasse?.verifiedContactEmail === 'contact@test.local'
      && userCasse?.emailContactVerified === true
      && userDecale?.emailContactVerified === false
      && userMalforme?.emailContactVerified === false,
    `casse=${userCasse?.emailContactVerified} decale=${userDecale?.emailContactVerified} malforme=${userMalforme?.emailContactVerified}`
  );

  const selfBlock = await appel('POST', `/admin/users/${uidAdmin}/block`, {
    token: tokenAdmin,
  });
  const adminApresSelfBlock = await auth.getUser(uidAdmin);
  noter(
    'POST /admin/users/:uid/block self-block',
    selfBlock.status === 400
      && selfBlock.json?.error === 'Action impossible sur ce compte'
      && adminApresSelfBlock.disabled === false,
    `HTTP ${selfBlock.status}`
  );

  const selfUnblock = await appel('POST', `/admin/users/${uidAdmin}/unblock`, {
    token: tokenAdmin,
  });
  const adminApresSelfUnblock = await auth.getUser(uidAdmin);
  noter(
    'POST /admin/users/:uid/unblock self-unblock',
    selfUnblock.status === 400
      && selfUnblock.json?.error === 'Action impossible sur ce compte'
      && adminApresSelfUnblock.disabled === false,
    `HTTP ${selfUnblock.status}`
  );

  const etatAdminCibleAvant = await auth.getUser(uidAdminCible);
  const blockAdmin = await appel('POST', `/admin/users/${uidAdminCible}/block`, {
    token: tokenAdmin,
  });
  const adminCibleApresBlock = await auth.getUser(uidAdminCible);
  noter(
    'POST /admin/users/:uid/block compte administrateur',
    blockAdmin.status === 403
      && blockAdmin.json?.error === 'Action impossible sur un compte administrateur'
      && adminCibleApresBlock.disabled === etatAdminCibleAvant.disabled
      && adminCibleApresBlock.customClaims?.admin === true,
    `HTTP ${blockAdmin.status}`
  );

  const unblockAdmin = await appel('POST', `/admin/users/${uidAdminCible}/unblock`, {
    token: tokenAdmin,
  });
  const adminCibleApresUnblock = await auth.getUser(uidAdminCible);
  noter(
    'POST /admin/users/:uid/unblock compte administrateur',
    unblockAdmin.status === 403
      && unblockAdmin.json?.error === 'Action impossible sur un compte administrateur'
      && adminCibleApresUnblock.disabled === etatAdminCibleAvant.disabled,
    `HTTP ${unblockAdmin.status}`
  );

  const blockProtege = await appel('POST', `/admin/users/${UID_PROTEGE}/block`, {
    token: tokenAdmin,
  });
  const protegeApresBlock = await auth.getUser(UID_PROTEGE);
  noter(
    'POST /admin/users/:uid/block UID protege',
    blockProtege.status === 403
      && blockProtege.json?.error === 'Action impossible sur un compte administrateur'
      && protegeApresBlock.disabled === etatProtegeInitial.disabled
      && tokensMs(protegeApresBlock) === tokensMs(etatProtegeInitial),
    `HTTP ${blockProtege.status}`
  );

  const unblockProtege = await appel('POST', `/admin/users/${UID_PROTEGE}/unblock`, {
    token: tokenAdmin,
  });
  const protegeApresUnblock = await auth.getUser(UID_PROTEGE);
  noter(
    'POST /admin/users/:uid/unblock UID protege',
    unblockProtege.status === 403
      && unblockProtege.json?.error === 'Action impossible sur un compte administrateur'
      && protegeApresUnblock.disabled === etatProtegeInitial.disabled
      && tokensMs(protegeApresUnblock) === tokensMs(etatProtegeInitial),
    `HTTP ${unblockProtege.status}`
  );

  const clientAvantBlock = await auth.getUser(uidClient);
  const tokensAvantBlock = tokensMs(clientAvantBlock);
  const blockClient = await appel('POST', `/admin/users/${uidClient}/block`, {
    token: tokenAdmin,
  });
  const clientApresBlock = await auth.getUser(uidClient);
  const tokensApresBlock = tokensMs(clientApresBlock);
  const jetonClientToujoursValide = await jetonEncoreValide(tokenClient);
  noter(
    'POST /admin/users/:uid/block',
    blockClient.status === 200
      && blockClient.json?.success === true
      && blockClient.json?.message === 'Compte bloqué avec succès'
      && blockClient.json?.uid === uidClient
      && clientApresBlock.disabled === true,
    `HTTP ${blockClient.status}`
  );
  noter(
    'blocage revoque les refresh tokens',
    clientApresBlock.disabled === true
      && jetonClientToujoursValide === false
      && tokensApresBlock > 0
      && tokensApresBlock >= tokensAvantBlock
      && Math.abs(Date.now() - tokensApresBlock) < 30000,
    `tokensValidAfterTime ${clientAvantBlock.tokensValidAfterTime || '(absent)'} -> ${clientApresBlock.tokensValidAfterTime || '(absent)'}`
  );

  const listeApresBlock = await listerTousLesUtilisateurs(tokenAdmin);
  const ligneClientBloque = trouver(listeApresBlock.users, uidClient);
  noter(
    'GET /admin/users apres blocage',
    listeApresBlock.status === 200
      && ligneClientBloque?.disabled === true
      && ligneClientBloque?.uid === uidClient,
    `disabled=${ligneClientBloque?.disabled}`
  );

  const journauxApresBlock = await journauxAdmin();
  const journalBlock = trouverJournal(journauxApresBlock, 'block_user', uidClient);
  noter(
    'journal audit block_user',
    !!journalBlock
      && journalBlock.actorUid === uidAdmin
      && journalBlock.before?.disabled === clientAvantBlock.disabled
      && journalBlock.after?.disabled === true,
    journalBlock ? `targetId=${journalBlock.targetId}` : 'entree absente'
  );

  const unblockClient = await appel('POST', `/admin/users/${uidClient}/unblock`, {
    token: tokenAdmin,
  });
  const clientApresUnblock = await auth.getUser(uidClient);
  const tokensApresUnblock = tokensMs(clientApresUnblock);
  noter(
    'POST /admin/users/:uid/unblock',
    unblockClient.status === 200
      && unblockClient.json?.success === true
      && unblockClient.json?.message === 'Compte débloqué avec succès'
      && unblockClient.json?.uid === uidClient
      && clientApresUnblock.disabled === false,
    `HTTP ${unblockClient.status}`
  );
  noter(
    'deblocage ne revoque pas les jetons',
    clientApresUnblock.disabled === false
      && tokensApresUnblock === tokensApresBlock
      && (clientApresUnblock.tokensValidAfterTime || null)
        === (clientApresBlock.tokensValidAfterTime || null),
    `tokensValidAfterTime ${clientApresBlock.tokensValidAfterTime || '(absent)'} -> ${clientApresUnblock.tokensValidAfterTime || '(absent)'}`
  );

  const listeApresUnblock = await listerTousLesUtilisateurs(tokenAdmin);
  const ligneClientDebloque = trouver(listeApresUnblock.users, uidClient);
  noter(
    'GET /admin/users apres deblocage',
    listeApresUnblock.status === 200
      && ligneClientDebloque?.disabled === false
      && ligneClientDebloque?.uid === uidClient,
    `disabled=${ligneClientDebloque?.disabled}`
  );

  const journauxApresUnblock = await journauxAdmin();
  const journalUnblock = trouverJournal(journauxApresUnblock, 'unblock_user', uidClient);
  noter(
    'journal audit unblock_user',
    !!journalUnblock
      && journalUnblock.actorUid === uidAdmin
      && journalUnblock.before?.disabled === true
      && journalUnblock.after?.disabled === false,
    journalUnblock ? `targetId=${journalUnblock.targetId}` : 'entree absente'
  );

  const blockInexistant = await appel('POST', `/admin/users/${uidInexistant}/block`, {
    token: tokenAdmin,
  });
  noter(
    'POST /admin/users/:uid/block utilisateur inexistant',
    blockInexistant.status === 404
      && blockInexistant.json?.error === 'Impossible de bloquer ce compte'
      && !comptesPreexistants.has(uidInexistant)
      && !uidsCrees.has(uidInexistant),
    `HTTP ${blockInexistant.status}`
  );

  const unblockInexistant = await appel('POST', `/admin/users/${uidInexistant}/unblock`, {
    token: tokenAdmin,
  });
  noter(
    'POST /admin/users/:uid/unblock utilisateur inexistant',
    unblockInexistant.status === 404
      && unblockInexistant.json?.error === 'Impossible de débloquer ce compte',
    `HTTP ${unblockInexistant.status}`
  );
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

  const okProfil = await etapeNettoyage('profils Firestore temporaires', async () => {
    if (!db) return;
    for (const uid of profilsTemporaires) {
      await db.collection('users').doc(uid).delete();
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
  });

  const okUtilisateurs = await etapeNettoyage('utilisateurs Auth temporaires', async () => {
    const aSupprimer = [...uidsCrees];
    for (const uid of aSupprimer) {
      await supprimerUtilisateur(uid);
    }
    if (uidsCrees.size > 0) {
      throw new Error(`uids encore presents : ${[...uidsCrees].join(', ')}`);
    }
    if (!protegeCree && auth) {
      await auth.getUser(UID_PROTEGE);
    }
  });

  const okServeur = await etapeNettoyage('arret du backend local', async () => {
    await arreterServeur(enfant);
  });

  nettoyageOk = okPreexistants && okProfil && okJournaux && okUtilisateurs && okServeur;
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
  console.log(`UID protege ${UID_PROTEGE} : ${protegeCree ? 'cree puis supprime' : 'preexistant conserve'}`);

  if (!nettoyageOk) {
    process.exitCode = 1;
    console.log('Bilan : NON CONCLUANT (nettoyage echoue).');
  }
}
