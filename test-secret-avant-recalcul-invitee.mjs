// Tests cibles : secret invite verifie avant recalcul et disponibilite.
// Emulateurs locaux demo-no-project uniquement.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

process.env.METADATA_SERVER_DETECTION = 'none';
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const dossier = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function arret(message) {
  console.error(`SECURITE : ${message}`);
  process.exit(2);
}

const projets = [
  process.env.GCLOUD_PROJECT,
  process.env.GOOGLE_CLOUD_PROJECT,
  process.env.FIREBASE_PROJECT_ID,
].filter(Boolean);

if (process.env.MISSODORA_ENV !== 'test') arret('MISSODORA_ENV doit valoir test.');
if (projets.length === 0 || projets.some((id) => id !== 'demo-no-project')) {
  arret('le projet doit etre demo-no-project.');
}
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8180') {
  arret('Firestore Emulator inattendu.');
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9199') {
  arret('Auth Emulator inattendu.');
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
}

const PORT_SUITE = '10004';
const port = PORT_SUITE;
const urlSuite = `http://127.0.0.1:${port}`;

const resultats = [];
let enfant = null;
let db = null;
let auth = null;
let journal = [];

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? 'OK  ' : 'ECHEC'} ${nom}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(nom);
}

async function lireTexte(url) {
  const response = await fetch(url);
  return { status: response.status, texte: await response.text() };
}

async function verifierEmulateurs() {
  const firestore = await lireTexte('http://127.0.0.1:8180/');
  const authReponse = await lireTexte('http://127.0.0.1:9199/');
  if (firestore.status !== 200 || !firestore.texte.includes('Ok')) {
    arret('le port 8180 ne repond pas comme l emulateur Firestore.');
  }
  if (authReponse.status !== 200 || !authReponse.texte.includes('authEmulator')) {
    arret('le port 9199 ne repond pas comme l emulateur Auth.');
  }
}

async function jetonPour(uid, email) {
  try {
    await auth.getUser(uid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    await auth.createUser({ uid, email });
  }
  const jetonPersonnalise = await auth.createCustomToken(uid);
  const response = await fetch(
    'http://127.0.0.1:9199/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-no-project',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: jetonPersonnalise, returnSecureToken: true }),
    },
  );
  const corps = await response.json();
  if (!response.ok || !corps.idToken) arret(`jeton refuse pour ${uid}.`);
  return corps.idToken;
}

