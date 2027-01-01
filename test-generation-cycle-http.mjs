// Tests HTTP du cycle de vie des generations d identite.
// Emulateurs locaux demo-no-project uniquement.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dossier = path.dirname(fileURLToPath(import.meta.url));

function arret(message) {
  console.error(`SECURITE : ${message}`);
  process.exit(2);
}

delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const projets = [
  process.env.GCLOUD_PROJECT,
  process.env.GOOGLE_CLOUD_PROJECT,
  process.env.FIREBASE_PROJECT_ID,
].filter(Boolean);

if (process.env.MISSODORA_ENV !== 'test') arret('MISSODORA_ENV doit valoir test.');
if (projets.length === 0 || projets.some((id) => id !== 'demo-no-project')) {
  arret('le projet doit etre demo-no-project.');
}
const HOTE_EMULATEUR = '127.0.0.1';
const PORT_FIRESTORE = String(process.env.FIRESTORE_EMULATOR_PORT || '8180');
const PORT_AUTH = String(process.env.FIREBASE_AUTH_EMULATOR_PORT || '9199');
const FIRESTORE_HOST = `${HOTE_EMULATEUR}:${PORT_FIRESTORE}`;
const AUTH_HOST = `${HOTE_EMULATEUR}:${PORT_AUTH}`;

if (process.env.FIRESTORE_EMULATOR_HOST !== FIRESTORE_HOST) {
  arret('Firestore Emulator inattendu.');
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== AUTH_HOST) {
  arret('Auth Emulator inattendu.');
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
}
if (!String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_')) {
  arret('la cle Stripe factice sk_test_ est absente.');
}

const PORT_SUITE = '10004';
if (process.env.PORT_SUITE && process.env.PORT_SUITE !== PORT_SUITE) {
  arret('PORT_SUITE doit valoir 10004.');
}
const port = PORT_SUITE;
const urlSuite = `http://127.0.0.1:${port}`;