async function appel(methode, chemin, { token, body, session } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (session) {
    headers['X-Guest-Session-Id'] = session.guestSessionId;
    headers['X-Guest-Session-Secret'] = session.guestSessionSecret;
  }
  const response = await fetch(`${urlSuite}${chemin}`, {
    method: methode,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const texte = await response.text();
  let json = null;
  try {
    json = texte ? JSON.parse(texte) : null;
  } catch {
    json = { raw: texte };
  }
  return { status: response.status, json };
}

function portSuiteOccupe() {
  return new Promise((resolve, reject) => {
    const serveur = net.createServer();
    serveur.once('error', (error) => {
      if (error && error.code === 'EADDRINUSE') {
        resolve(true);
        return;
      }
      reject(error);
    });
    serveur.listen(Number(port), '127.0.0.1', () => {
      serveur.close((error) => {
        if (error) reject(error);
        else resolve(false);
      });
    });
  });
}

async function refuserSiPortSuiteOccupe() {
  if (await portSuiteOccupe()) {
    arret(`le port ${port} de la suite est occupe.`);
  }
}

function enfantSuiteVivant() {
  return Boolean(enfant && enfant.pid && enfant.exitCode === null && enfant.signalCode === null);
}

async function attendreSante() {
  const debut = Date.now();
  while (Date.now() - debut < 20000) {
    if (!enfantSuiteVivant()) {
      arret(`le processus enfant de la suite n est pas vivant. Journal: ${journal.join('').slice(-500)}`);
    }
    try {
      const response = await fetch(`${urlSuite}/health`);
      const json = await response.json();
      const journalCourant = journal.join('');
      if (
        response.ok &&
        enfantSuiteVivant() &&
        journalCourant.includes(`Server running on port ${port}`) &&
        Number(json.port) === Number(port)
      ) {
        return json;
      }
    } catch {
      // serveur de la suite pas encore pret
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  arret(`serveur de la suite injoignable. Journal: ${journal.join('').slice(-500)}`);
}

async function demarrerServeur() {
  await refuserSiPortSuiteOccupe();
  journal = [];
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
    STRIPE_SECRET_KEY: 'sk_test_missodora_secret_recalcul_not_a_real_key',
    PORT: PORT_SUITE,
    MISSODORA_LIMITE_INVITE_CREATION_MAX: '200',
    MISSODORA_LIMITE_INVITE_REQUETES_MAX: '2000',
    MISSODORA_LIMITE_INVITE_SECRET_MAX: '80',
  };
  delete envServeur.GOOGLE_APPLICATION_CREDENTIALS;
  envServeur.PORT = PORT_SUITE;
  enfant = spawn(process.execPath, ['server.js'], {
    cwd: dossier,
    env: envServeur,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!enfant.pid) {
    arret('le processus enfant de la suite n a pas demarre.');
  }
  enfant.stdout.on('data', (morceau) => journal.push(String(morceau)));
  enfant.stderr.on('data', (morceau) => journal.push(String(morceau)));
}

async function arreterServeur() {
  const pidEnfant = enfant && enfant.pid ? enfant.pid : null;
  if (enfant && enfant.exitCode === null) {
    await new Promise((resolve, reject) => {
      const minuteur = setTimeout(() => {
        reject(new Error('le processus enfant de la suite ne s est pas arrete.'));
      }, 10000);
      enfant.once('exit', () => {
        clearTimeout(minuteur);
        resolve();
      });
      if (enfant.exitCode !== null) {
        clearTimeout(minuteur);
        resolve();
        return;
      }
      enfant.kill();
    });
  }
  enfant = null;
  const debut = Date.now();
  while (Date.now() - debut < 10000) {
    const occupe = await portSuiteOccupe();
    if (!occupe) {
      try {
        await fetch(`${urlSuite}/health`);
      } catch {
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  arret(`le serveur de la suite n a pas libere le port ${port}${pidEnfant ? ` pid=${pidEnfant}` : ''}.`);
}

const articleValide = {
  productId: '101',
  contenance: '100ml',
  quantite: 1,
};

const articleInexistant = {
  productId: '999999',
  contenance: '100ml',
  quantite: 1,
};

async function compterCommandes(guestSessionId) {
  const snap = await db
    .collection('sessions_invitees')
    .doc(guestSessionId)
    .collection('commandes')
    .get();
  return snap.size;
}

try {
  await verifierEmulateurs();
  await refuserSiPortSuiteOccupe();

  const { initializeApp } = await import('firebase-admin/app');
  const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
  const { getAuth } = await import('firebase-admin/auth');
  initializeApp({ projectId: 'demo-no-project' });
  db = getFirestore();
  auth = getAuth();

  const { creerModuleSessionsInvitees } = require('./guestSessions.js');
  const { trouverProduitsIndisponibles, reponseProduitIndisponible } = require('./productAvailability.js');

  const compteurs = { recalcul: 0, disponibilite: 0 };
  const productById = new Map([
    ['101', { id: '101', nom: 'DUBAI OUD ROYAL' }],
  ]);

  const moduleTest = creerModuleSessionsInvitees({
    db,
    FieldValue,
    crypto: require('crypto'),
    requireUser: (_req, _res, next) => next(),
    recalculerMontantCommande: async ({ articles }) => {
      compteurs.recalcul += 1;
      const article = articles[0] || {};
      if (String(article.productId) === '999999') {
        const error = new Error('Produit inconnu');
        error.status = 400;
        error.code = 'PRODUIT_INCONNU';
        throw error;
      }
      return {
        montantCents: 14999,
        detail: [{
          productId: '101',
          contenance: '100ml',
          source: 'normal',
          nom: 'DUBAI OUD ROYAL',
          prixUnitaire: 149.99,
        }],
      };
    },
    trouverProduitsIndisponibles: async (...args) => {
      compteurs.disponibilite += 1;
      return trouverProduitsIndisponibles(...args);
    },
    productById,
    reponseProduitIndisponible,
  });

  const sessionModule = await moduleTest.creerSession();
  const secretFaux = '00'.repeat(32);

  compteurs.recalcul = 0;
  compteurs.disponibilite = 0;
  const aModule = await moduleTest.creerCommandeInvitee({
    guestSessionId: sessionModule.guestSessionId,
    secret: secretFaux,
    clientOrderKey: 'mod-a',
    articles: [articleValide],
  });
  noter(
    'A module secret invalide panier valide 401',
    aModule.ok === false && aModule.status === 401 && aModule.error === 'SESSION_INVALIDE',
    `status=${aModule.status} error=${aModule.error || ''}`,
  );
  noter('A module aucun recalcul', compteurs.recalcul === 0, `recalcul=${compteurs.recalcul}`);
  noter('A module aucune lecture disponibilite', compteurs.disponibilite === 0, `dispo=${compteurs.disponibilite}`);
  noter('A module aucune commande creee', (await compterCommandes(sessionModule.guestSessionId)) === 0);

  compteurs.recalcul = 0;
  compteurs.disponibilite = 0;
  const bModule = await moduleTest.creerCommandeInvitee({
    guestSessionId: sessionModule.guestSessionId,
    secret: secretFaux,
    clientOrderKey: 'mod-b',
    articles: [articleInexistant],
  });
  noter(
    'B module secret invalide produit inexistant 401',
    bModule.ok === false && bModule.status === 401 && bModule.error === 'SESSION_INVALIDE',
    `status=${bModule.status} error=${bModule.error || ''}`,
  );
  noter('B module aucun recalcul', compteurs.recalcul === 0, `recalcul=${compteurs.recalcul}`);

  await db.collection('product_availability').doc('101').set({ disponible: false });
  compteurs.recalcul = 0;
  compteurs.disponibilite = 0;
  const cModule = await moduleTest.creerCommandeInvitee({
    guestSessionId: sessionModule.guestSessionId,
    secret: secretFaux,
    clientOrderKey: 'mod-c',
    articles: [articleValide],
  });
  noter(
    'C module secret invalide produit indisponible 401',
    cModule.ok === false && cModule.status === 401 && cModule.error === 'SESSION_INVALIDE',
    `status=${cModule.status} error=${cModule.error || ''}`,
  );
  noter('C module aucune lecture disponibilite', compteurs.disponibilite === 0, `dispo=${compteurs.disponibilite}`);
  noter('C module aucun recalcul', compteurs.recalcul === 0, `recalcul=${compteurs.recalcul}`);

  compteurs.recalcul = 0;
  compteurs.disponibilite = 0;
  const dModule = await moduleTest.creerCommandeInvitee({
    guestSessionId: sessionModule.guestSessionId,
    secret: sessionModule.guestSessionSecret,
    clientOrderKey: 'mod-d',
    articles: [articleInexistant],
  });
  noter(
    'D module secret valide produit inexistant 400',
    dModule.ok === false && dModule.status === 400,
    `status=${dModule.status} error=${dModule.error || ''}`,
  );
  noter('D module recalcul declenche', compteurs.recalcul === 1, `recalcul=${compteurs.recalcul}`);

  compteurs.recalcul = 0;
  compteurs.disponibilite = 0;
  const eModule = await moduleTest.creerCommandeInvitee({
    guestSessionId: sessionModule.guestSessionId,
    secret: sessionModule.guestSessionSecret,
    clientOrderKey: 'mod-e',
    articles: [articleValide],
  });
  noter(
    'E module secret valide produit indisponible 409',
    eModule.ok === false && eModule.status === 409,
    `status=${eModule.status} error=${eModule.error || ''}`,
  );
  noter('E module lecture disponibilite declenchee', compteurs.disponibilite === 1, `dispo=${compteurs.disponibilite}`);
  await db.collection('product_availability').doc('101').delete();

  await demarrerServeur();
  const sante = await attendreSante();
  noter(
    'serveur enfant local sur 10004',
    sante?.status === 'OK' && Number(sante.port) === 10004,
    `environment=${sante?.environment || ''}`,
  );

  const sessionHttp = await appel('POST', '/invite/sessions', { body: {} });
  noter('F creation session HTTP 201', sessionHttp.status === 201);
  const session = {
    guestSessionId: sessionHttp.json?.guestSessionId,
    guestSessionSecret: sessionHttp.json?.guestSessionSecret,
  };
  const sessionFausse = {
    guestSessionId: session.guestSessionId,
    guestSessionSecret: secretFaux,
  };

  const aHttp = await appel('POST', '/invite/commandes', {
    session: sessionFausse,
    body: { clientOrderKey: 'http-a', articles: [articleValide] },
  });
  noter(
    'A HTTP secret invalide panier valide 401',
    aHttp.status === 401 && aHttp.json?.error === 'SESSION_INVALIDE',
    `status=${aHttp.status} error=${aHttp.json?.error || ''}`,
  );
  noter('A HTTP aucune commande creee', (await compterCommandes(session.guestSessionId)) === 0);

  const bHttp = await appel('POST', '/invite/commandes', {
    session: sessionFausse,
    body: { clientOrderKey: 'http-b', articles: [articleInexistant] },
  });
  noter(
    'B HTTP secret invalide produit inexistant 401',
    bHttp.status === 401 && bHttp.json?.error === 'SESSION_INVALIDE',
    `status=${bHttp.status} error=${bHttp.json?.error || ''}`,
  );

  await db.collection('product_availability').doc('101').set({ disponible: false });
  const cHttp = await appel('POST', '/invite/commandes', {
    session: sessionFausse,
    body: { clientOrderKey: 'http-c', articles: [articleValide] },
  });
  noter(
    'C HTTP secret invalide produit indisponible 401',
    cHttp.status === 401 && cHttp.json?.error === 'SESSION_INVALIDE',
    `status=${cHttp.status} error=${cHttp.json?.error || ''}`,
  );

  const dHttp = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'http-d', articles: [articleInexistant] },
  });
  noter(
    'D HTTP secret valide produit inexistant 400',
    dHttp.status === 400,
    `status=${dHttp.status} error=${dHttp.json?.error || ''}`,
  );

  const eHttp = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'http-e', articles: [articleValide] },
  });
  noter(
    'E HTTP secret valide produit indisponible 409',
    eHttp.status === 409,
    `status=${eHttp.status} error=${eHttp.json?.error || ''}`,
  );
  await db.collection('product_availability').doc('101').delete();

  const creation = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'http-ok', articles: [articleValide] },
  });
  noter(
    'F creation normale 201',
    creation.status === 201 && Boolean(creation.json?.guestOrderId),
    `status=${creation.status}`,
  );
  const rejeu = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'http-ok', articles: [articleValide] },
  });
  noter(
    'F rejeu idempotent 200',
    rejeu.status === 200 && rejeu.json?.guestOrderId === creation.json?.guestOrderId,
    `status=${rejeu.status}`,
  );

  const sessionRevoke = await appel('POST', '/invite/sessions', { body: {} });
  const revocation = await appel('POST', '/invite/sessions/revoke', {
    session: sessionRevoke.json,
    body: {},
  });
  const apresRevoke = await appel('POST', '/invite/commandes', {
    session: sessionRevoke.json,
    body: { clientOrderKey: 'http-rev', articles: [articleValide] },
  });
  noter('F revocation acceptee', revocation.status === 200);
  noter('F creation refusee apres revocation', apresRevoke.status === 410);

  const sessionExp = await appel('POST', '/invite/sessions', { body: {} });
  await db.collection('sessions_invitees').doc(sessionExp.json.guestSessionId).update({
    expiresAt: new Date(Date.now() - 1000),
  });
  const apresExp = await appel('POST', '/invite/commandes', {
    session: sessionExp.json,
    body: { clientOrderKey: 'http-exp', articles: [articleValide] },
  });
  noter('F creation refusee apres expiration', apresExp.status === 410);

  const uidA = 'secret-recalcul-a';
  const tokenA = await jetonPour(uidA, 'secret-recalcul-a@test.local');
  await db.collection('users').doc(uidA).set({
    email: 'secret-recalcul-a@test.local',
    verifiedContactEmail: 'secret-recalcul-a@test.local',
    emailContactVerified: true,
  });
  const sessionMig = await appel('POST', '/invite/sessions', { body: {} });
  const commandeMig = await appel('POST', '/invite/commandes', {
    session: sessionMig.json,
    body: { clientOrderKey: 'http-mig', articles: [articleValide] },
  });
  const migration = await appel('POST', '/commandes/migration-session', {
    token: tokenA,
    body: {
      guestSessionId: sessionMig.json.guestSessionId,
      guestSessionSecret: sessionMig.json.guestSessionSecret,
    },
  });
  noter(
    'F migration 201',
    commandeMig.status === 201 && migration.status === 201,
    `creation=${commandeMig.status} migration=${migration.status}`,
  );

  const sessionCourse = await appel('POST', '/invite/sessions', { body: {} });
  const uidCourse = 'secret-recalcul-c';
  const tokenCourse = await jetonPour(uidCourse, 'secret-recalcul-c@test.local');
  const [creationCourse, migrationCourse] = await Promise.all([
    appel('POST', '/invite/commandes', {
      session: sessionCourse.json,
      body: { clientOrderKey: 'http-course', articles: [articleValide] },
    }),
    appel('POST', '/commandes/migration-session', {
      token: tokenCourse,
      body: {
        guestSessionId: sessionCourse.json.guestSessionId,
        guestSessionSecret: sessionCourse.json.guestSessionSecret,
      },
    }),
  ]);
  const sessionCourseSnap = await db.collection('sessions_invitees').doc(sessionCourse.json.guestSessionId).get();
  noter(
    'F concurrence creation/migration : session finale migree',
    sessionCourseSnap.data()?.status === 'migree'
      && (migrationCourse.status === 201 || migrationCourse.status === 200)
      && (creationCourse.status === 201 || creationCourse.status === 409),
    `creation=${creationCourse.status} migration=${migrationCourse.status} status=${sessionCourseSnap.data()?.status || ''}`,
  );

  const sessionRevCourse = await appel('POST', '/invite/sessions', { body: {} });
  const [creationRevCourse, revokeCourse] = await Promise.all([
    appel('POST', '/invite/commandes', {
      session: sessionRevCourse.json,
      body: { clientOrderKey: 'http-rev-course', articles: [articleValide] },
    }),
    appel('POST', '/invite/sessions/revoke', {
      session: sessionRevCourse.json,
      body: {},
    }),
  ]);
  const sessionRevSnap = await db.collection('sessions_invitees').doc(sessionRevCourse.json.guestSessionId).get();
  const commandesRev = await compterCommandes(sessionRevCourse.json.guestSessionId);
  noter(
    'F concurrence creation/revocation : etat final coherent',
    (sessionRevSnap.data()?.status === 'revoquee' || sessionRevSnap.data()?.status === 'ouverte')
      && (revokeCourse.status === 200)
      && (creationRevCourse.status === 201 || creationRevCourse.status === 410)
      && commandesRev <= 1,
    `creation=${creationRevCourse.status} revoke=${revokeCourse.status} status=${sessionRevSnap.data()?.status || ''} n=${commandesRev}`,
  );

  await arreterServeur();
  noter('port 10004 libere', !(await portSuiteOccupe()));

  const reussis = resultats.filter((item) => item.ok).length;
  console.log(`RESULTAT ${reussis}/${resultats.length}`);
} catch (error) {
  console.error('ECHEC TEST', error.message);
  try {
    if (db) await db.collection('product_availability').doc('101').delete();
  } catch {
    // nettoyage de disponibilite au mieux
  }
  try {
    await arreterServeur();
  } catch (arretErreur) {
    console.error('ECHEC ARRET', arretErreur.message);
  }
  const reussis = resultats.filter((item) => item.ok).length;
  console.log(`RESULTAT ${reussis}/${resultats.length}`);
  process.exitCode = 1;
}