const resultats = [];
let enfant = null;
let db = null;
let auth = null;
let journal = [];

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? 'OK  ' : 'ECHEC'} ${nom}${detail ? `— ${detail}` : ''}`);
  if (!ok) throw new Error(nom);
}

async function lireTexte(url) {
  const response = await fetch(url);
  return { status: response.status, texte: await response.text() };
}

async function verifierEmulateurs() {
  const firestore = await lireTexte(`http://${FIRESTORE_HOST}/`);
  const authReponse = await lireTexte(`http://${AUTH_HOST}/`);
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
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-no-project`,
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

async function appel(methode, chemin, { token, body, headers: headersSupplementaires } = {}) {
  const headers = { ...headersSupplementaires };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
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
      const journalCourant = journal.join('');
      if (
        response.ok &&
        enfantSuiteVivant() &&
        journalCourant.includes(`Server running on port ${port}`)
      ) {
        return;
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
    MISSODORA_ENV: 'test',
    MISSODORA_STRIPE_SIMULE: 'emulator',
    GCLOUD_PROJECT: 'demo-no-project',
    GOOGLE_CLOUD_PROJECT: 'demo-no-project',
    FIREBASE_PROJECT_ID: 'demo-no-project',
    FIRESTORE_EMULATOR_HOST: FIRESTORE_HOST,
    FIREBASE_AUTH_EMULATOR_HOST: AUTH_HOST,
    PORT: PORT_SUITE,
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

async function creerCompte(uid) {
  await auth.createUser({ uid, email: `${uid}@test.local` });
  await attendreCreationDistincte(uid);
  return jetonPour(uid, `${uid}@test.local`);
}

async function lireGeneration(uid) {
  const snap = await db.collection('generations_actives').doc(uid).get();
  return snap.exists ? snap.data() || {} : null;
}

async function lireHistorique(generation) {
  const snap = await db.collection('generations_identites').doc(String(generation || '_')).get();
  return snap.exists ? snap.data() || {} : null;
}

async function claimsDe(uid) {
  return (await auth.getUser(uid)).customClaims || {};
}

async function compterHistorique(uid) {
  const snap = await db.collection('generations_identites').where('uid', '==', uid).get();
  return snap.size;
}

async function attendreVerrou(uid, delaiMs = 4000) {
  const debut = Date.now();
  while (Date.now() < debut + delaiMs) {
    const snap = await db.collection('suppressions_en_cours').doc(uid).get();
    if (snap.exists) return snap;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`verrou absent pour ${uid}`);
}

try {
  await verifierEmulateurs();
  await refuserSiPortSuiteOccupe();

  const { initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getAuth } = await import('firebase-admin/auth');

  initializeApp({ projectId: 'demo-no-project' });
  db = getFirestore();
  auth = getAuth();

  await demarrerServeur();
  await attendreSante();

  const suffixe = `${Date.now()}`;

  const uidNormal = `gen-normal-${suffixe}`;
  const tokenNormal = await creerCompte(uidNormal);
  const initNormale = await appel('POST', '/account/generation', { token: tokenNormal, body: {} });
  const genNormale = await lireGeneration(uidNormal);
  const claimsNormaux = await claimsDe(uidNormal);
  noter(
    '1 initialisation normale',
    initNormale.status === 201
      && genNormale?.etat === 'active'
      && genNormale?.claimEcrit === true
      && /^[a-f0-9]{64}$/.test(String(genNormale?.generation || ''))
      && /^[a-f0-9]{64}$/.test(String(genNormale?.incarnation || ''))
      && claimsNormaux.missodoraGeneration === genNormale.generation
      && claimsNormaux.missodoraIncarnation === genNormale.incarnation,
    `status=${initNormale.status}`,
  );

  const uidConc = `gen-conc-${suffixe}`;
  const tokenConc = await creerCompte(uidConc);
  const [initConcA, initConcB] = await Promise.all([
    appel('POST', '/account/generation', { token: tokenConc, body: {} }),
    appel('POST', '/account/generation', { token: tokenConc, body: {} }),
  ]);
  const genConc = await lireGeneration(uidConc);
  const claimsConc = await claimsDe(uidConc);
  noter(
    '2 deux initialisations concurrentes',
    [initConcA.status, initConcB.status].every((status) => status === 200 || status === 201)
      && genConc?.etat === 'active'
      && (await compterHistorique(uidConc)) === 1
      && claimsConc.missodoraGeneration === genConc.generation
      && claimsConc.missodoraIncarnation === genConc.incarnation,
    `A=${initConcA.status} B=${initConcB.status} hist=${await compterHistorique(uidConc)}`,
  );

  const uidEchecClaim = `gen-echec-claim-${suffixe}`;
  const tokenEchecClaim = await creerCompte(uidEchecClaim);
  const initEchecClaim = await appel('POST', '/account/generation', {
    token: tokenEchecClaim,
    body: {},
    headers: { 'x-missodora-test-echec-claim-generation': '1' },
  });
  const genEchecClaim = await lireGeneration(uidEchecClaim);
  const claimsEchecClaim = await claimsDe(uidEchecClaim);
  noter(
    '3 echec setCustomUserClaims laisse la generation sans preuve Auth',
    initEchecClaim.status === 503
      && genEchecClaim?.etat === 'active'
      && genEchecClaim?.claimEcrit === false
      && !claimsEchecClaim.missodoraGeneration,
    `status=${initEchecClaim.status}`,
  );
  const retryEchecClaim = await appel('POST', '/account/generation', { token: tokenEchecClaim, body: {} });
  const genRetryEchec = await lireGeneration(uidEchecClaim);
  const histEchec = await lireHistorique(genEchecClaim.generation);
  const claimsRetryEchec = await claimsDe(uidEchecClaim);
  noter(
    '3b reprise apres echec de claim cree une nouvelle generation',
    (retryEchecClaim.status === 200 || retryEchecClaim.status === 201)
      && genRetryEchec?.generation !== genEchecClaim.generation
      && histEchec?.etat === 'orpheline'
      && claimsRetryEchec.missodoraGeneration === genRetryEchec.generation
      && claimsRetryEchec.missodoraIncarnation === genRetryEchec.incarnation,
    `retry=${retryEchecClaim.status}`,
  );

  const uidPerte = `gen-perte-reponse-${suffixe}`;
  const tokenPerte = await creerCompte(uidPerte);
  const initPerte = await appel('POST', '/account/generation', {
    token: tokenPerte,
    body: {},
    headers: { 'x-missodora-test-perdre-reponse-apres-claim': '1' },
  });
  const genPerte = await lireGeneration(uidPerte);
  const claimsPerte = await claimsDe(uidPerte);
  const retryPerte = await appel('POST', '/account/generation', { token: tokenPerte, body: {} });
  const genPerteApres = await lireGeneration(uidPerte);
  noter(
    '4 reponse perdue apres ecriture du claim',
    initPerte.status === 503
      && claimsPerte.missodoraGeneration === genPerte.generation
      && claimsPerte.missodoraIncarnation === genPerte.incarnation
      && genPerte?.claimEcrit === true,
    `status=${initPerte.status}`,
  );
  noter(
    '18 reprise apres reponse perdue sans deuxieme generation',
    (retryPerte.status === 200 || retryPerte.status === 201)
      && genPerteApres?.generation === genPerte.generation
      && (await compterHistorique(uidPerte)) === 1,
    `retry=${retryPerte.status} hist=${await compterHistorique(uidPerte)}`,
  );

  const uidClaimEcrit = `gen-echec-claim-ecrit-${suffixe}`;
  const tokenClaimEcrit = await creerCompte(uidClaimEcrit);
  const initClaimEcrit = await appel('POST', '/account/generation', {
    token: tokenClaimEcrit,
    body: {},
    headers: { 'x-missodora-test-echec-claim-ecrit': '1' },
  });
  const genClaimEcrit = await lireGeneration(uidClaimEcrit);
  const claimsClaimEcrit = await claimsDe(uidClaimEcrit);
  const retryClaimEcrit = await appel('POST', '/account/generation', { token: tokenClaimEcrit, body: {} });
  const genClaimEcritApres = await lireGeneration(uidClaimEcrit);
  noter(
    '5 echec claimEcrit conserve la generation prouvee par Auth',
    initClaimEcrit.status === 503
      && genClaimEcrit?.claimEcrit === false
      && claimsClaimEcrit.missodoraGeneration === genClaimEcrit.generation
      && (retryClaimEcrit.status === 200 || retryClaimEcrit.status === 201)
      && genClaimEcritApres?.generation === genClaimEcrit.generation
      && genClaimEcritApres?.claimEcrit === true
      && (await compterHistorique(uidClaimEcrit)) === 1,
    `init=${initClaimEcrit.status} retry=${retryClaimEcrit.status}`,
  );

  const uidRestClaimEcrit = `gen-restauration-claim-ecrit-${suffixe}`;
  const tokenRestClaimEcrit = await creerCompte(uidRestClaimEcrit);
  const initRestClaimEcrit = await appel('POST', '/account/generation', {
    token: tokenRestClaimEcrit,
    body: {},
    headers: { 'x-missodora-test-echec-claim-ecrit': '1' },
  });
  const genRestClaimEcritAvant = await lireGeneration(uidRestClaimEcrit);
  const histRestClaimEcritAvant = genRestClaimEcritAvant
    ? await lireHistorique(genRestClaimEcritAvant.generation)
    : null;
  const claimsRestClaimEcritAvant = await claimsDe(uidRestClaimEcrit);
  const tokenMiddlewareAvant = await jetonPour(uidRestClaimEcrit, uidRestClaimEcrit + '@test.local');
  const middlewareAvant = await appel('POST', '/profile/email-verification/confirm', {
    token: tokenMiddlewareAvant,
    body: { code: 'x' },
  });
  const restClaimEcrit = await appel('POST', '/account/generation/restaurer', {
    token: tokenRestClaimEcrit,
    body: {},
  });
  const tokenMiddlewareApres = await jetonPour(uidRestClaimEcrit, uidRestClaimEcrit + '@test.local');
  const middlewareApres = await appel('POST', '/profile/email-verification/confirm', {
    token: tokenMiddlewareApres,
    body: { code: 'x' },
  });
  noter(
    "5c middleware refuse claimEcrit false et accepte apres restauration",
    middlewareAvant.status === 403
      && middlewareAvant.json?.error === "CLAIM_GENERATION_NON_CONFIRME"
      && middlewareApres.status === 400
      && middlewareApres.json?.error === "Veuillez saisir un code à 6 chiffres.",
    `avant=${middlewareAvant.status}/${middlewareAvant.json?.error} apres=${middlewareApres.status}/${middlewareApres.json?.error}`,
  );
  const genRestClaimEcritApres = await lireGeneration(uidRestClaimEcrit);
  const histRestClaimEcritApres = genRestClaimEcritAvant
    ? await lireHistorique(genRestClaimEcritAvant.generation)
    : null;
  noter(
    '5b restauration retablit claimEcrit apres echec initial',
    initRestClaimEcrit.status === 503
      && genRestClaimEcritAvant?.claimEcrit === false
      && histRestClaimEcritAvant?.claimEcrit === false
      && claimsRestClaimEcritAvant.missodoraGeneration === genRestClaimEcritAvant?.generation
      && claimsRestClaimEcritAvant.missodoraIncarnation === genRestClaimEcritAvant?.incarnation
      && restClaimEcrit.status === 200
      && restClaimEcrit.json?.resultat === 'restauree'
      && genRestClaimEcritApres?.generation === genRestClaimEcritAvant?.generation
      && genRestClaimEcritApres?.claimEcrit === true
      && histRestClaimEcritApres?.claimEcrit === true
      && (await compterHistorique(uidRestClaimEcrit)) === 1,
    `init=${initRestClaimEcrit.status} restauration=${restClaimEcrit.status} claimEcrit=${genRestClaimEcritApres?.claimEcrit}`,
  );
  const uidJetonSansClaim = `gen-jeton-sans-claim-${suffixe}`;
  const tokenJetonSansClaim = await creerCompte(uidJetonSansClaim);
  await appel('POST', '/account/generation', { token: tokenJetonSansClaim, body: {} });
  const genJetonSansClaim = await lireGeneration(uidJetonSansClaim);
  const claimsAvantJetonVide = await claimsDe(uidJetonSansClaim);
  await auth.setCustomUserClaims(uidJetonSansClaim, {});
  const tokenSansClaimDansJeton = await jetonPour(uidJetonSansClaim, `${uidJetonSansClaim}@test.local`);
  await auth.setCustomUserClaims(uidJetonSansClaim, {
    missodoraGeneration: claimsAvantJetonVide.missodoraGeneration,
    missodoraIncarnation: claimsAvantJetonVide.missodoraIncarnation,
  });
  const chargeSansClaim = decoderChargeUtile(tokenSansClaimDansJeton);
  const claimsAuthEncore = await claimsDe(uidJetonSansClaim);
  const reuseSansClaimJeton = await appel('POST', '/account/generation', {
    token: tokenSansClaimDansJeton,
    body: {},
  });
  const genReuseSansClaim = await lireGeneration(uidJetonSansClaim);
  noter(
    '6 claim absent du jeton mais present dans Auth',
    !chargeSansClaim.missodoraGeneration
      && claimsAuthEncore.missodoraGeneration === genJetonSansClaim.generation
      && claimsAuthEncore.missodoraIncarnation === genJetonSansClaim.incarnation
      && (reuseSansClaimJeton.status === 200 || reuseSansClaimJeton.status === 201)
      && genReuseSansClaim?.generation === genJetonSansClaim.generation,
    `status=${reuseSansClaimJeton.status} jeton=${chargeSansClaim.missodoraGeneration || ''}`,
  );

  const uidAuthVide = `gen-auth-vide-${suffixe}`;
  const tokenAuthVide = await creerCompte(uidAuthVide);
  await appel('POST', '/account/generation', { token: tokenAuthVide, body: {} });
  const genAuthVideAvant = await lireGeneration(uidAuthVide);
  await auth.setCustomUserClaims(uidAuthVide, {});
  const tokenAuthVideRenouvele = await jetonPour(uidAuthVide, `${uidAuthVide}@test.local`);
  const initAuthVide = await appel('POST', '/account/generation', {
    token: tokenAuthVideRenouvele,
    body: {},
  });
  const genAuthVideApres = await lireGeneration(uidAuthVide);
  const histAuthVide = await lireHistorique(genAuthVideAvant.generation);
  const claimsAuthVide = await claimsDe(uidAuthVide);
  noter(
    '7 claim absent de Auth : pas de reattribution',
    (initAuthVide.status === 200 || initAuthVide.status === 201)
      && genAuthVideApres?.generation !== genAuthVideAvant.generation
      && histAuthVide?.etat === 'orpheline'
      && claimsAuthVide.missodoraGeneration === genAuthVideApres.generation,
    `status=${initAuthVide.status}`,
  );

  const uidExt = `gen-externe-${suffixe}`;
  await creerCompte(uidExt);
  const tokenExtA = await jetonPour(uidExt, `${uidExt}@test.local`);
  await appel('POST', '/account/generation', { token: tokenExtA, body: {} });
  const genExtA = await lireGeneration(uidExt);
  const ancienJetonA = await jetonPour(uidExt, `${uidExt}@test.local`);
  await auth.deleteUser(uidExt);
  await auth.createUser({ uid: uidExt, email: `${uidExt}@b.local` });
  await attendreCreationDistincte(uidExt);
  const tokenExtB = await jetonPour(uidExt, `${uidExt}@b.local`);
  const initExtB = await appel('POST', '/account/generation', { token: tokenExtB, body: {} });
  const genExtB = await lireGeneration(uidExt);
  const histExtA = await lireHistorique(genExtA.generation);
  const claimsExtB = await claimsDe(uidExt);
  noter(
    '8 suppression externe puis recreation du meme UID',
    (initExtB.status === 200 || initExtB.status === 201)
      && genExtB?.generation !== genExtA.generation
      && histExtA?.etat === 'orpheline'
      && claimsExtB.missodoraGeneration === genExtB.generation
      && claimsExtB.missodoraGeneration !== genExtA.generation,
    `status=${initExtB.status}`,
  );

  const initAncienJeton = await appel('POST', '/account/generation', { token: ancienJetonA, body: {} });
  const genApresAncienJeton = await lireGeneration(uidExt);
  const claimsApresAncienJeton = await claimsDe(uidExt);
  noter(
    '16 ancien jeton A apres suppression et recreation de B',
    initAncienJeton.status !== 200
      && initAncienJeton.status !== 201
      && genApresAncienJeton?.generation === genExtB.generation
      && claimsApresAncienJeton.missodoraGeneration === genExtB.generation
      && claimsApresAncienJeton.missodoraGeneration !== genExtA.generation,
    `status=${initAncienJeton.status} code=${initAncienJeton.json?.code || initAncienJeton.json?.error || ''}`,
  );

  const uidSeconde = `gen-seconde-${suffixe}`;
  await creerCompte(uidSeconde);
  const tokenSecondeA = await jetonPour(uidSeconde, `${uidSeconde}@test.local`);
  await appel('POST', '/account/generation', { token: tokenSecondeA, body: {} });
  const genSecondeA = await lireGeneration(uidSeconde);
  await auth.deleteUser(uidSeconde);
  await auth.createUser({ uid: uidSeconde, email: `${uidSeconde}@b.local` });
  const creationB = (await auth.getUser(uidSeconde)).metadata.creationTime;
  await db.collection('generations_actives').doc(uidSeconde).update({
    creationTime: creationB,
    etat: 'active',
    claimEcrit: true,
  });
  await auth.setCustomUserClaims(uidSeconde, {});
  await attendreCreationDistincte(uidSeconde);
  const tokenSecondeB = await jetonPour(uidSeconde, `${uidSeconde}@b.local`);
  const initSecondeB = await appel('POST', '/account/generation', { token: tokenSecondeB, body: {} });
  const genSecondeB = await lireGeneration(uidSeconde);
  const histSecondeA = await lireHistorique(genSecondeA.generation);
  const claimsSecondeB = await claimsDe(uidSeconde);
  noter(
    '9 recreation avec creationTime identique a la seconde',
    (initSecondeB.status === 200 || initSecondeB.status === 201)
      && genSecondeB?.generation !== genSecondeA.generation
      && histSecondeA?.etat === 'orpheline'
      && claimsSecondeB.missodoraGeneration === genSecondeB.generation,
    `status=${initSecondeB.status} creationB=${creationB}`,
  );
  noter(
    '10 B ne recupere jamais G-A lorsque les claims Auth sont absents',
    genSecondeB?.generation !== genSecondeA.generation
      && claimsSecondeB.missodoraGeneration !== genSecondeA.generation
      && histSecondeA?.etat === 'orpheline',
  );

  await db.collection('generations_identites').doc(genSecondeA.generation).update({ etat: 'orpheline' });
  await db.collection('generations_actives').doc(uidSeconde).set({
    uid: uidSeconde,
    generation: genSecondeA.generation,
    incarnation: genSecondeA.incarnation,
    etat: 'orpheline',
    creationTime: creationB,
    claimEcrit: true,
  });
  await auth.setCustomUserClaims(uidSeconde, {
    missodoraGeneration: genSecondeA.generation,
    missodoraIncarnation: genSecondeA.incarnation,
  });
  const tokenOrpheline = await jetonPour(uidSeconde, `${uidSeconde}@b.local`);
  const initOrpheline = await appel('POST', '/account/generation', { token: tokenOrpheline, body: {} });
  const genApresOrpheline = await lireGeneration(uidSeconde);
  const histOrpheline = await lireHistorique(genSecondeA.generation);
  noter(
    '11 generation orpheline definitivement non reactivable',
    (initOrpheline.status === 200 || initOrpheline.status === 201)
      && genApresOrpheline?.generation !== genSecondeA.generation
      && genApresOrpheline?.etat === 'active'
      && histOrpheline?.etat === 'orpheline',
    `status=${initOrpheline.status} hist=${histOrpheline?.etat || ''}`,
  );

  const uidRest = `gen-rest-${suffixe}`;
  const tokenRest = await creerCompte(uidRest);
  const restSansGen = await appel('POST', '/account/generation/restaurer', { token: tokenRest, body: {} });
  const genRestAbsente = await lireGeneration(uidRest);
  noter(
    '12 restauration sans generation ne cree rien',
    restSansGen.status === 403
      && restSansGen.json?.code === 'GENERATION_ABSENTE'
      && genRestAbsente === null
      && (await compterHistorique(uidRest)) === 0,
    `status=${restSansGen.status}`,
  );
  await appel('POST', '/account/generation', { token: tokenRest, body: {} });
  const genRest = await lireGeneration(uidRest);
  const claimsRestAvant = await claimsDe(uidRest);
  await auth.setCustomUserClaims(uidRest, {});
  const tokenRestSansClaim = await jetonPour(uidRest, `${uidRest}@test.local`);
  await auth.setCustomUserClaims(uidRest, claimsRestAvant);
  const restOk = await appel('POST', '/account/generation/restaurer', {
    token: tokenRestSansClaim,
    body: {},
  });
  const genRestApres = await lireGeneration(uidRest);
  const claimsRestApres = await claimsDe(uidRest);
  noter(
    '12b restauration reussie sans creer de generation',
    restOk.status === 200
      && restOk.json?.resultat === 'restauree'
      && genRestApres?.generation === genRest.generation
      && (await compterHistorique(uidRest)) === 1
      && claimsRestApres.missodoraGeneration === genRest.generation
      && claimsRestApres.missodoraIncarnation === genRest.incarnation,
    `status=${restOk.status}`,
  );

  await auth.setCustomUserClaims(uidRest, {});
  const tokenRestSansPreuve = await jetonPour(uidRest, `${uidRest}@test.local`);
  const restRefusee = await appel('POST', '/account/generation/restaurer', {
    token: tokenRestSansPreuve,
    body: {},
  });
  const genRestRefusee = await lireGeneration(uidRest);
  noter(
    '12c restauration refusee si la preuve Auth manque',
    restRefusee.status === 403
      && restRefusee.json?.code === 'PREUVE_AUTH_ABSENTE'
      && genRestRefusee?.generation === genRest.generation
      && genRestRefusee?.etat === 'active',
    `status=${restRefusee.status} code=${restRefusee.json?.code || ''}`,
  );

  await auth.setCustomUserClaims(uidRest, {
    missodoraGeneration: genRest.generation,
    missodoraIncarnation: genRest.incarnation,
  });
  const tokenRestOk = await jetonPour(uidRest, `${uidRest}@test.local`);
  const histAvantRestConc = await compterHistorique(uidRest);
  const [restConcA, restConcB] = await Promise.all([
    appel('POST', '/account/generation/restaurer', { token: tokenRestOk, body: {} }),
    appel('POST', '/account/generation/restaurer', { token: tokenRestOk, body: {} }),
  ]);
  const genRestConc = await lireGeneration(uidRest);
  noter(
    '13 deux restaurations concurrentes',
    restConcA.status === 200
      && restConcB.status === 200
      && genRestConc?.generation === genRest.generation
      && (await compterHistorique(uidRest)) === histAvantRestConc,
    `A=${restConcA.status} B=${restConcB.status}`,
  );

  const uidHist = `gen-hist-${suffixe}`;
  const tokenHist = await creerCompte(uidHist);
  const creationHist = (await auth.getUser(uidHist)).metadata.creationTime;
  const generationHistorique = '11'.repeat(32);
  await db.collection('generations_actives').doc(uidHist).set({
    uid: uidHist,
    generation: generationHistorique,
    etat: 'active',
    creationTime: creationHist,
    claimEcrit: true,
  });
  await db.collection('generations_identites').doc(generationHistorique).set({
    uid: uidHist,
    generation: generationHistorique,
    etat: 'active',
    creationTime: creationHist,
    claimEcrit: true,
  });
  await auth.setCustomUserClaims(uidHist, { missodoraGeneration: generationHistorique });
  const tokenHistClaim = await jetonPour(uidHist, `${uidHist}@test.local`);
  const initHist = await appel('POST', '/account/generation', { token: tokenHistClaim, body: {} });
  const genHistApres = await lireGeneration(uidHist);
  noter(
    'generation historique sans nonce reutilisee seulement si le claim Auth correspond',
    (initHist.status === 200 || initHist.status === 201)
      && genHistApres?.generation === generationHistorique
      && !genHistApres?.incarnation,
    `status=${initHist.status}`,
  );
  await auth.setCustomUserClaims(uidHist, {});
  const tokenHistVide = await jetonPour(uidHist, `${uidHist}@test.local`);
  const initHistVide = await appel('POST', '/account/generation', { token: tokenHistVide, body: {} });
  const genHistVide = await lireGeneration(uidHist);
  const histHist = await lireHistorique(generationHistorique);
  noter(
    'generation historique sans claim Auth jamais reattribuee',
    (initHistVide.status === 200 || initHistVide.status === 201)
      && genHistVide?.generation !== generationHistorique
      && histHist?.etat === 'orpheline',
    `status=${initHistVide.status}`,
  );

  const uidSuppr = `gen-suppr-${suffixe}`;
  await auth.createUser({ uid: uidSuppr, email: `${uidSuppr}@test.local` });
  await db.collection('users').doc(uidSuppr).set({
    email: `${uidSuppr}@test.local`,
    verifiedContactEmail: `${uidSuppr}@test.local`,
    emailContactVerified: true,
  });
  await db.collection('emailContactVerifications').doc(uidSuppr).set({
    email: `${uidSuppr}@test.local`,
    code: '654321',
  });
  await attendreCreationDistincte(uidSuppr);
  const tokenSuppr = await jetonPour(uidSuppr, `${uidSuppr}@test.local`);
  await appel('POST', '/account/generation', { token: tokenSuppr, body: {} });
  const tokenSupprClaim = await jetonPour(uidSuppr, `${uidSuppr}@test.local`);
  const suppressionPause = appel('POST', '/account/delete', {
    token: tokenSupprClaim,
    body: {},
    headers: { 'x-missodora-test-pause-apres-verrou': '1' },
  });
  await attendreVerrou(uidSuppr);
  const limiteEtat = Date.now() + 4000;
  let genPendant = await lireGeneration(uidSuppr);
  while (Date.now() < limiteEtat && genPendant?.etat !== 'suppression_en_cours') {
    await new Promise((resolve) => setTimeout(resolve, 50));
    genPendant = await lireGeneration(uidSuppr);
  }
  const initPendantSuppr = await appel('POST', '/account/generation', {
    token: tokenSupprClaim,
    body: {},
  });
  const restPendantSuppr = await appel('POST', '/account/generation/restaurer', {
    token: tokenSupprClaim,
    body: {},
  });
  const reponseSuppr = await suppressionPause;
  noter(
    '14 initialisation et restauration pendant suppression_en_cours',
    genPendant?.etat === 'suppression_en_cours'
      && initPendantSuppr.status === 409
      && initPendantSuppr.json?.code === 'GENERATION_SUPPRESSION_EN_COURS'
      && restPendantSuppr.status === 409
      && reponseSuppr.status === 200,
    `etat=${genPendant?.etat || ''} init=${initPendantSuppr.status} rest=${restPendantSuppr.status} del=${reponseSuppr.status}`,
  );

  const uidCourse = `gen-course-${suffixe}`;
  await auth.createUser({ uid: uidCourse, email: `${uidCourse}@test.local` });
  await db.collection('users').doc(uidCourse).set({
    email: `${uidCourse}@test.local`,
    verifiedContactEmail: `${uidCourse}@test.local`,
    emailContactVerified: true,
  });
  await db.collection('emailContactVerifications').doc(uidCourse).set({
    email: `${uidCourse}@test.local`,
    code: '654321',
  });
  await attendreCreationDistincte(uidCourse);
  const tokenCourse = await jetonPour(uidCourse, `${uidCourse}@test.local`);
  await appel('POST', '/account/generation', { token: tokenCourse, body: {} });
  const tokenCourseClaim = await jetonPour(uidCourse, `${uidCourse}@test.local`);
  const genCourseAvant = await lireGeneration(uidCourse);
  const [courseInit, courseDel] = await Promise.all([
    appel('POST', '/account/generation', { token: tokenCourseClaim, body: {} }),
    appel('POST', '/account/delete', { token: tokenCourseClaim, body: {} }),
  ]);
  const genCourseApres = await lireGeneration(uidCourse);
  let compteCoursePresent = true;
  try {
    await auth.getUser(uidCourse);
  } catch (error) {
    if (error.code === 'auth/user-not-found') compteCoursePresent = false;
    else throw error;
  }
  const initApresCourse = compteCoursePresent
    ? await appel('POST', '/account/generation', { token: tokenCourseClaim, body: {} })
    : { status: 401 };
  noter(
    '15 suppression et initialisation concurrentes',
    (courseDel.status === 200 || courseDel.status === 409 || courseDel.status === 500)
      && genCourseApres?.generation === genCourseAvant.generation
      && (genCourseApres?.etat === 'supprimee' || genCourseApres?.etat === 'suppression_en_cours' || genCourseApres?.etat === 'active')
      && !(compteCoursePresent === false && genCourseApres?.etat === 'active' && courseInit.status === 201 && genCourseApres?.generation !== genCourseAvant.generation)
      && (compteCoursePresent || initApresCourse.status === 401 || courseDel.status === 200),
    `init=${courseInit.status} del=${courseDel.status} etat=${genCourseApres?.etat || ''} present=${compteCoursePresent}`,
  );

  const uidReprise = `gen-reprise-${suffixe}`;
  await auth.createUser({ uid: uidReprise, email: `${uidReprise}@test.local` });
  await db.collection('users').doc(uidReprise).set({
    email: `${uidReprise}@test.local`,
    verifiedContactEmail: `${uidReprise}@test.local`,
    emailContactVerified: true,
  });
  await db.collection('emailContactVerifications').doc(uidReprise).set({
    email: `${uidReprise}@test.local`,
    code: '654321',
  });
  await attendreCreationDistincte(uidReprise);
  const tokenReprise = await jetonPour(uidReprise, `${uidReprise}@test.local`);
  await appel('POST', '/account/generation', { token: tokenReprise, body: {} });
  const tokenRepriseClaim = await jetonPour(uidReprise, `${uidReprise}@test.local`);
  const genRepriseA = await lireGeneration(uidReprise);
  const suppressionInterrompue = await appel('POST', '/account/delete', {
    token: tokenRepriseClaim,
    body: {},
    headers: { 'x-missodora-test-arret-apres-auth': '1' },
  });
  await auth.createUser({ uid: uidReprise, email: `${uidReprise}@b.local` });
  await attendreCreationDistincte(uidReprise);
  const tokenRepriseB = await jetonPour(uidReprise, `${uidReprise}@b.local`);
  const initRepriseB = await appel('POST', '/account/generation', { token: tokenRepriseB, body: {} });
  const repriseDelete = await appel('POST', '/account/delete', { token: tokenRepriseB, body: {} });
  let compteReprisePresent = true;
  try {
    await auth.getUser(uidReprise);
  } catch (error) {
    if (error.code === 'auth/user-not-found') compteReprisePresent = false;
    else throw error;
  }
  const genRepriseApres = await lireGeneration(uidReprise);
  const claimsRepriseB = compteReprisePresent ? await claimsDe(uidReprise) : {};
  noter(
    'K suppression interrompue puis reprise ne supprime pas B',
    suppressionInterrompue.status === 200
      && compteReprisePresent === true
      && claimsRepriseB.missodoraGeneration !== genRepriseA.generation
      && !(
        (initRepriseB.status === 200 || initRepriseB.status === 201)
        && genRepriseApres?.generation === genRepriseA.generation
      )
      && repriseDelete.status !== 200,
    `stop=${suppressionInterrompue.status} initB=${initRepriseB.status}/${initRepriseB.json?.code || ''} delB=${repriseDelete.status}/${repriseDelete.json?.code || ''} present=${compteReprisePresent} etat=${genRepriseApres?.etat || ''}`,
  );

  const uidAdmin = `gen-admin-${suffixe}`;
  await auth.createUser({ uid: uidAdmin, email: `${uidAdmin}@test.local` });
  await auth.setCustomUserClaims(uidAdmin, { admin: true, missodoraSuppression: 'marque-admin' });
  await attendreCreationDistincte(uidAdmin);
  const tokenAdmin = await jetonPour(uidAdmin, `${uidAdmin}@test.local`);
  const initAdmin = await appel('POST', '/account/generation', { token: tokenAdmin, body: {} });
  const claimsAdmin = await claimsDe(uidAdmin);
  const genAdmin = await lireGeneration(uidAdmin);
  noter(
    '17 conservation des autres custom claims',
    (initAdmin.status === 201 || initAdmin.status === 200)
      && claimsAdmin.admin === true
      && claimsAdmin.missodoraSuppression === 'marque-admin'
      && claimsAdmin.missodoraGeneration === genAdmin.generation
      && claimsAdmin.missodoraIncarnation === genAdmin.incarnation,
    `init=${initAdmin.status}`,
  );

  console.log(`RESULTAT ${resultats.filter((item) => item.ok).length}/${resultats.length}`);
} catch (error) {
  console.error('ECHEC TEST', error.message);
  process.exitCode = 1;
} finally {
  await arreterServeur();
}
