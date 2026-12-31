// Tests HTTP des sessions invitées.
// Emulateurs locaux demo-no-project uniquement.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const dossier = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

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
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8180') {
  arret('Firestore Emulator inattendu.');
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9199') {
  arret('Auth Emulator inattendu.');
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
}
if (!String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_')) {
  arret('la cle Stripe factice sk_test_ est absente.');
}

const PORT_SUITE = '10002';
if (process.env.PORT_SUITE && process.env.PORT_SUITE !== PORT_SUITE) {
  arret('PORT_SUITE doit valoir 10002.');
}
const port = PORT_SUITE;
const urlSuite = `http://127.0.0.1:${port}`;

const resultats = [];
let enfant = null;
let enfantSecond = null;
let journalSecond = [];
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

async function obtenirJetonAuthDateAmbigue(prefixe, claimsInitiaux = null) {
  for (let essai = 0; essai < 40; essai += 1) {
    const uid = `${prefixe}-${essai}`;
    await auth.createUser({ uid, email: `${uid}@test.local` });
    if (claimsInitiaux) {
      await auth.setCustomUserClaims(uid, claimsInitiaux);
    }
    const creation = (await auth.getUser(uid)).metadata.creationTime;
    const token = await jetonPour(uid, `${uid}@test.local`);
    const charge = decoderChargeUtile(token);
    const creationSeconde = Math.floor(Date.parse(creation) / 1000);
    if (Number(charge.auth_time) === creationSeconde) {
      return { uid, token, creation, charge };
    }
  }
  arret(`impossible d obtenir un jeton AUTH_DATE_AMBIGUE pour ${prefixe}`);
}

async function compterHistoriqueUid(uid) {
  const snap = await db.collection('generations_identites').where('uid', '==', uid).get();
  return snap.size;
}

async function poserGenerationActive(uid, etat, creationTime) {
  const generation = `${etat === 'supprimee' ? 'aa' : '11'}`.repeat(32);
  const incarnation = `${etat === 'supprimee' ? 'bb' : '22'}`.repeat(32);
  await db.collection('generations_actives').doc(uid).set({
    uid,
    generation,
    incarnation,
    etat,
    creationTime: String(creationTime || ''),
    claimEcrit: true,
  });
  await db.collection('generations_identites').doc(generation).set({
    uid,
    generation,
    incarnation,
    etat,
    creationTime: String(creationTime || ''),
    claimEcrit: true,
  });
  return { generation, incarnation };
}

async function jetonAvecGeneration(uid, email) {
  try {
    await auth.getUser(uid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    await auth.createUser({ uid, email });
  }
  await attendreCreationDistincte(uid);
  const tokenInitial = await jetonPour(uid, email);
  const initialisation = await appel('POST', '/account/generation', {
    token: tokenInitial,
    body: {},
  });
  if (initialisation.status !== 200 && initialisation.status !== 201) {
    arret(`initialisation de generation refusee pour ${uid}: ${initialisation.status} ${initialisation.json?.code || initialisation.json?.error || ''}`);
  }
  const tokenRenouvele = await jetonPour(uid, email);
  const charge = decoderChargeUtile(tokenRenouvele);
  if (!charge.missodoraGeneration) {
    arret(`claim de generation absent apres renouvellement pour ${uid}.`);
  }
  const generationSnap = await db.collection('generations_actives').doc(uid).get();
  if (generationSnap.data()?.incarnation && !charge.missodoraIncarnation) {
    arret(`claim d incarnation absent apres renouvellement pour ${uid}.`);
  }
  return tokenRenouvele;
}

async function appel(methode, chemin, { token, body, session, headers: headersSupplementaires } = {}) {
  const headers = { ...headersSupplementaires };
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

async function demarrerServeur(extraEnv = {}) {
  await refuserSiPortSuiteOccupe();
  journal = [];
  const envServeur = {
    ...process.env,
    MISSODORA_ENV: 'test',
    MISSODORA_STRIPE_SIMULE: 'emulator',
    GCLOUD_PROJECT: 'demo-no-project',
    GOOGLE_CLOUD_PROJECT: 'demo-no-project',
    FIREBASE_PROJECT_ID: 'demo-no-project',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8180',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9199',
    PORT: PORT_SUITE,
    MISSODORA_LIMITE_INVITE_CREATION_MAX: '200',
    MISSODORA_LIMITE_INVITE_REQUETES_MAX: '2000',
    MISSODORA_LIMITE_INVITE_SECRET_MAX: '80',
    ...extraEnv,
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
  prix: 1,
};

async function creerSession() {
  const reponse = await appel('POST', '/invite/sessions', { body: {} });
  noter('creation session statut 201', reponse.status === 201);
  noter(
    'creation session retourne id et secret',
    Boolean(reponse.json?.guestSessionId && reponse.json?.guestSessionSecret),
  );
  return reponse.json;
}

async function compteAuthPresent(uid) {
  try {
    await auth.getUser(uid);
    return true;
  } catch (error) {
    if (error.code === 'auth/user-not-found') return false;
    throw error;
  }
}

async function empreinteCommandesSession(guestSessionId) {
  const commandes = await db.collection('commandes').where('guestSessionId', '==', guestSessionId).get();
  return commandes.docs.map((docSnap) => `${docSnap.id}:${JSON.stringify(docSnap.data())}`).sort();
}

async function preparerCompteASupprimer(uid, cle) {
  const sessionReponse = await appel('POST', '/invite/sessions', { body: {} });
  noter(
    `session ${cle} prete`,
    sessionReponse.status === 201 && Boolean(sessionReponse.json?.guestSessionId && sessionReponse.json?.guestSessionSecret),
    `status=${sessionReponse.status}`,
  );
  const session = sessionReponse.json;
  const source = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: cle, articles: [articleValide] },
  });
  const profil = {
    email: `${uid}@test.local`,
    verifiedContactEmail: `${uid}@test.local`,
    emailContactVerified: true,
    marqueur: cle,
  };
  const verification = { email: `${uid}@test.local`, code: '654321', marqueur: cle };
  await db.collection('users').doc(uid).set(profil);
  await db.collection('emailContactVerifications').doc(uid).set(verification);
  const token = await jetonAvecGeneration(uid, profil.email);
  const migration = await appel('POST', '/commandes/migration-session', {
    token,
    body: {
      guestSessionId: session.guestSessionId,
      guestSessionSecret: session.guestSessionSecret,
    },
  });
  noter(
    `migration ${cle} prete`,
    source.status === 201 && migration.status === 201 && migration.json?.resultat === 'migree',
    `commande=${source.status} migration=${migration.status}`,
  );
  const initiales = await db.collection('commandes').where('guestSessionId', '==', session.guestSessionId).get();
  for (const docSnap of initiales.docs) {
    if (String(docSnap.data()?.statut || '') !== 'annulée') {
      await docSnap.ref.update({ statut: 'annulée' });
    }
  }
  const empreinte = await empreinteCommandesSession(session.guestSessionId);
  const factureId = `facture-${cle}`;
  const facture = { commandeId: empreinte[0].split(':')[0], uid, numero: `F-${cle}` };
  await db.collection('factures').doc(factureId).set(facture);
  const sessionSnap = await db.collection('sessions_invitees').doc(session.guestSessionId).get();
  return {
    session,
    token,
    profil,
    verification,
    empreinte,
    factureId,
    facture,
    hash: sessionSnap.data()?.secretHash,
  };
}

async function redemarrerSuite() {
  await arreterServeur();
  await demarrerServeur();
  await attendreSante();
}

function portOccupe(numero) {
  return new Promise((resolve, reject) => {
    const serveur = net.createServer();
    serveur.once('error', (error) => {
      if (error && error.code === 'EADDRINUSE') {
        resolve(true);
        return;
      }
      reject(error);
    });
    serveur.listen(Number(numero), '127.0.0.1', () => {
      serveur.close((error) => {
        if (error) reject(error);
        else resolve(false);
      });
    });
  });
}

async function demarrerSecondServeur() {
  if (await portOccupe(10003)) arret('le port 10003 du second processus est occupe.');
  journalSecond = [];
  const envServeur = {
    ...process.env,
    MISSODORA_ENV: 'test',
    MISSODORA_STRIPE_SIMULE: 'emulator',
    GCLOUD_PROJECT: 'demo-no-project',
    GOOGLE_CLOUD_PROJECT: 'demo-no-project',
    FIREBASE_PROJECT_ID: 'demo-no-project',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8180',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9199',
    PORT: '10003',
    MISSODORA_LIMITE_INVITE_CREATION_MAX: '200',
    MISSODORA_LIMITE_INVITE_REQUETES_MAX: '2000',
    MISSODORA_LIMITE_INVITE_SECRET_MAX: '80',
  };
  delete envServeur.GOOGLE_APPLICATION_CREDENTIALS;
  envServeur.PORT = '10003';
  enfantSecond = spawn(process.execPath, ['server.js'], {
    cwd: dossier,
    env: envServeur,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!enfantSecond.pid) arret('le second processus n a pas demarre.');
  enfantSecond.stdout.on('data', (morceau) => journalSecond.push(String(morceau)));
  enfantSecond.stderr.on('data', (morceau) => journalSecond.push(String(morceau)));
  const debut = Date.now();
  while (Date.now() - debut < 30000) {
    if (!enfantSecond || enfantSecond.exitCode !== null) {
      arret(`le second processus s est arrete. Journal: ${journalSecond.join('').slice(-500)}`);
    }
    try {
      const response = await fetch('http://127.0.0.1:10003/health');
      if (response.ok && journalSecond.join('').includes('Server running on port 10003')) return;
    } catch {
      // second processus pas encore pret
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  arret(`second processus injoignable. Journal: ${journalSecond.join('').slice(-500)}`);
}

async function arreterSecondServeur() {
  if (enfantSecond && enfantSecond.exitCode === null) {
    await new Promise((resolve, reject) => {
      const minuteur = setTimeout(() => reject(new Error('le second processus ne s est pas arrete.')), 10000);
      enfantSecond.once('exit', () => {
        clearTimeout(minuteur);
        resolve();
      });
      if (enfantSecond.exitCode !== null) {
        clearTimeout(minuteur);
        resolve();
        return;
      }
      enfantSecond.kill();
    });
  }
  enfantSecond = null;
  const debut = Date.now();
  while (Date.now() - debut < 10000) {
    if (!(await portOccupe(10003))) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  arret('le second processus n a pas libere le port 10003.');
}

async function appelSecond(methode, chemin, { token, body, headers: headersSupplementaires } = {}) {
  const headers = { ...headersSupplementaires };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`http://127.0.0.1:10003${chemin}`, {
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

async function preparerConsultation(token) {
  const reponse = await appel('POST', '/account/suppression/preparer', { token, body: {} });
  if (reponse.status !== 200 || !/^[a-f0-9]{64}$/.test(String(reponse.json?.operationId || '')) || !/^[a-f0-9]{64}$/.test(String(reponse.json?.consultationSecret || ''))) {
    throw new Error(`preparation consultation refusee status=${reponse.status}`);
  }
  return reponse.json;
}

async function consulterSuppression(operationId, secret) {
  return appel('POST', '/account/suppression/statut', {
    body: { operationId, consultationSecret: secret },
  });
}

async function attendreJournal(fragment, delaiMs = 15000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (journal.join('').includes(fragment)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`journal sans ${fragment}`);
}

async function attendreVerrou(uid, delaiMs = 3000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    const snap = await db.collection('suppressions_en_cours').doc(uid).get();
    if (snap.exists) return snap;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`verrou absent pour ${uid}`);
}

function articleStockeCorrect(article, { productId, contenance, nom, prix, flash }) {
  return article?.productId === productId
    && article?.contenance === contenance
    && article?.nom === nom
    && article?.prix === prix
    && Boolean(article?.estVenteFlash) === Boolean(flash);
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

  const idsCommandesAvantCampagne = new Set();
  const idsCommandesCampagne = new Set();
  const commandesAvantCampagne = await db.collection('commandes').get();
  for (const docSnap of commandesAvantCampagne.docs) {
    idsCommandesAvantCampagne.add(docSnap.id);
  }

  function memoriserCommandeCampagne(commandeId) {
    const id = String(commandeId || '').trim();
    if (id && !idsCommandesAvantCampagne.has(id)) idsCommandesCampagne.add(id);
  }

  await demarrerServeur();
  await attendreSante();

  const session = await creerSession();
  const sessionSnap = await db.collection('sessions_invitees').doc(session.guestSessionId).get();
  const sessionData = sessionSnap.data() || {};
  noter('secret non stocke en clair', sessionData.secretHash && sessionData.secretHash !== session.guestSessionSecret);
  noter('document session sans champ secret', sessionData.guestSessionSecret === undefined && sessionData.secret === undefined);
  noter('journal serveur sans secret', !journal.join('').includes(session.guestSessionSecret));

  const secretFaux = await appel('POST', '/invite/commandes', {
    session: { guestSessionId: session.guestSessionId, guestSessionSecret: '00'.repeat(32) },
    body: { clientOrderKey: 'k-secret', articles: [articleValide] },
  });
  noter('secret incorrect refuse', secretFaux.status === 401);

  const expiree = await creerSession();
  await db.collection('sessions_invitees').doc(expiree.guestSessionId).update({
    expiresAt: new Date(Date.now() - 1000),
  });
  const commandeExpiree = await appel('POST', '/invite/commandes', {
    session: expiree,
    body: { clientOrderKey: 'k-exp', articles: [articleValide] },
  });
  noter('session expiree refusee a la creation', commandeExpiree.status === 410);

  const revoquee = await creerSession();
  const revocation = await appel('POST', '/invite/sessions/revoke', { session: revoquee, body: {} });
  noter('revocation acceptee', revocation.status === 200);
  const commandeRevoquee = await appel('POST', '/invite/commandes', {
    session: revoquee,
    body: { clientOrderKey: 'k-rev', articles: [articleValide] },
  });
  noter('session revoquee refusee a la creation', commandeRevoquee.status === 410);

  const creation = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'k-ok', articles: [articleValide] },
  });
  noter('creation commande valide', creation.status === 201 && Boolean(creation.json?.guestOrderId));
  noter(
    'prix client falsifie ignore',
    creation.json?.montantIndicatifCents === 14999,
    `montant=${creation.json?.montantIndicatifCents}`,
  );
  noter(
    'article normal stocke avec le bon nom et le bon prix',
    articleStockeCorrect(creation.json?.articles?.[0], {
      productId: '101',
      contenance: '100ml',
      nom: 'DUBAI OUD ROYAL',
      prix: 149.99,
      flash: false,
    }),
  );

  const liste = await appel('GET', '/invite/commandes', { session });
  noter(
    'consultation des commandes de la session',
    liste.status === 200
      && Array.isArray(liste.json?.commandes)
      && liste.json.commandes.some((item) => item.guestOrderId === creation.json.guestOrderId),
  );
  const listeAutreSecret = await appel('GET', '/invite/commandes', {
    session: { guestSessionId: session.guestSessionId, guestSessionSecret: '11'.repeat(32) },
  });
  noter('consultation refusee avec un secret incorrect', listeAutreSecret.status === 401);

  const produitInexistant = await appel('POST', '/invite/commandes', {
    session,
    body: {
      clientOrderKey: 'k-prod',
      articles: [{ productId: '999999', contenance: '100ml', quantite: 1 }],
    },
  });
  noter('produit inexistant refuse', produitInexistant.status === 400);

  const contenanceInvalide = await appel('POST', '/invite/commandes', {
    session,
    body: {
      clientOrderKey: 'k-cont',
      articles: [{ productId: '101', contenance: '12ml', quantite: 1 }],
    },
  });
  noter('contenance invalide refusee', contenanceInvalide.status === 400);

  const casQuantite = [
    ['article null', [null]],
    ['article chaine', ['101']],
    ['quantite absente', [{ productId: '101', contenance: '100ml' }]],
    ['quantite 0', [{ productId: '101', contenance: '100ml', quantite: 0 }]],
    ['quantite negative', [{ productId: '101', contenance: '100ml', quantite: -1 }]],
    ['quantite decimale', [{ productId: '101', contenance: '100ml', quantite: 1.5 }]],
    ['quantite booleenne', [{ productId: '101', contenance: '100ml', quantite: true }]],
    ['quantite chaine', [{ productId: '101', contenance: '100ml', quantite: '1' }]],
  ];
  for (const [nom, articles] of casQuantite) {
    const reponse = await appel('POST', '/invite/commandes', {
      session,
      body: { clientOrderKey: `k-${nom.replace(/\s+/g, '-')}`, articles },
    });
    noter(`${nom} refuse en 400`, reponse.status === 400, `status=${reponse.status}`);
  }
  const tableauVide = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'k-vide', articles: [] },
  });
  noter('tableau vide refuse en 400', tableauVide.status === 400);

  await db.collection('product_availability').doc('101').set({ disponible: false });
  const indisponible = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'k-indispo', articles: [articleValide] },
  });
  noter('produit indisponible refuse', indisponible.status === 409);
  await db.collection('product_availability').doc('101').delete();

  const rejeu = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'k-ok', articles: [articleValide] },
  });
  noter(
    'meme cle meme contenu retourne la meme commande',
    rejeu.status === 200 && rejeu.json?.guestOrderId === creation.json.guestOrderId,
  );
  const rejeuPerte = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'k-ok', articles: [articleValide] },
  });
  noter(
    'rejeu apres perte de reponse simulee sans duplication',
    rejeuPerte.status === 200 && rejeuPerte.json?.guestOrderId === creation.json.guestOrderId,
  );

  const conflit = await appel('POST', '/invite/commandes', {
    session,
    body: {
      clientOrderKey: 'k-ok',
      articles: [{ productId: '101', contenance: '50ml', quantite: 1 }],
    },
  });
  noter('meme cle contenu different 409', conflit.status === 409);

  await db.collection('flash_sale_campaigns').doc('camp-invite-1').set({
    campaignId: 'camp-invite-1',
    status: 'active',
    published: true,
    endTimestamp: Date.now() + 24 * 60 * 60 * 1000,
    produitsDetail: [
      {
        productId: '101',
        contenance: '100ml',
        prixFlash: 99.99,
        prixNormal: 149.99,
        quotaInitial: 20,
        quantiteReservee: 0,
        quantiteConsommee: 0,
      },
      {
        productId: '101',
        contenance: '50ml',
        prixFlash: 69.99,
        prixNormal: 99.99,
        quotaInitial: 20,
        quantiteReservee: 0,
        quantiteConsommee: 0,
      },
      {
        productId: '102',
        contenance: '100ml',
        prixFlash: 109.99,
        prixNormal: 159.99,
        quotaInitial: 20,
        quantiteReservee: 0,
        quantiteConsommee: 0,
      },
    ],
  });

  const sessionPaniers = await creerSession();
  const panierNormal = await appel('POST', '/invite/commandes', {
    session: sessionPaniers,
    body: {
      clientOrderKey: 'panier-normal',
      articles: [
        { productId: '102', contenance: '100ml', quantite: 1 },
        { productId: '101', contenance: '50ml', quantite: 2 },
      ],
    },
  });
  noter(
    'panier normal : noms et prix coherents',
    panierNormal.status === 201
      && articleStockeCorrect(panierNormal.json.articles[0], {
        productId: '102', contenance: '100ml', nom: 'MIDNIGHT OUD NOIR', prix: 159.99, flash: false,
      })
      && articleStockeCorrect(panierNormal.json.articles[1], {
        productId: '101', contenance: '50ml', nom: 'DUBAI OUD ROYAL', prix: 99.99, flash: false,
      }),
  );

  const panierFlash = await appel('POST', '/invite/commandes', {
    session: sessionPaniers,
    body: {
      clientOrderKey: 'panier-flash',
      articles: [{
        productId: '101',
        contenance: '100ml',
        quantite: 1,
        estVenteFlash: true,
        campaignId: 'camp-invite-1',
      }],
    },
  });
  noter(
    'panier flash : nom et prix flash du bon produit',
    panierFlash.status === 201
      && articleStockeCorrect(panierFlash.json.articles[0], {
        productId: '101', contenance: '100ml', nom: 'DUBAI OUD ROYAL', prix: 99.99, flash: true,
      }),
    `status=${panierFlash.status} prix=${panierFlash.json?.articles?.[0]?.prix}`,
  );

  const panierMixte = await appel('POST', '/invite/commandes', {
    session: sessionPaniers,
    body: {
      clientOrderKey: 'panier-mixte',
      articles: [
        {
          productId: '101',
          contenance: '100ml',
          quantite: 1,
          estVenteFlash: true,
          campaignId: 'camp-invite-1',
        },
        { productId: '102', contenance: '100ml', quantite: 1 },
      ],
    },
  });
  noter(
    'panier mixte : chaque article garde son nom et son prix',
    panierMixte.status === 201
      && articleStockeCorrect(panierMixte.json.articles[0], {
        productId: '101', contenance: '100ml', nom: 'DUBAI OUD ROYAL', prix: 99.99, flash: true,
      })
      && articleStockeCorrect(panierMixte.json.articles[1], {
        productId: '102', contenance: '100ml', nom: 'MIDNIGHT OUD NOIR', prix: 159.99, flash: false,
      }),
  );

  const panierMixteInverse = await appel('POST', '/invite/commandes', {
    session: sessionPaniers,
    body: {
      clientOrderKey: 'panier-mixte-inverse',
      articles: [
        { productId: '102', contenance: '100ml', quantite: 1 },
        {
          productId: '101',
          contenance: '100ml',
          quantite: 1,
          estVenteFlash: true,
          campaignId: 'camp-invite-1',
        },
      ],
    },
  });
  noter(
    'ordre inverse : association independante de la position',
    panierMixteInverse.status === 201
      && articleStockeCorrect(panierMixteInverse.json.articles[0], {
        productId: '102', contenance: '100ml', nom: 'MIDNIGHT OUD NOIR', prix: 159.99, flash: false,
      })
      && articleStockeCorrect(panierMixteInverse.json.articles[1], {
        productId: '101', contenance: '100ml', nom: 'DUBAI OUD ROYAL', prix: 99.99, flash: true,
      }),
  );

  const panierFlashDouble = await appel('POST', '/invite/commandes', {
    session: sessionPaniers,
    body: {
      clientOrderKey: 'panier-flash-double',
      articles: [
        {
          productId: '101',
          contenance: '100ml',
          quantite: 1,
          estVenteFlash: true,
          campaignId: 'camp-invite-1',
        },
        {
          productId: '101',
          contenance: '100ml',
          quantite: 2,
          estVenteFlash: true,
          campaignId: 'camp-invite-1',
        },
      ],
    },
  });
  noter(
    'deux lignes flash identiques : prix unitaire correct sur chaque ligne',
    panierFlashDouble.status === 201
      && panierFlashDouble.json.articles[0].quantite === 1
      && panierFlashDouble.json.articles[1].quantite === 2
      && panierFlashDouble.json.articles.every((article) => article.prix === 99.99 && article.nom === 'DUBAI OUD ROYAL'),
  );

  const reservationsFlashApresCreation = await db.collection('flash_sale_reservations').get();
  noter('creation flash invitee sans reservation de quota', reservationsFlashApresCreation.size === 0);

  const sessionLimite = await creerSession();
  for (let i = 1; i <= 20; i += 1) {
    const reponse = await appel('POST', '/invite/commandes', {
      session: sessionLimite,
      body: { clientOrderKey: `lim-${i}`, articles: [articleValide] },
    });
    if (reponse.status !== 201) {
      noter(`commande ${i}/20 acceptee`, false, `status=${reponse.status}`);
    }
  }
  noter('20 commandes acceptees', true);
  const vingtEtUn = await appel('POST', '/invite/commandes', {
    session: sessionLimite,
    body: { clientOrderKey: 'lim-21', articles: [articleValide] },
  });
  noter('21e commande refusee', vingtEtUn.status === 409);

  const sessionLimiteConc = await creerSession();
  for (let i = 1; i <= 18; i += 1) {
    const reponse = await appel('POST', '/invite/commandes', {
      session: sessionLimiteConc,
      body: { clientOrderKey: `pre-${i}`, articles: [articleValide] },
    });
    if (reponse.status !== 201) {
      noter(`pre-limite ${i} acceptee`, false, `status=${reponse.status}`);
    }
  }
  const coursesLimite = await Promise.all(
    [1, 2, 3, 4, 5].map((n) => appel('POST', '/invite/commandes', {
      session: sessionLimiteConc,
      body: { clientOrderKey: `course-lim-${n}`, articles: [articleValide] },
    })),
  );
  const commandesLimiteConc = await db
    .collection('sessions_invitees')
    .doc(sessionLimiteConc.guestSessionId)
    .collection('commandes')
    .get();
  const sessionLimiteConcSnap = await db.collection('sessions_invitees').doc(sessionLimiteConc.guestSessionId).get();
  noter(
    'creations concurrentes pres de 20 : jamais plus de 20 commandes',
    commandesLimiteConc.size <= 20
      && sessionLimiteConcSnap.data()?.nombreCommandes === commandesLimiteConc.size
      && coursesLimite.filter((item) => item.status === 201).length === commandesLimiteConc.size - 18,
    `size=${commandesLimiteConc.size} compteur=${sessionLimiteConcSnap.data()?.nombreCommandes}`,
  );

  const sessionConc = await creerSession();
  const [c1, c2] = await Promise.all([
    appel('POST', '/invite/commandes', {
      session: sessionConc,
      body: { clientOrderKey: 'meme-cle', articles: [articleValide] },
    }),
    appel('POST', '/invite/commandes', {
      session: sessionConc,
      body: { clientOrderKey: 'meme-cle', articles: [articleValide] },
    }),
  ]);
  const ids = [c1.json?.guestOrderId, c2.json?.guestOrderId].filter(Boolean);
  const commandesConc = await db
    .collection('sessions_invitees')
    .doc(sessionConc.guestSessionId)
    .collection('commandes')
    .get();
  noter(
    'deux creations concurrentes meme cle : une seule commande',
    commandesConc.size === 1 && ids.length === 2 && ids[0] === ids[1],
    `size=${commandesConc.size} statuses=${c1.status}/${c2.status}`,
  );

  const sessionDeuxCles = await creerSession();
  const [d1, d2] = await Promise.all([
    appel('POST', '/invite/commandes', {
      session: sessionDeuxCles,
      body: { clientOrderKey: 'cle-a', articles: [articleValide] },
    }),
    appel('POST', '/invite/commandes', {
      session: sessionDeuxCles,
      body: { clientOrderKey: 'cle-b', articles: [articleValide] },
    }),
  ]);
  const sessionDeuxClesSnap = await db.collection('sessions_invitees').doc(sessionDeuxCles.guestSessionId).get();
  noter(
    'deux creations concurrentes cles differentes : compteur coherent',
    d1.status === 201 && d2.status === 201 && sessionDeuxClesSnap.data()?.nombreCommandes === 2,
    `compteur=${sessionDeuxClesSnap.data()?.nombreCommandes}`,
  );

  const tokenA = await jetonAvecGeneration('invite-a', 'invite-a@test.local');
  const tokenB = await jetonAvecGeneration('invite-b', 'invite-b@test.local');
  await db.collection('users').doc('invite-a').set({
    email: 'invite-a@test.local',
    emailContactVerified: true,
    verifiedContactEmail: 'invite-a@test.local',
  });
  await db.collection('users').doc('invite-b').set({
    email: 'invite-b@test.local',
    emailContactVerified: true,
    verifiedContactEmail: 'invite-b@test.local',
  });

  const sessionMig = await creerSession();
  const commandeMigSource = await appel('POST', '/invite/commandes', {
    session: sessionMig,
    body: { clientOrderKey: 'mig-1', articles: [articleValide] },
  });
  noter('commande source de migration creee', commandeMigSource.status === 201);

  const volHistorique = await appel('POST', '/commandes/migration-invitee', {
    token: tokenB,
    body: {
      guestOrderId: commandeMigSource.json.guestOrderId,
      commande: {
        statut: 'en_attente',
        articles: [articleValide],
        total: 149.99,
      },
    },
  });
  noter(
    'la route historique de migration invitee est fermee',
    volHistorique.status === 410 && volHistorique.json?.error === 'MIGRATION_INVITEE_FERMEE',
    `status=${volHistorique.status} error=${volHistorique.json?.error || ''}`,
  );

  const [migA, migB] = await Promise.all([
    appel('POST', '/commandes/migration-session', {
      token: tokenA,
      body: {
        guestSessionId: sessionMig.guestSessionId,
        guestSessionSecret: sessionMig.guestSessionSecret,
      },
    }),
    appel('POST', '/commandes/migration-session', {
      token: tokenB,
      body: {
        guestSessionId: sessionMig.guestSessionId,
        guestSessionSecret: sessionMig.guestSessionSecret,
      },
    }),
  ]);
  const gagnants = [migA, migB].filter((item) => item.status === 201 || item.status === 200);
  const perdants = [migA, migB].filter((item) => item.status === 409);
  noter(
    'deux UID : un seul gagne',
    gagnants.length === 1 && perdants.length === 1,
    `A=${migA.status} B=${migB.status}`,
  );

  const sessionMigSnap = await db.collection('sessions_invitees').doc(sessionMig.guestSessionId).get();
  const claimedUid = sessionMigSnap.data()?.claimedUid;
  const tokenGagnant = claimedUid === 'invite-a' ? tokenA : tokenB;
  const tokenPerdant = claimedUid === 'invite-a' ? tokenB : tokenA;
  const rejeuMig = await appel('POST', '/commandes/migration-session', {
    token: tokenGagnant,
    body: {
      guestSessionId: sessionMig.guestSessionId,
      guestSessionSecret: sessionMig.guestSessionSecret,
    },
  });
  const commandesApres = await db.collection('commandes').where('guestSessionId', '==', sessionMig.guestSessionId).get();
  const attributionsMig = await db.collection('attributions_commandes_invitees').get();
  const attributionsSession = attributionsMig.docs.filter((docSnap) => docSnap.data()?.guestSessionId === sessionMig.guestSessionId);
  noter(
    'meme UID rejoue la migration sans duplication',
    rejeuMig.status === 200 && commandesApres.size === 1 && attributionsSession.length === 1,
    `status=${rejeuMig.status} size=${commandesApres.size} attr=${attributionsSession.length}`,
  );
  noter(
    'migration concurrente : un seul ensemble de commandes et d attributions',
    commandesApres.docs.every((docSnap) => docSnap.data()?.userId === claimedUid)
      && attributionsSession.every((docSnap) => docSnap.data()?.uid === claimedUid),
  );

  const autreCompteApres = await appel('POST', '/commandes/migration-session', {
    token: tokenPerdant,
    body: {
      guestSessionId: sessionMig.guestSessionId,
      guestSessionSecret: sessionMig.guestSessionSecret,
    },
  });
  noter('autre compte apres migration recoit 409', autreCompteApres.status === 409);

  const listeApresMig = await appel('GET', '/invite/commandes', { session: sessionMig });
  const creationApresMig = await appel('POST', '/invite/commandes', {
    session: sessionMig,
    body: { clientOrderKey: 'apres-mig', articles: [articleValide] },
  });
  const revokeApresMig = await appel('POST', '/invite/sessions/revoke', { session: sessionMig, body: {} });
  noter('secret inutilisable pour lister apres migration', listeApresMig.status === 409);
  noter('secret inutilisable pour creer apres migration', creationApresMig.status === 409);
  noter('secret inutilisable pour revoquer apres migration', revokeApresMig.status === 409);

  const commandeMigree = commandesApres.docs[0];
  memoriserCommandeCampagne(commandeMigree?.id);
  noter(
    'commande migree appartient au gagnant',
    commandeMigree?.data()?.userId === claimedUid && commandeMigree?.data()?.temp === false,
  );
  noter(
    'commande migree conserve le bon article',
    articleStockeCorrect(commandeMigree?.data()?.articles?.[0], {
      productId: '101',
      contenance: '100ml',
      nom: 'DUBAI OUD ROYAL',
      prix: 149.99,
      flash: false,
    }),
  );

  const commandesAuth = await db.collection('commandes').where('userId', '==', claimedUid).get();
  noter(
    'commandes recuperables par le mecanisme authentifie habituel',
    commandesAuth.docs.some((docSnap) => docSnap.id === commandeMigree.id),
  );

  const paiementAutre = await appel('POST', '/create-payment-intent', {
    token: tokenPerdant,
    body: { commandeId: commandeMigree.id, expectedAmount: 14999 },
  });
  noter(
    'controle de propriete : un autre compte est refuse',
    paiementAutre.status === 403 && paiementAutre.json?.error === 'COMMANDE_NON_AUTORISEE',
    `status=${paiementAutre.status} error=${paiementAutre.json?.error || ''}`,
  );

  const historiqueApresSession = await appel('POST', '/commandes/migration-invitee', {
    token: tokenGagnant,
    body: {
      guestOrderId: commandeMigSource.json.guestOrderId,
      commande: {
        statut: 'en_attente',
        articles: [articleValide],
        total: 149.99,
      },
    },
  });
  noter(
    'attribution de session non detournable par la route historique',
    historiqueApresSession.status === 410 && historiqueApresSession.json?.error === 'MIGRATION_INVITEE_FERMEE',
    `status=${historiqueApresSession.status}`,
  );

  const sessionCourse = await creerSession();
  const tokenCourse = await jetonAvecGeneration('invite-c', 'invite-c@test.local');
  const [creationCourse, migrationCourse] = await Promise.all([
    appel('POST', '/invite/commandes', {
      session: sessionCourse,
      body: { clientOrderKey: 'course-1', articles: [articleValide] },
    }),
    appel('POST', '/commandes/migration-session', {
      token: tokenCourse,
      body: {
        guestSessionId: sessionCourse.guestSessionId,
        guestSessionSecret: sessionCourse.guestSessionSecret,
      },
    }),
  ]);
  const sessionCourseSnap = await db.collection('sessions_invitees').doc(sessionCourse.guestSessionId).get();
  const commandesCourse = await db
    .collection('sessions_invitees')
    .doc(sessionCourse.guestSessionId)
    .collection('commandes')
    .get();
  const commandesCourseMigrees = await db
    .collection('commandes')
    .where('guestSessionId', '==', sessionCourse.guestSessionId)
    .get();
  for (const docSnap of commandesCourseMigrees.docs) {
    memoriserCommandeCampagne(docSnap.id);
  }
  const creationApresMigration = await appel('POST', '/invite/commandes', {
    session: sessionCourse,
    body: { clientOrderKey: 'course-2', articles: [articleValide] },
  });
  const creationGagnee = creationCourse.status === 201;
  const migrationGagnee = migrationCourse.status === 201 || migrationCourse.status === 200;
  noter(
    'creation concurrente avec migration : aucune commande perdue ni compteur faux',
    sessionCourseSnap.data()?.status === 'migree'
      && creationApresMigration.status === 409
      && sessionCourseSnap.data()?.nombreCommandes === commandesCourse.size
      && (
        (creationGagnee
          && commandesCourse.size === 1
          && commandesCourseMigrees.size === 1
          && commandesCourse.docs[0].data()?.commandeId
          && commandesCourseMigrees.docs[0].data()?.guestOrderId === creationCourse.json.guestOrderId)
        || (!creationGagnee
          && creationCourse.status === 409
          && commandesCourse.size === 0
          && commandesCourseMigrees.size === 0
          && migrationGagnee)
      ),
    `creation=${creationCourse.status} migration=${migrationCourse.status} n=${commandesCourse.size} migrees=${commandesCourseMigrees.size}`,
  );

  const sessionHistCourse = await creerSession();
  const commandeHistCourse = await appel('POST', '/invite/commandes', {
    session: sessionHistCourse,
    body: { clientOrderKey: 'hist-course', articles: [articleValide] },
  });
  const tokenD = await jetonAvecGeneration('invite-d', 'invite-d@test.local');
  const [histCourse, sessionCourseMig] = await Promise.all([
    appel('POST', '/commandes/migration-invitee', {
      token: tokenD,
      body: {
        guestOrderId: commandeHistCourse.json.guestOrderId,
        commande: {
          statut: 'en_attente',
          articles: [articleValide],
          total: 149.99,
        },
      },
    }),
    appel('POST', '/commandes/migration-session', {
      token: tokenA,
      body: {
        guestSessionId: sessionHistCourse.guestSessionId,
        guestSessionSecret: sessionHistCourse.guestSessionSecret,
      },
    }),
  ]);
  const commandesHistCourse = await db
    .collection('commandes')
    .where('guestOrderId', '==', commandeHistCourse.json.guestOrderId)
    .get();
  for (const docSnap of commandesHistCourse.docs) {
    memoriserCommandeCampagne(docSnap.id);
  }
  noter(
    'migration historique concurrente ne prend pas une nouvelle session',
    histCourse.status === 410
      && sessionCourseMig.status === 201
      && commandesHistCourse.size === 1
      && commandesHistCourse.docs[0].data()?.userId === 'invite-a',
    `hist=${histCourse.status} session=${sessionCourseMig.status} n=${commandesHistCourse.size}`,
  );

  const sessionRevMig = await creerSession();
  await appel('POST', '/invite/sessions/revoke', { session: sessionRevMig, body: {} });
  const migRev = await appel('POST', '/commandes/migration-session', {
    token: tokenA,
    body: {
      guestSessionId: sessionRevMig.guestSessionId,
      guestSessionSecret: sessionRevMig.guestSessionSecret,
    },
  });
  noter('session revoquee non migrable', migRev.status === 410);

  const sessionExpMig = await creerSession();
  await db.collection('sessions_invitees').doc(sessionExpMig.guestSessionId).update({
    expiresAt: new Date(Date.now() - 1000),
  });
  const migExp = await appel('POST', '/commandes/migration-session', {
    token: tokenA,
    body: {
      guestSessionId: sessionExpMig.guestSessionId,
      guestSessionSecret: sessionExpMig.guestSessionSecret,
    },
  });
  noter('session expiree non migrable', migExp.status === 410);

  const sessionNettoyage = await creerSession();
  await appel('POST', '/invite/commandes', {
    session: sessionNettoyage,
    body: { clientOrderKey: 'clean-1', articles: [articleValide] },
  });
  await db.collection('sessions_invitees').doc(sessionNettoyage.guestSessionId).update({
    expiresAt: new Date(Date.now() - 1000),
    status: 'expiree',
  });
  const { creerModuleSessionsInvitees } = require('./guestSessions.js');
  const moduleTest = creerModuleSessionsInvitees({
    db,
    FieldValue,
    crypto: require('crypto'),
    requireUser: (_req, _res, next) => next(),
    recalculerMontantCommande: async () => ({ montantCents: 1, detail: [] }),
    trouverProduitsIndisponibles: async () => [],
    productById: new Map(),
    reponseProduitIndisponible: () => ({}),
  });
  const commandeMigreeAvantNettoyage = await db.collection('commandes').doc(commandeMigree.id).get();
  await moduleTest.nettoyerSessionsExpirees({ limite: 50 });
  const sessionNettoyee = await db.collection('sessions_invitees').doc(sessionNettoyage.guestSessionId).get();
  const sousCommandesNettoyees = await db
    .collection('sessions_invitees')
    .doc(sessionNettoyage.guestSessionId)
    .collection('commandes')
    .get();
  const sessionMigreeToujoursLa = await db.collection('sessions_invitees').doc(sessionMig.guestSessionId).get();
  const commandeMigreeApresNettoyage = await db.collection('commandes').doc(commandeMigree.id).get();
  noter('nettoyage supprime une session expiree et ses sous-collections', !sessionNettoyee.exists && sousCommandesNettoyees.size === 0);
  noter(
    'nettoyage conserve les sessions et commandes migrees',
    sessionMigreeToujoursLa.exists && commandeMigreeApresNettoyage.exists && commandeMigreeAvantNettoyage.exists,
  );

  const historique = await appel('POST', '/commandes/migration-invitee', {
    token: tokenB,
    body: {
      guestOrderId: 'DUBAI-CMD-historique-test',
      commande: {
        statut: 'en_attente',
        articles: [articleValide],
        total: 149.99,
      },
    },
  });
  noter(
    'ancienne commande historique n est plus migrable par la route fermee',
    historique.status === 410 && historique.json?.error === 'MIGRATION_INVITEE_FERMEE',
    `status=${historique.status}`,
  );
  memoriserCommandeCampagne(historique.json?.commandeId);

  const uidEchec = 'invite-echec-delete';
  const sessionEchecReponse = await appel('POST', '/invite/sessions', { body: {} });
  noter(
    'session prete pour echec deleteUser',
    sessionEchecReponse.status === 201 && Boolean(sessionEchecReponse.json?.guestSessionId && sessionEchecReponse.json?.guestSessionSecret),
    `status=${sessionEchecReponse.status}`,
  );
  const sessionEchec = sessionEchecReponse.json;
  const commandeEchecSource = await appel('POST', '/invite/commandes', {
    session: sessionEchec,
    body: { clientOrderKey: 'echec-delete-source', articles: [articleValide] },
  });
  const profilEchec = {
    email: `${uidEchec}@test.local`,
    verifiedContactEmail: `${uidEchec}@test.local`,
    emailContactVerified: true,
  };
  const verificationEchec = {
    email: `${uidEchec}@test.local`,
    code: '654321',
  };
  await db.collection('users').doc(uidEchec).set(profilEchec);
  await db.collection('emailContactVerifications').doc(uidEchec).set(verificationEchec);
  const tokenEchec = await jetonAvecGeneration(uidEchec, profilEchec.email);
  const migrationEchec = await appel('POST', '/commandes/migration-session', {
    token: tokenEchec,
    body: {
      guestSessionId: sessionEchec.guestSessionId,
      guestSessionSecret: sessionEchec.guestSessionSecret,
    },
  });
  noter(
    'migration prete pour echec deleteUser',
    commandeEchecSource.status === 201 && migrationEchec.status === 201 && migrationEchec.json?.resultat === 'migree',
    `commande=${commandeEchecSource.status} migration=${migrationEchec.status}`,
  );
  const commandesEchecInitiales = await db.collection('commandes').where('guestSessionId', '==', sessionEchec.guestSessionId).get();
  for (const docSnap of commandesEchecInitiales.docs) {
    if (String(docSnap.data()?.statut || '') !== 'annulée') {
      await docSnap.ref.update({ statut: 'annulée' });
    }
  }
  const commandesEchecAvant = await db.collection('commandes').where('guestSessionId', '==', sessionEchec.guestSessionId).get();
  const idsCommandesEchec = commandesEchecAvant.docs.map((docSnap) => docSnap.id).sort();
  const empreinteCommandesEchec = commandesEchecAvant.docs
    .map((docSnap) => `${docSnap.id}:${JSON.stringify(docSnap.data())}`)
    .sort();
  const factureEchecId = `facture-echec-delete-${sessionEchec.guestSessionId}`;
  const factureEchec = {
    commandeId: idsCommandesEchec[0],
    uid: uidEchec,
    numero: 'F-ECHEC-DELETE',
  };
  await db.collection('factures').doc(factureEchecId).set(factureEchec);
  const sessionAvantEchec = await db.collection('sessions_invitees').doc(sessionEchec.guestSessionId).get();
  const hashAvantEchec = sessionAvantEchec.data()?.secretHash;
  const attributionsAvantEchec = (await db.collection('attributions_commandes_invitees').get()).docs
    .filter((docSnap) => docSnap.data()?.guestSessionId === sessionEchec.guestSessionId)
    .map((docSnap) => docSnap.id)
    .sort();
  const echecSuppression = await appel('POST', '/account/delete', {
    token: tokenEchec,
    body: {},
    headers: { 'x-missodora-test-echec-delete-user': '1' },
  });
  const profilApresEchec = await db.collection('users').doc(uidEchec).get();
  const verificationApresEchec = await db.collection('emailContactVerifications').doc(uidEchec).get();
  const sessionApresEchec = await db.collection('sessions_invitees').doc(sessionEchec.guestSessionId).get();
  let authEchecPresent = false;
  try {
    await auth.getUser(uidEchec);
    authEchecPresent = true;
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
  }
  noter(
    'echec deleteUser repond 500 ACCOUNT_DELETE_FAILED',
    echecSuppression.status === 500 && echecSuppression.json?.code === 'ACCOUNT_DELETE_FAILED',
    `status=${echecSuppression.status} code=${echecSuppression.json?.code || ''}`,
  );
  noter('compte Auth toujours present apres echec deleteUser', authEchecPresent);
  noter(
    'profil restaure apres echec deleteUser',
    profilApresEchec.exists && JSON.stringify(profilApresEchec.data()) === JSON.stringify(profilEchec),
  );
  noter(
    'verification email restauree apres echec deleteUser',
    verificationApresEchec.exists && JSON.stringify(verificationApresEchec.data()) === JSON.stringify(verificationEchec),
  );
  noter(
    'session et secret inchanges apres echec deleteUser',
    sessionApresEchec.exists
      && sessionApresEchec.data()?.status === 'migree'
      && sessionApresEchec.data()?.claimedUid === uidEchec
      && sessionApresEchec.data()?.secretHash === hashAvantEchec
      && typeof hashAvantEchec === 'string'
      && hashAvantEchec.length === 64
      && sessionApresEchec.data()?.secretInvalide === undefined
      && sessionApresEchec.data()?.compteSupprime === undefined,
  );
  const rejeuEchec = await appel('POST', '/commandes/migration-session', {
    token: tokenEchec,
    body: {
      guestSessionId: sessionEchec.guestSessionId,
      guestSessionSecret: sessionEchec.guestSessionSecret,
    },
  });
  const commandesEchecApres = await db.collection('commandes').where('guestSessionId', '==', sessionEchec.guestSessionId).get();
  const idsCommandesEchecApres = commandesEchecApres.docs.map((docSnap) => docSnap.id).sort();
  const empreinteCommandesEchecApres = commandesEchecApres.docs
    .map((docSnap) => `${docSnap.id}:${JSON.stringify(docSnap.data())}`)
    .sort();
  const attributionsApresEchec = (await db.collection('attributions_commandes_invitees').get()).docs
    .filter((docSnap) => docSnap.data()?.guestSessionId === sessionEchec.guestSessionId)
    .map((docSnap) => docSnap.id)
    .sort();
  noter(
    'proprietaire rejoue la migration apres echec deleteUser',
    rejeuEchec.status === 200 && rejeuEchec.json?.resultat === 'existante',
    `status=${rejeuEchec.status} resultat=${rejeuEchec.json?.resultat || ''}`,
  );
  noter(
    'aucune commande ni attribution dupliquee apres echec deleteUser',
    idsCommandesEchec.length === 1
      && idsCommandesEchecApres.join(',') === idsCommandesEchec.join(',')
      && empreinteCommandesEchecApres.join('|') === empreinteCommandesEchec.join('|')
      && attributionsApresEchec.join(',') === attributionsAvantEchec.join(',')
      && attributionsAvantEchec.length === 1,
    `commandes=${idsCommandesEchecApres.length} attributions=${attributionsApresEchec.length}`,
  );
  const autreEchec = await appel('POST', '/commandes/migration-session', {
    token: tokenPerdant,
    body: {
      guestSessionId: sessionEchec.guestSessionId,
      guestSessionSecret: sessionEchec.guestSessionSecret,
    },
  });
  noter(
    'autre UID refuse apres echec deleteUser',
    autreEchec.status === 409 && autreEchec.json?.error === 'SESSION_AUTRE_COMPTE',
    `status=${autreEchec.status} error=${autreEchec.json?.error || ''}`,
  );
  const listeEchec = await appel('GET', '/invite/commandes', { session: sessionEchec });
  const creationEchec = await appel('POST', '/invite/commandes', {
    session: sessionEchec,
    body: { clientOrderKey: 'echec-delete-apres', articles: [articleValide] },
  });
  const revokeEchec = await appel('POST', '/invite/sessions/revoke', { session: sessionEchec, body: {} });
  noter(
    'routes invitees restent SESSION_DEJA_MIGREE apres echec deleteUser',
    listeEchec.status === 409 && listeEchec.json?.error === 'SESSION_DEJA_MIGREE'
      && creationEchec.status === 409 && creationEchec.json?.error === 'SESSION_DEJA_MIGREE'
      && revokeEchec.status === 409 && revokeEchec.json?.error === 'SESSION_DEJA_MIGREE',
    `liste=${listeEchec.status}/${listeEchec.json?.error || ''} creation=${creationEchec.status}/${creationEchec.json?.error || ''} revoke=${revokeEchec.status}/${revokeEchec.json?.error || ''}`,
  );
  const factureApresEchec = await db.collection('factures').doc(factureEchecId).get();
  noter(
    'commande et facture inchangees apres echec deleteUser',
    factureApresEchec.exists
      && JSON.stringify(factureApresEchec.data()) === JSON.stringify(factureEchec)
      && empreinteCommandesEchecApres.join('|') === empreinteCommandesEchec.join('|'),
  );

  const sessionAnonyme = await creerSession();
  const commandesCompte = await db.collection('commandes').where('userId', '==', claimedUid).get();
  for (const docSnap of commandesCompte.docs) {
    await docSnap.ref.update({ statut: 'annulée' });
  }
  await db.collection('users').doc(claimedUid).set({
    email: `${claimedUid}@test.local`,
  });
  await db.collection('emailContactVerifications').doc(claimedUid).set({
    email: `${claimedUid}@test.local`,
    code: '111111',
  });
  const tokenDelete = await jetonPour(claimedUid, `${claimedUid}@test.local`);
  const suppression = await appel('POST', '/account/delete', { token: tokenDelete, body: {} });
  const sessionApresDelete = await db.collection('sessions_invitees').doc(sessionMig.guestSessionId).get();
  const sessionAnonymeApres = await db.collection('sessions_invitees').doc(sessionAnonyme.guestSessionId).get();
  const commandeConservee = await db.collection('commandes').doc(commandeMigree.id).get();
  noter('suppression de compte acceptee', suppression.status === 200, `status=${suppression.status} error=${suppression.json?.error || ''}`);
  noter(
    'session migree reste attribuee et inutilisable apres suppression',
    sessionApresDelete.exists
      && sessionApresDelete.data()?.status === 'migree'
      && sessionApresDelete.data()?.claimedUid === claimedUid
      && sessionApresDelete.data()?.secretInvalide === true,
  );
  noter('session anonyme non migree conservee apres suppression', sessionAnonymeApres.exists);
  noter('commande historique conservee apres suppression', commandeConservee.exists);
  const autreApresDelete = await appel('POST', '/commandes/migration-session', {
    token: tokenPerdant,
    body: {
      guestSessionId: sessionMig.guestSessionId,
      guestSessionSecret: sessionMig.guestSessionSecret,
    },
  });
  noter('autre UID ne recupere pas la session apres suppression', autreApresDelete.status === 409 || autreApresDelete.status === 401);
  let authSupprime = false;
  try {
    await auth.getUser(claimedUid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    authSupprime = true;
  }
  const profilApresSuppression = await db.collection('users').doc(claimedUid).get();
  const verificationApresSuppression = await db.collection('emailContactVerifications').doc(claimedUid).get();
  noter('compte Auth absent apres suppression reussie', authSupprime);
  noter('profil absent apres suppression reussie', !profilApresSuppression.exists);
  noter('verification email absente apres suppression reussie', !verificationApresSuppression.exists);
  noter(
    'empreinte du secret videe apres suppression reussie',
    sessionApresDelete.data()?.secretHash === '' && sessionApresDelete.data()?.secretInvalide === true,
  );
  noter(
    'suppression reussie indique le compte supprime et l invalidation terminee',
    suppression.status === 200
      && suppression.json?.compteAuth === 'supprime'
      && suppression.json?.invalidationSessions === 'terminee'
      && suppression.json?.success === true,
  );

  const suffixeSuppression = String(Date.now());
  const uidAttente = `invite-attente-${suffixeSuppression}`;
  const attente = await preparerCompteASupprimer(uidAttente, `attente-${suffixeSuppression}`);
  const reponseAttente = await appel('POST', '/account/delete', {
    token: attente.token,
    body: {},
    headers: { 'x-missodora-test-echec-invalidation': '1' },
  });
  const sessionAttente = await db.collection('sessions_invitees').doc(attente.session.guestSessionId).get();
  const suiviAttente = await db.collection('invalidations_sessions_en_attente').doc(uidAttente).get();
  const profilAttente = await db.collection('users').doc(uidAttente).get();
  const factureAttente = await db.collection('factures').doc(attente.factureId).get();
  const empreinteAttente = await empreinteCommandesSession(attente.session.guestSessionId);
  noter(
    'invalidation en attente apres suppression Auth',
    reponseAttente.status === 200
      && reponseAttente.json?.compteAuth === 'supprime'
      && reponseAttente.json?.invalidationSessions === 'en_attente'
      && reponseAttente.json?.success === false,
    `status=${reponseAttente.status} invalidation=${reponseAttente.json?.invalidationSessions || ''}`,
  );
  noter('Auth absent pendant invalidation en attente', await compteAuthPresent(uidAttente) === false);
  noter('profil absent pendant invalidation en attente', !profilAttente.exists);
  noter(
    'demande durable conservee en attente',
    suiviAttente.exists && suiviAttente.data()?.etat === 'en_attente' && suiviAttente.data()?.uid === uidAttente,
  );
  noter(
    'session migrée encore identifiable pendant l attente',
    sessionAttente.data()?.status === 'migree'
      && sessionAttente.data()?.claimedUid === uidAttente
      && sessionAttente.data()?.secretHash === attente.hash
      && sessionAttente.data()?.secretInvalide === undefined
      && sessionAttente.data()?.compteSupprime === undefined,
  );
  noter(
    'commandes et facture inchangees pendant invalidation en attente',
    empreinteAttente.join('|') === attente.empreinte.join('|')
      && factureAttente.exists
      && JSON.stringify(factureAttente.data()) === JSON.stringify(attente.facture),
  );

  const uidArret = `invite-arret-${suffixeSuppression}`;
  const arretAuth = await preparerCompteASupprimer(uidArret, `arret-${suffixeSuppression}`);
  const reponseArret = await appel('POST', '/account/delete', {
    token: arretAuth.token,
    body: {},
    headers: { 'x-missodora-test-arret-apres-auth': '1' },
  });
  const verrouArret = await db.collection('suppressions_en_cours').doc(uidArret).get();
  const suiviArretAvant = await db.collection('invalidations_sessions_en_attente').doc(uidArret).get();
  noter(
    'arret apres Auth indique le compte supprime et l invalidation en attente',
    reponseArret.status === 200
      && reponseArret.json?.compteAuth === 'supprime'
      && reponseArret.json?.invalidationSessions === 'en_attente'
      && reponseArret.json?.success === false,
    `status=${reponseArret.status}`,
  );
  noter(
    'verrou preparatoire retrouvable apres arret et avant le document d attente',
    await compteAuthPresent(uidArret) === false
      && verrouArret.exists
      && verrouArret.data()?.etat === 'prete_pour_auth'
      && !suiviArretAvant.exists,
  );
  await redemarrerSuite();
  const sessionArret = await db.collection('sessions_invitees').doc(arretAuth.session.guestSessionId).get();
  const suiviArret = await db.collection('invalidations_sessions_en_attente').doc(uidArret).get();
  const verrouArretApres = await db.collection('suppressions_en_cours').doc(uidArret).get();
  const profilArret = await db.collection('users').doc(uidArret).get();
  const factureArret = await db.collection('factures').doc(arretAuth.factureId).get();
  const empreinteArret = await empreinteCommandesSession(arretAuth.session.guestSessionId);
  noter('Auth reste absent apres reprise de l arret', await compteAuthPresent(uidArret) === false);
  noter('profil reste absent apres reprise de l arret', !profilArret.exists);
  noter(
    'reprise vide l empreinte et marque la session supprimee',
    sessionArret.data()?.secretHash === ''
      && sessionArret.data()?.secretInvalide === true
      && sessionArret.data()?.compteSupprime === true
      && sessionArret.data()?.claimedUid === uidArret
      && sessionArret.data()?.status === 'migree',
  );
  noter(
    'reprise marque la demande terminee et conserve le verrou',
    suiviArret.data()?.etat === 'terminee' && verrouArretApres.exists && verrouArretApres.data()?.etat === 'terminee',
  );
  noter(
    'reprise de l arret ne modifie ni commande ni facture',
    empreinteArret.join('|') === arretAuth.empreinte.join('|')
      && JSON.stringify(factureArret.data()) === JSON.stringify(arretAuth.facture),
  );

  const uidVerrou = `invite-verrou-${suffixeSuppression}`;
  const crashVerrou = await preparerCompteASupprimer(uidVerrou, `verrou-${suffixeSuppression}`);
  const sessionCrashAvant = await db.collection('sessions_invitees').doc(crashVerrou.session.guestSessionId).get();
  await auth.deleteUser(uidVerrou);
  await db.collection('suppressions_en_cours').doc(uidVerrou).set({
    proprietaire: 'crash-simule',
    etat: 'auth_supprime',
    generationCompte: sessionCrashAvant.data()?.generationCompte,
  });
  await db.collection('invalidations_sessions_en_attente').doc(uidVerrou).set({
    uid: uidVerrou,
    etat: 'en_attente',
  });
  await redemarrerSuite();
  const sessionVerrou = await db.collection('sessions_invitees').doc(crashVerrou.session.guestSessionId).get();
  const profilVerrou = await db.collection('users').doc(uidVerrou).get();
  const verificationVerrou = await db.collection('emailContactVerifications').doc(uidVerrou).get();
  const suiviVerrou = await db.collection('invalidations_sessions_en_attente').doc(uidVerrou).get();
  const verrouApresCrash = await db.collection('suppressions_en_cours').doc(uidVerrou).get();
  const factureVerrou = await db.collection('factures').doc(crashVerrou.factureId).get();
  const empreinteVerrou = await empreinteCommandesSession(crashVerrou.session.guestSessionId);
  noter('reprise du verrou laisse Auth absent', await compteAuthPresent(uidVerrou) === false);
  noter(
    'reprise du verrou ne restaure ni le profil ni la verification',
    !profilVerrou.exists && !verificationVerrou.exists,
  );
  noter(
    'reprise du verrou termine l invalidation',
    sessionVerrou.data()?.secretHash === ''
      && sessionVerrou.data()?.secretInvalide === true
      && sessionVerrou.data()?.compteSupprime === true
      && suiviVerrou.data()?.etat === 'terminee'
      && verrouApresCrash.exists
      && verrouApresCrash.data()?.etat === 'terminee',
  );
  noter(
    'reprise du verrou ne modifie ni commande ni facture',
    empreinteVerrou.join('|') === crashVerrou.empreinte.join('|')
      && JSON.stringify(factureVerrou.data()) === JSON.stringify(crashVerrou.facture),
  );

  const uidCourse = `invite-course-${suffixeSuppression}`;
  const course = await preparerCompteASupprimer(uidCourse, `course-${suffixeSuppression}`);
  const tokenCourse2 = await jetonPour(uidCourse, `${uidCourse}@test.local`);
  const pauseCourse = { 'x-missodora-test-pause-apres-verrou': '1' };
  const [courseA, courseB] = await Promise.all([
    appel('POST', '/account/delete', { token: course.token, body: {}, headers: pauseCourse }),
    appel('POST', '/account/delete', { token: tokenCourse2, body: {}, headers: pauseCourse }),
  ]);
  const reponsesCourse = [courseA, courseB];
  const conflitsCourse = reponsesCourse.filter((item) => item.status === 409);
  const succesCourse = reponsesCourse.filter((item) => item.status === 200);
  const profilCourse = await db.collection('users').doc(uidCourse).get();
  const verificationCourse = await db.collection('emailContactVerifications').doc(uidCourse).get();
  const sessionCourseDelete = await db.collection('sessions_invitees').doc(course.session.guestSessionId).get();
  const factureCourse = await db.collection('factures').doc(course.factureId).get();
  const empreinteCourse = await empreinteCommandesSession(course.session.guestSessionId);
  noter(
    'une seule suppression concurrente detient le verrou',
    conflitsCourse.length === 1
      && conflitsCourse[0].json?.code === 'SUPPRESSION_DEJA_EN_COURS'
      && succesCourse.length === 1
      && succesCourse[0].json?.compteAuth === 'supprime'
      && succesCourse[0].json?.invalidationSessions === 'terminee',
    `a=${courseA.status}/${courseA.json?.code || ''} b=${courseB.status}/${courseB.json?.code || ''}`,
  );
  noter('suppression concurrente laisse Auth absent', await compteAuthPresent(uidCourse) === false);
  noter(
    'suppression concurrente ne restaure ni profil ni verification',
    !profilCourse.exists && !verificationCourse.exists,
  );
  noter(
    'suppression concurrente invalide la session une seule fois',
    sessionCourseDelete.data()?.secretHash === ''
      && sessionCourseDelete.data()?.secretInvalide === true
      && sessionCourseDelete.data()?.compteSupprime === true
      && sessionCourseDelete.data()?.claimedUid === uidCourse,
  );
  noter(
    'suppression concurrente ne modifie ni commande ni facture',
    empreinteCourse.join('|') === course.empreinte.join('|')
      && JSON.stringify(factureCourse.data()) === JSON.stringify(course.facture),
  );

  const uidVivant = `invite-vivant-${suffixeSuppression}`;
  const vivant = await preparerCompteASupprimer(uidVivant, `vivant-${suffixeSuppression}`);
  const identiteVivante = await auth.getUser(uidVivant);
  await db.collection('suppressions_en_cours').doc(uidVivant).set({
    proprietaire: 'proprietaire-vivant',
    etat: 'prete_pour_auth',
    authCreationTime: identiteVivante.metadata.creationTime,
    identiteRecreee: false,
  });
  await redemarrerSuite();
  const verrouVivant = await db.collection('suppressions_en_cours').doc(uidVivant).get();
  const profilVivant = await db.collection('users').doc(uidVivant).get();
  const sessionVivante = await db.collection('sessions_invitees').doc(vivant.session.guestSessionId).get();
  noter(
    'un second demarrage conserve le verrou vivant',
    verrouVivant.exists
      && verrouVivant.data()?.proprietaire === 'proprietaire-vivant'
      && verrouVivant.data()?.etat === 'prete_pour_auth'
      && verrouVivant.data()?.authCreationTime === identiteVivante.metadata.creationTime,
  );
  noter(
    'un second demarrage ne supprime ni Auth ni le profil du verrou vivant',
    await compteAuthPresent(uidVivant) === true
      && profilVivant.exists
      && sessionVivante.data()?.secretHash === vivant.hash,
  );

  const uidProcessus = `invite-processus-${suffixeSuppression}`;
  const processus = await preparerCompteASupprimer(uidProcessus, `processus-${suffixeSuppression}`);
  await demarrerSecondServeur();
  const pauseProcessus = { 'x-missodora-test-pause-apres-verrou': '1' };
  const suppressionProcessus = appel('POST', '/account/delete', {
    token: processus.token,
    body: {},
    headers: pauseProcessus,
  });
  const verrouProcessus = await attendreVerrou(uidProcessus);
  const proprietaireProcessus = verrouProcessus.data()?.proprietaire;
  const conflitSecond = await appelSecond('POST', '/account/delete', {
    token: await jetonPour(uidProcessus, `${uidProcessus}@test.local`),
    body: {},
  });
  const verrouPendantSecond = await db.collection('suppressions_en_cours').doc(uidProcessus).get();
  noter(
    'un second processus ne poursuit pas la suppression deja detenue',
    conflitSecond.status === 409
      && conflitSecond.json?.code === 'SUPPRESSION_DEJA_EN_COURS'
      && verrouPendantSecond.data()?.proprietaire === proprietaireProcessus
      && await compteAuthPresent(uidProcessus) === true,
    `status=${conflitSecond.status} code=${conflitSecond.json?.code || ''}`,
  );
  const reponseProcessus = await suppressionProcessus;
  const sessionProcessus = await db.collection('sessions_invitees').doc(processus.session.guestSessionId).get();
  noter(
    'le proprietaire initial termine seul la suppression',
    reponseProcessus.status === 200
      && reponseProcessus.json?.invalidationSessions === 'terminee'
      && await compteAuthPresent(uidProcessus) === false
      && sessionProcessus.data()?.secretHash === ''
      && sessionProcessus.data()?.secretInvalide === true,
    `status=${reponseProcessus.status}`,
  );
  await arreterSecondServeur();

  const uidPropriete = `invite-propriete-${suffixeSuppression}`;
  const propriete = await preparerCompteASupprimer(uidPropriete, `propriete-${suffixeSuppression}`);
  const suppressionPropriete = appel('POST', '/account/delete', {
    token: propriete.token,
    body: {},
    headers: { 'x-missodora-test-pause-apres-verrou': '1' },
  });
  await attendreVerrou(uidPropriete);
  await db.collection('suppressions_en_cours').doc(uidPropriete).update({
    proprietaire: 'nouveau-proprietaire',
  });
  const reponsePropriete = await suppressionPropriete;
  const verrouPropriete = await db.collection('suppressions_en_cours').doc(uidPropriete).get();
  const profilPropriete = await db.collection('users').doc(uidPropriete).get();
  const sessionPropriete = await db.collection('sessions_invitees').doc(propriete.session.guestSessionId).get();
  noter(
    'une ancienne requete ne supprime pas apres perte du verrou',
    reponsePropriete.status === 409
      && reponsePropriete.json?.code === 'SUPPRESSION_DEJA_EN_COURS'
      && await compteAuthPresent(uidPropriete) === true
      && profilPropriete.exists
      && verrouPropriete.data()?.proprietaire === 'nouveau-proprietaire'
      && sessionPropriete.data()?.secretHash === propriete.hash,
    `status=${reponsePropriete.status} code=${reponsePropriete.json?.code || ''}`,
  );

  const uidRecree = `invite-recree-${suffixeSuppression}`;
  const recree = await preparerCompteASupprimer(uidRecree, `recree-${suffixeSuppression}`);
  const identiteInitiale = await auth.getUser(uidRecree);
  const arretRecree = await appel('POST', '/account/delete', {
    token: recree.token,
    body: {},
    headers: { 'x-missodora-test-arret-apres-auth': '1' },
  });
  noter(
    'arret avant reprise laisse le verrou de l identite initiale',
    arretRecree.status === 200 && await compteAuthPresent(uidRecree) === false,
    `status=${arretRecree.status}`,
  );
  const limiteCreation = Date.now() + 3000;
  while (Date.now() < limiteCreation) {
    const maintenant = new Date().toUTCString();
    if (maintenant !== identiteInitiale.metadata.creationTime) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await auth.createUser({ uid: uidRecree, email: `${uidRecree}@recree.local` });
  const identiteRecreee = await auth.getUser(uidRecree);
  await attendreCreationDistincte(uidRecree);
  const tokenRecreeSansGen = await jetonPour(uidRecree, `${uidRecree}@recree.local`);
  const initRecree = await appel('POST', '/account/generation', { token: tokenRecreeSansGen, body: {} });
  const generationRecree = await db.collection('generations_actives').doc(uidRecree).get();
  const claimsRecree = (await auth.getUser(uidRecree)).customClaims || {};
  noter(
    'un UID recree pendant suppression_en_cours n initialise pas de generation',
    initRecree.status === 409
      && initRecree.json?.code === 'GENERATION_SUPPRESSION_EN_COURS'
      && generationRecree.data()?.etat === 'suppression_en_cours'
      && claimsRecree.missodoraGeneration !== generationRecree.data()?.generation,
    `status=${initRecree.status} code=${initRecree.json?.code || ''} etat=${generationRecree.data()?.etat || ''}`,
  );
  const sessionRecreeReponse = await appel('POST', '/invite/sessions', { body: {} });
  const sessionRecree = sessionRecreeReponse.json;
  const commandeRecree = await appel('POST', '/invite/commandes', {
    session: sessionRecree,
    body: { clientOrderKey: `recree-nouveau-${suffixeSuppression}`, articles: [articleValide] },
  });
  memoriserCommandeCampagne(commandeRecree.json?.commandeId);
  const sessionRecreeAvant = await db.collection('sessions_invitees').doc(sessionRecree.guestSessionId).get();
  const hashRecree = sessionRecreeAvant.data()?.secretHash;
  await redemarrerSuite();
  const verrouRecree = await db.collection('suppressions_en_cours').doc(uidRecree).get();
  const sessionRecreeApres = await db.collection('sessions_invitees').doc(sessionRecree.guestSessionId).get();
  const sessionAncienneApres = await db.collection('sessions_invitees').doc(recree.session.guestSessionId).get();
  const profilRecree = await db.collection('users').doc(uidRecree).get();
  noter(
    'un UID recree garde une identite Auth distincte',
    identiteRecreee.metadata.creationTime !== identiteInitiale.metadata.creationTime
      && await compteAuthPresent(uidRecree) === true,
  );
  noter(
    'la reprise de l ancienne suppression ne supprime pas le compte recree',
    verrouRecree.exists
      && verrouRecree.data()?.identiteRecreee === true
      && verrouRecree.data()?.authCreationTime === identiteInitiale.metadata.creationTime
      && profilRecree.exists,
  );
  noter(
    'la reprise de l ancienne suppression n invalide pas les nouvelles sessions',
    sessionRecreeApres.data()?.secretHash === hashRecree
      && sessionRecreeApres.data()?.secretInvalide === undefined
      && sessionAncienneApres.data()?.secretHash === recree.hash,
  );
  const tokenRecree = await jetonPour(uidRecree, `${uidRecree}@recree.local`);
  const suppressionRecree = await appel('POST', '/account/delete', { token: tokenRecree, body: {} });
  noter(
    'le compte recree n est pas supprime tant que l ancienne trace reste ouverte',
    suppressionRecree.status === 409
      && suppressionRecree.json?.code === 'SUPPRESSION_IDENTITE_RECREEE'
      && await compteAuthPresent(uidRecree) === true,
    `status=${suppressionRecree.status} code=${suppressionRecree.json?.code || ''}`,
  );

  const uidLecture = `invite-lecture-${suffixeSuppression}`;
  const lecture = await preparerCompteASupprimer(uidLecture, `lecture-${suffixeSuppression}`);
  const erreurLecture = await appel('POST', '/account/delete', {
    token: lecture.token,
    body: {},
    headers: { 'x-missodora-test-erreur-lecture-auth': '1' },
  });
  const verrouLecture = await db.collection('suppressions_en_cours').doc(uidLecture).get();
  const profilLecture = await db.collection('users').doc(uidLecture).get();
  const sessionLecture = await db.collection('sessions_invitees').doc(lecture.session.guestSessionId).get();
  noter(
    'une erreur de lecture Auth injectee conserve le verrou et le profil',
    erreurLecture.status === 500
      && erreurLecture.json?.code === 'ACCOUNT_DELETE_FAILED'
      && verrouLecture.exists
      && verrouLecture.data()?.etat === 'prete_pour_auth'
      && await compteAuthPresent(uidLecture) === true
      && profilLecture.exists
      && sessionLecture.data()?.secretHash === lecture.hash,
    `status=${erreurLecture.status}`,
  );

  const uidIdem = `invite-idem-${suffixeSuppression}`;
  const idem = await preparerCompteASupprimer(uidIdem, `idem-${suffixeSuppression}`);
  const echecIdem = await appel('POST', '/account/delete', {
    token: idem.token,
    body: {},
    headers: { 'x-missodora-test-echec-invalidation': '1' },
  });
  await db.collection('sessions_invitees').doc(idem.session.guestSessionId).update({
    secretHash: '',
    secretInvalide: true,
  });
  await redemarrerSuite();
  const sessionIdem = await db.collection('sessions_invitees').doc(idem.session.guestSessionId).get();
  const suiviIdem = await db.collection('invalidations_sessions_en_attente').doc(uidIdem).get();
  const verrouIdem = await db.collection('suppressions_en_cours').doc(uidIdem).get();
  noter(
    'une reprise partielle d invalidation termine le suivi',
    echecIdem.status === 200
      && echecIdem.json?.invalidationSessions === 'en_attente'
      && sessionIdem.data()?.secretHash === ''
      && sessionIdem.data()?.compteSupprime === true
      && suiviIdem.data()?.etat === 'terminee'
      && verrouIdem.data()?.etat === 'terminee',
  );
  await redemarrerSuite();
  const sessionIdemEncore = await db.collection('sessions_invitees').doc(idem.session.guestSessionId).get();
  const suiviIdemEncore = await db.collection('invalidations_sessions_en_attente').doc(uidIdem).get();
  const verrouIdemEncore = await db.collection('suppressions_en_cours').doc(uidIdem).get();
  const factureIdem = await db.collection('factures').doc(idem.factureId).get();
  noter(
    'une seconde reprise reste idempotente',
    sessionIdemEncore.data()?.secretHash === ''
      && sessionIdemEncore.data()?.compteSupprime === true
      && suiviIdemEncore.data()?.etat === 'terminee'
      && verrouIdemEncore.data()?.etat === 'terminee'
      && JSON.stringify(factureIdem.data()) === JSON.stringify(idem.facture),
  );

  const uidsPage = [
    `invite-page-a-${suffixeSuppression}`,
    `invite-page-b-${suffixeSuppression}`,
    `invite-page-c-${suffixeSuppression}`,
  ];
  const comptesPage = [];
  for (const uidPage of uidsPage) {
    const comptePage = await preparerCompteASupprimer(uidPage, uidPage);
    const identitePage = await auth.getUser(uidPage);
    const sessionPageAvant = await db.collection('sessions_invitees').doc(comptePage.session.guestSessionId).get();
    await auth.deleteUser(uidPage);
    await db.collection('suppressions_en_cours').doc(uidPage).set({
      proprietaire: 'page-crash',
      etat: 'auth_supprime',
      authCreationTime: identitePage.metadata.creationTime,
      generationCompte: sessionPageAvant.data()?.generationCompte,
    });
    await db.collection('invalidations_sessions_en_attente').doc(uidPage).set({
      uid: uidPage,
      etat: 'en_attente',
      authCreationTime: identitePage.metadata.creationTime,
    });
    comptesPage.push(comptePage);
  }
  const uidPageDefectueux = `invite-page-b0-${suffixeSuppression}`;
  await db.collection('suppressions_en_cours').doc(uidPageDefectueux).set({
    proprietaire: 'page-defectueux',
    etat: 'etat_inconnu',
  });
  await redemarrerSuite();
  let pagesTerminees = 0;
  for (let index = 0; index < uidsPage.length; index += 1) {
    const sessionPage = await db.collection('sessions_invitees').doc(comptesPage[index].session.guestSessionId).get();
    const verrouPage = await db.collection('suppressions_en_cours').doc(uidsPage[index]).get();
    const suiviPage = await db.collection('invalidations_sessions_en_attente').doc(uidsPage[index]).get();
    if (
      sessionPage.data()?.secretHash === ''
      && verrouPage.data()?.etat === 'terminee'
      && suiviPage.data()?.etat === 'terminee'
    ) {
      pagesTerminees += 1;
    }
  }
  const verrouDefectueux = await db.collection('suppressions_en_cours').doc(uidPageDefectueux).get();
  noter(
    'la reprise paginee traite tous les documents concernes',
    pagesTerminees === 3,
    `terminees=${pagesTerminees}`,
  );
  noter(
    'un document defectueux reste conserve et n empeche pas les autres reprises',
    verrouDefectueux.exists && verrouDefectueux.data()?.etat === 'etat_inconnu' && pagesTerminees === 3,
  );

  const uidMarque = `invite-marque-${suffixeSuppression}`;
  const marqueCompte = await preparerCompteASupprimer(uidMarque, `marque-${suffixeSuppression}`);
  const echecMarque = await appel('POST', '/account/delete', {
    token: marqueCompte.token,
    body: {},
    headers: { 'x-missodora-test-echec-marque': '1' },
  });
  const verrouMarque = await db.collection('suppressions_en_cours').doc(uidMarque).get();
  const profilMarque = await db.collection('users').doc(uidMarque).get();
  noter(
    'echec de la marque Auth libere le verrou de l operation',
    echecMarque.status === 500
      && echecMarque.json?.code === 'ACCOUNT_DELETE_FAILED'
      && !verrouMarque.exists
      && await compteAuthPresent(uidMarque) === true
      && profilMarque.exists
      && JSON.stringify(profilMarque.data()) === JSON.stringify(marqueCompte.profil),
    `status=${echecMarque.status} code=${echecMarque.json?.code || ''}`,
  );

  const uidLiberation = `invite-liberation-${suffixeSuppression}`;
  const liberation = await preparerCompteASupprimer(uidLiberation, `liberation-${suffixeSuppression}`);
  const consultationLiberation = await preparerConsultation(liberation.token);
  const echecLiberation = await appel('POST', '/account/delete', {
    token: liberation.token,
    body: { operationId: consultationLiberation.operationId },
    headers: {
      'x-missodora-test-echec-marque': '1',
      'x-missodora-test-echec-liberation': '1',
    },
  });
  const verrouLiberation = await db.collection('suppressions_en_cours').doc(uidLiberation).get();
  const statutLiberation = await consulterSuppression(
    consultationLiberation.operationId,
    consultationLiberation.consultationSecret,
  );
  noter(
    'echec de liberation conserve le verrou et un diagnostic de reprise manuelle',
    echecLiberation.status === 500
      && echecLiberation.json?.code === 'SUPPRESSION_REPRISE_MANUELLE'
      && verrouLiberation.exists
      && verrouLiberation.data()?.repriseManuelle === true
      && verrouLiberation.data()?.etat === 'prete_pour_auth'
      && await compteAuthPresent(uidLiberation) === true
      && statutLiberation.status === 200
      && statutLiberation.json?.statut === 'echec_reprise_manuelle',
    `status=${echecLiberation.status} code=${echecLiberation.json?.code || ''} statut=${statutLiberation.json?.statut || ''}`,
  );

  const uidAncien = `invite-ancien-${suffixeSuppression}`;
  const ancien = await preparerCompteASupprimer(uidAncien, `ancien-${suffixeSuppression}`);
  const suppressionAncienne = appel('POST', '/account/delete', {
    token: ancien.token,
    body: {},
    headers: {
      'x-missodora-test-pause-apres-verrou': '1',
      'x-missodora-test-forcer-marque-recreee': '1',
    },
  });
  const verrouAncien = await attendreVerrou(uidAncien);
  const operationAncienne = verrouAncien.data()?.operationId;
  await db.collection('suppressions_en_cours').doc(uidAncien).update({
    proprietaire: 'proprietaire-nouveau',
    operationId: 'b'.repeat(64),
  });
  const reponseAncienne = await suppressionAncienne;
  const verrouAncienApres = await db.collection('suppressions_en_cours').doc(uidAncien).get();
  noter(
    'une ancienne operation ne marque pas le verrou d une nouvelle operation',
    reponseAncienne.status === 409
      && reponseAncienne.json?.code === 'SUPPRESSION_DEJA_EN_COURS'
      && verrouAncienApres.data()?.identiteRecreee !== true
      && verrouAncienApres.data()?.operationId === 'b'.repeat(64)
      && verrouAncienApres.data()?.proprietaire === 'proprietaire-nouveau'
      && operationAncienne !== 'b'.repeat(64)
      && await compteAuthPresent(uidAncien) === true,
    `status=${reponseAncienne.status}`,
  );

  const uidNouveauProfil = `invite-profil-neuf-${suffixeSuppression}`;
  const profilNeuf = await preparerCompteASupprimer(uidNouveauProfil, `profil-neuf-${suffixeSuppression}`);
  const identiteProfil = await auth.getUser(uidNouveauProfil);
  await appel('POST', '/account/delete', {
    token: profilNeuf.token,
    body: {},
    headers: { 'x-missodora-test-arret-apres-auth': '1' },
  });
  const limiteProfil = Date.now() + 3000;
  while (Date.now() < limiteProfil && new Date().toUTCString() === identiteProfil.metadata.creationTime) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await auth.createUser({ uid: uidNouveauProfil, email: `${uidNouveauProfil}@neuf.local` });
  const profilRemplace = { email: `${uidNouveauProfil}@neuf.local`, marqueur: 'profil-neuf' };
  await db.collection('users').doc(uidNouveauProfil).set(profilRemplace);
  const sessionNeuveReponse = await appel('POST', '/invite/sessions', { body: {} });
  const sessionNeuve = sessionNeuveReponse.json;
  await attendreCreationDistincte(uidNouveauProfil);
  const tokenNeuf = await jetonPour(uidNouveauProfil, profilRemplace.email);
  const initNeuve = await appel('POST', '/account/generation', { token: tokenNeuf, body: {} });
  const sessionNeuveAvant = await db.collection('sessions_invitees').doc(sessionNeuve.guestSessionId).get();
  const hashNeuf = sessionNeuveAvant.data()?.secretHash;
  await redemarrerSuite();
  const profilApresReprise = await db.collection('users').doc(uidNouveauProfil).get();
  const sessionNeuveApres = await db.collection('sessions_invitees').doc(sessionNeuve.guestSessionId).get();
  const verrouProfilNeuf = await db.collection('suppressions_en_cours').doc(uidNouveauProfil).get();
  noter(
    'une ancienne reprise ne supprime pas le profil d une nouvelle identite',
    initNeuve.status === 409
      && initNeuve.json?.code === 'GENERATION_SUPPRESSION_EN_COURS'
      && profilApresReprise.exists
      && JSON.stringify(profilApresReprise.data()) === JSON.stringify(profilRemplace)
      && verrouProfilNeuf.data()?.identiteRecreee === true
      && await compteAuthPresent(uidNouveauProfil) === true,
    `init=${initNeuve.status} code=${initNeuve.json?.code || ''}`,
  );
  noter(
    'une ancienne reprise n invalide pas les nouvelles sessions d un UID recree',
    sessionNeuveApres.data()?.secretHash === hashNeuf
      && sessionNeuveApres.data()?.secretInvalide === undefined,
  );

  const uidConsultation = `invite-consult-${suffixeSuppression}`;
  const consultationCompte = await preparerCompteASupprimer(uidConsultation, `consult-${suffixeSuppression}`);
  const consultation = await preparerConsultation(consultationCompte.token);
  const suppressionConsultation = await appel('POST', '/account/delete', {
    token: consultationCompte.token,
    body: { operationId: consultation.operationId },
    headers: { 'x-missodora-test-arret-apres-auth': '1' },
  });
  const statutAttente = await consulterSuppression(consultation.operationId, consultation.consultationSecret);
  const factureAvantConsultations = await db.collection('factures').doc(consultationCompte.factureId).get();
  const commandesAvantConsultations = await empreinteCommandesSession(consultationCompte.session.guestSessionId);
  const mauvaiseConsultation = await consulterSuppression(consultation.operationId, 'a'.repeat(64));
  const identifiantSeul = await appel('POST', '/account/suppression/statut', {
    body: { operationId: consultation.operationId },
  });
  const consultationsConcurrentes = await Promise.all([
    consulterSuppression(consultation.operationId, consultation.consultationSecret),
    consulterSuppression(consultation.operationId, consultation.consultationSecret),
  ]);
  await db.collection('consultations_suppressions').doc(consultation.operationId).update({
    expireLe: Date.now() - 1000,
  });
  const consultationExpiree = await consulterSuppression(consultation.operationId, consultation.consultationSecret);
  await db.collection('consultations_suppressions').doc(consultation.operationId).update({
    expireLe: Date.now() + 60 * 60 * 1000,
    echecsConsultation: 0,
  });
  const statutRetabli = await consulterSuppression(consultation.operationId, consultation.consultationSecret);
  await redemarrerSuite();
  const statutApresReprise = await consulterSuppression(consultation.operationId, consultation.consultationSecret);
  const factureApresConsultations = await db.collection('factures').doc(consultationCompte.factureId).get();
  const commandesApresConsultations = await empreinteCommandesSession(consultationCompte.session.guestSessionId);
  const corpsMauvais = JSON.stringify(mauvaiseConsultation.json || {});
  noter(
    'un secret valide lit le statut apres suppression Auth',
    suppressionConsultation.status === 200
      && statutAttente.status === 200
      && statutAttente.json?.statut === 'en_attente'
      && await compteAuthPresent(uidConsultation) === false,
    `statut=${statutAttente.json?.statut || ''}`,
  );
  noter(
    'un secret invalide est refuse sans fuite',
    mauvaiseConsultation.status === 401
      && mauvaiseConsultation.json?.statut === undefined
      && !corpsMauvais.includes(uidConsultation)
      && !corpsMauvais.includes(consultationCompte.profil.email),
  );
  noter(
    'un identifiant seul n autorise aucune consultation',
    identifiantSeul.status === 401 && identifiantSeul.json?.statut === undefined,
  );
  noter(
    'le statut en attente devient terminee apres la reprise',
    statutRetabli.status === 200
      && statutRetabli.json?.statut === 'en_attente'
      && statutApresReprise.status === 200
      && statutApresReprise.json?.statut === 'terminee',
    `avant=${statutRetabli.json?.statut || ''} apres=${statutApresReprise.json?.statut || ''}`,
  );
  noter(
    'les consultations repetees ne modifient ni commande ni facture',
    consultationsConcurrentes.every((item) => item.status === 200 && item.json?.statut === 'en_attente')
      && JSON.stringify(commandesApresConsultations) === JSON.stringify(commandesAvantConsultations)
      && JSON.stringify(factureApresConsultations.data()) === JSON.stringify(factureAvantConsultations.data()),
  );
  noter(
    'un secret expire est refuse',
    consultationExpiree.status === 401 && consultationExpiree.json?.statut === undefined,
  );
  noter(
    'une reponse de suppression perdue reste consultable comme terminee',
    statutApresReprise.json?.statut === 'terminee'
      && await compteAuthPresent(uidConsultation) === false,
  );

  const uidDoubleReprise = `invite-double-reprise-${suffixeSuppression}`;
  const doubleReprise = await preparerCompteASupprimer(uidDoubleReprise, `double-reprise-${suffixeSuppression}`);
  const identiteDouble = await auth.getUser(uidDoubleReprise);
  const sessionDoubleAvant = await db.collection('sessions_invitees').doc(doubleReprise.session.guestSessionId).get();
  const factureDoubleAvant = await db.collection('factures').doc(doubleReprise.factureId).get();
  const commandesDoubleAvant = await empreinteCommandesSession(doubleReprise.session.guestSessionId);
  await auth.deleteUser(uidDoubleReprise);
  await arreterServeur();
  await db.collection('suppressions_en_cours').doc(uidDoubleReprise).set({
    proprietaire: 'reprise-initiale',
    etat: 'auth_supprime',
    authCreationTime: identiteDouble.metadata.creationTime,
    authMarque: '',
    generationCompte: sessionDoubleAvant.data()?.generationCompte,
  });
  await db.collection('invalidations_sessions_en_attente').doc(uidDoubleReprise).set({
    uid: uidDoubleReprise,
    etat: 'en_attente',
  });
  await Promise.all([demarrerServeur(), demarrerSecondServeur()]);
  await attendreSante();
  const sessionDouble = await db.collection('sessions_invitees').doc(doubleReprise.session.guestSessionId).get();
  const verrouDouble = await db.collection('suppressions_en_cours').doc(uidDoubleReprise).get();
  const suiviDouble = await db.collection('invalidations_sessions_en_attente').doc(uidDoubleReprise).get();
  const profilDouble = await db.collection('users').doc(uidDoubleReprise).get();
  const factureDoubleApres = await db.collection('factures').doc(doubleReprise.factureId).get();
  const commandesDoubleApres = await empreinteCommandesSession(doubleReprise.session.guestSessionId);
  noter(
    'deux reprises concurrentes ne terminent la suppression qu une fois',
    await compteAuthPresent(uidDoubleReprise) === false
      && !profilDouble.exists
      && sessionDouble.data()?.secretHash === ''
      && sessionDouble.data()?.secretInvalide === true
      && verrouDouble.data()?.etat === 'terminee'
      && suiviDouble.data()?.etat === 'terminee'
      && JSON.stringify(commandesDoubleApres) === JSON.stringify(commandesDoubleAvant)
      && JSON.stringify(factureDoubleApres.data()) === JSON.stringify(factureDoubleAvant.data()),
  );
  await arreterSecondServeur();

  const uidCourseGen = `invite-course-gen-${suffixeSuppression}`;
  const courseGen = await preparerCompteASupprimer(uidCourseGen, `course-gen-${suffixeSuppression}`);
  const sessionAncienneAvant = await db.collection('sessions_invitees').doc(courseGen.session.guestSessionId).get();
  const generationAncienne = sessionAncienneAvant.data()?.generationCompte;
  const suppressionCourse = appel('POST', '/account/delete', {
    token: courseGen.token,
    body: {},
    headers: { 'x-missodora-test-pause-avant-invalidation': '1' },
  });
  await attendreJournal(`PAUSE_AVANT_INVALIDATION ${uidCourseGen}`);
  const authAbsentPendantPause = await compteAuthPresent(uidCourseGen) === false;
  await auth.createUser({ uid: uidCourseGen, email: `${uidCourseGen}@course-gen.local` });
  await attendreCreationDistincte(uidCourseGen);
  const tokenCourseNeuf = await jetonPour(uidCourseGen, `${uidCourseGen}@course-gen.local`);
  const initCourseNeuve = await appel('POST', '/account/generation', { token: tokenCourseNeuf, body: {} });
  const sessionCourseNeuveReponse = await appel('POST', '/invite/sessions', { body: {} });
  const sessionCourseNeuve = sessionCourseNeuveReponse.json;
  const sessionCourseNeuveAvant = await db.collection('sessions_invitees').doc(sessionCourseNeuve.guestSessionId).get();
  const hashCourseNeuf = sessionCourseNeuveAvant.data()?.secretHash;
  const reponseCourseGen = await suppressionCourse;
  const sessionAncienneApresCourse = await db.collection('sessions_invitees').doc(courseGen.session.guestSessionId).get();
  const sessionNeuveApresCourse = await db.collection('sessions_invitees').doc(sessionCourseNeuve.guestSessionId).get();
  const factureCourseApres = await db.collection('factures').doc(courseGen.factureId).get();
  const commandesCourseApres = await empreinteCommandesSession(courseGen.session.guestSessionId);
  const generationCourseApres = await db.collection('generations_actives').doc(uidCourseGen).get();
  noter(
    'la course place une nouvelle session avant la reprise de l invalidation',
    authAbsentPendantPause
      && initCourseNeuve.status === 409
      && initCourseNeuve.json?.code === 'GENERATION_SUPPRESSION_EN_COURS'
      && /^[a-f0-9]{64}$/.test(String(generationAncienne || '')),
    `status=${reponseCourseGen.status} init=${initCourseNeuve.status} code=${initCourseNeuve.json?.code || ''}`,
  );
  noter(
    'l ancienne invalidation efface l ancienne session et laisse le secret neuf intact',
    sessionAncienneApresCourse.data()?.secretHash === ''
      && sessionAncienneApresCourse.data()?.secretInvalide === true
      && sessionNeuveApresCourse.data()?.secretHash === hashCourseNeuf
      && sessionNeuveApresCourse.data()?.secretInvalide === undefined
      && generationCourseApres.data()?.generation === generationAncienne
      && await compteAuthPresent(uidCourseGen) === true,
  );
  noter(
    'la course d invalidation ne modifie ni commande ni facture',
    JSON.stringify(commandesCourseApres) === JSON.stringify(courseGen.empreinte)
      && JSON.stringify(factureCourseApres.data()) === JSON.stringify(courseGen.facture),
  );

  const uidMigrations = `invite-migrations-${suffixeSuppression}`;
  const profilMigrations = { email: `${uidMigrations}@test.local`, marqueur: 'migrations' };
  await db.collection('users').doc(uidMigrations).set(profilMigrations);
  const tokenMigrations = await jetonAvecGeneration(uidMigrations, profilMigrations.email);
  const sessionMigA = (await appel('POST', '/invite/sessions', { body: {} })).json;
  const sessionMigB = (await appel('POST', '/invite/sessions', { body: {} })).json;
  const migrationsSimultanees = await Promise.all([
    appel('POST', '/commandes/migration-session', {
      token: tokenMigrations,
      body: { guestSessionId: sessionMigA.guestSessionId, guestSessionSecret: sessionMigA.guestSessionSecret },
    }),
    appel('POST', '/commandes/migration-session', {
      token: tokenMigrations,
      body: { guestSessionId: sessionMigB.guestSessionId, guestSessionSecret: sessionMigB.guestSessionSecret },
    }),
  ]);
  const snapMigA = await db.collection('sessions_invitees').doc(sessionMigA.guestSessionId).get();
  const snapMigB = await db.collection('sessions_invitees').doc(sessionMigB.guestSessionId).get();
  noter(
    'deux migrations simultanees partagent la meme generation',
    migrationsSimultanees.every((item) => item.status === 201)
      && snapMigA.data()?.generationCompte === snapMigB.data()?.generationCompte
      && /^[a-f0-9]{64}$/.test(String(snapMigA.data()?.generationCompte || '')),
  );

  const uidSeconde = `invite-seconde-${suffixeSuppression}`;
  try { await auth.deleteUser(uidSeconde); } catch { /* premiere tentative */ }
  await auth.createUser({ uid: uidSeconde, email: `${uidSeconde}@un.local` });
  const creationSecondeUn = (await auth.getUser(uidSeconde)).metadata.creationTime;
  const tokenSecondeUn = await jetonAvecGeneration(uidSeconde, `${uidSeconde}@un.local`);
  const sessionSecondeUn = (await appel('POST', '/invite/sessions', { body: {} })).json;
  await appel('POST', '/commandes/migration-session', {
    token: tokenSecondeUn,
    body: { guestSessionId: sessionSecondeUn.guestSessionId, guestSessionSecret: sessionSecondeUn.guestSessionSecret },
  });
  const snapSecondeUn = await db.collection('sessions_invitees').doc(sessionSecondeUn.guestSessionId).get();
  const generationSecondeUn = snapSecondeUn.data()?.generationCompte;
  await auth.deleteUser(uidSeconde);
  await auth.createUser({ uid: uidSeconde, email: `${uidSeconde}@deux.local` });
  const creationSecondeDeux = (await auth.getUser(uidSeconde)).metadata.creationTime;
  const tokenSecondeDeux = await jetonAvecGeneration(uidSeconde, `${uidSeconde}@deux.local`);
  const sessionSecondeDeux = (await appel('POST', '/invite/sessions', { body: {} })).json;
  const migrationSecondeDeux = await appel('POST', '/commandes/migration-session', {
    token: tokenSecondeDeux,
    body: { guestSessionId: sessionSecondeDeux.guestSessionId, guestSessionSecret: sessionSecondeDeux.guestSessionSecret },
  });
  const snapSecondeDeux = await db.collection('sessions_invitees').doc(sessionSecondeDeux.guestSessionId).get();
  const generationSecondeDeux = snapSecondeDeux.data()?.generationCompte;
  noter(
    'deux identites successives du meme UID ont des generations differentes',
    migrationSecondeDeux.status === 201
      && generationSecondeUn !== generationSecondeDeux
      && /^[a-f0-9]{64}$/.test(String(generationSecondeUn || ''))
      && /^[a-f0-9]{64}$/.test(String(generationSecondeDeux || '')),
    `creationA=${creationSecondeUn} creationB=${creationSecondeDeux}`,
  );

  const uidAmbiguInstance = `invite-instance-ambigue-${suffixeSuppression}`;
  await auth.createUser({ uid: uidAmbiguInstance, email: `${uidAmbiguInstance}@un.local` });
  await jetonAvecGeneration(uidAmbiguInstance, `${uidAmbiguInstance}@un.local`);
  await auth.deleteUser(uidAmbiguInstance);
  await auth.createUser({ uid: uidAmbiguInstance, email: `${uidAmbiguInstance}@deux.local` });
  const creationAmbiguInstance = (await auth.getUser(uidAmbiguInstance)).metadata.creationTime;
  await db.collection('generations_actives').doc(uidAmbiguInstance).update({
    creationTime: creationAmbiguInstance,
    etat: 'active',
    claimEcrit: true,
  });
  await auth.setCustomUserClaims(uidAmbiguInstance, {});
  await attendreCreationDistincte(uidAmbiguInstance);
  const tokenAmbiguInstance = await jetonPour(uidAmbiguInstance, `${uidAmbiguInstance}@deux.local`);
  const refusAmbiguInstance = await appel('POST', '/account/generation', {
    token: tokenAmbiguInstance,
    body: {},
  });
  const generationAmbiguApres = await db.collection('generations_actives').doc(uidAmbiguInstance).get();
  const historiqueAmbigu = await db.collection('generations_identites')
    .where('uid', '==', uidAmbiguInstance)
    .get();
  const generationsAmbigu = historiqueAmbigu.docs.map((docSnap) => docSnap.data() || {});
  const ancienneAmbigu = generationsAmbigu.find((item) => item.etat === 'orpheline');
  noter(
    'une recreation sans claims Auth ne recupere jamais l ancienne generation',
    (refusAmbiguInstance.status === 200 || refusAmbiguInstance.status === 201)
      && generationAmbiguApres.data()?.etat === 'active'
      && generationAmbiguApres.data()?.generation
      && ancienneAmbigu
      && ancienneAmbigu.generation !== generationAmbiguApres.data()?.generation,
    `status=${refusAmbiguInstance.status} etat=${generationAmbiguApres.data()?.etat || ''} hist=${historiqueAmbigu.size}`,
  );

  const uidAncienneSession = `invite-ancienne-session-${suffixeSuppression}`;
  const ancienneSession = await preparerCompteASupprimer(uidAncienneSession, `ancienne-session-${suffixeSuppression}`);
  await db.collection('sessions_invitees').doc(ancienneSession.session.guestSessionId).update({
    generationCompte: FieldValue.delete(),
    ancreIdentite: FieldValue.delete(),
  });
  const suppressionAncienneSession = await appel('POST', '/account/delete', { token: ancienneSession.token, body: {} });
  const sessionAncienneSansGeneration = await db.collection('sessions_invitees').doc(ancienneSession.session.guestSessionId).get();
  noter(
    'une session ancienne sans generation reste invalidable',
    suppressionAncienneSession.status === 200
      && sessionAncienneSansGeneration.data()?.secretHash === ''
      && sessionAncienneSansGeneration.data()?.secretInvalide === true
      && sessionAncienneSansGeneration.data()?.generationCompte === undefined,
  );

  const uidMutation = `invite-mutation-${suffixeSuppression}`;
  const mutation = await preparerCompteASupprimer(uidMutation, `mutation-${suffixeSuppression}`);
  const suppressionMutation = appel('POST', '/account/delete', {
    token: mutation.token,
    body: {},
    headers: { 'x-missodora-test-pause-avant-ecriture-invalidation': '1' },
  });
  await attendreJournal(`PAUSE_AVANT_ECRITURE_INVALIDATION ${uidMutation}`);
  await db.collection('sessions_invitees').doc(mutation.session.guestSessionId).update({
    generationCompte: 'c'.repeat(64),
  });
  await suppressionMutation;
  const sessionMutation = await db.collection('sessions_invitees').doc(mutation.session.guestSessionId).get();
  noter(
    'une session modifiee entre lecture et ecriture n est pas invalidee',
    sessionMutation.data()?.secretHash === mutation.hash
      && sessionMutation.data()?.secretInvalide === undefined
      && sessionMutation.data()?.generationCompte === 'c'.repeat(64),
  );

  const uidRepriseGen = `invite-reprise-gen-${suffixeSuppression}`;
  const repriseGen = await preparerCompteASupprimer(uidRepriseGen, `reprise-gen-${suffixeSuppression}`);
  await appel('POST', '/account/delete', {
    token: repriseGen.token,
    body: {},
    headers: { 'x-missodora-test-arret-apres-auth': '1' },
  });
  const verrouRepriseAvant = await db.collection('suppressions_en_cours').doc(uidRepriseGen).get();
  const generationReprise = verrouRepriseAvant.data()?.generationCompte;
  await redemarrerSuite();
  const verrouRepriseApres = await db.collection('suppressions_en_cours').doc(uidRepriseGen).get();
  const sessionRepriseGen = await db.collection('sessions_invitees').doc(repriseGen.session.guestSessionId).get();
  noter(
    'la reprise apres crash conserve la generation initiale',
    /^[a-f0-9]{64}$/.test(String(generationReprise || ''))
      && verrouRepriseApres.data()?.generationCompte === generationReprise
      && verrouRepriseApres.data()?.etat === 'terminee'
      && sessionRepriseGen.data()?.secretHash === '',
  );

  const uidDoubleInvalidation = `invite-double-inv-${suffixeSuppression}`;
  const doubleInvalidation = await preparerCompteASupprimer(uidDoubleInvalidation, `double-inv-${suffixeSuppression}`);
  const sessionDoubleInvAvant = await db.collection('sessions_invitees').doc(doubleInvalidation.session.guestSessionId).get();
  const generationDoubleInv = sessionDoubleInvAvant.data()?.generationCompte;
  await auth.deleteUser(uidDoubleInvalidation);
  await auth.createUser({ uid: uidDoubleInvalidation, email: `${uidDoubleInvalidation}@neuf.local` });
  const tokenDoubleInvNeuf = await jetonAvecGeneration(uidDoubleInvalidation, `${uidDoubleInvalidation}@neuf.local`);
  const sessionDoubleInvNeuve = (await appel('POST', '/invite/sessions', { body: {} })).json;
  await appel('POST', '/commandes/migration-session', {
    token: tokenDoubleInvNeuf,
    body: {
      guestSessionId: sessionDoubleInvNeuve.guestSessionId,
      guestSessionSecret: sessionDoubleInvNeuve.guestSessionSecret,
    },
  });
  const hashDoubleInvNeuf = (await db.collection('sessions_invitees').doc(sessionDoubleInvNeuve.guestSessionId).get()).data()?.secretHash;
  const { creerModuleSessionsInvitees: creerModuleInvalidation } = require('./guestSessions');
  const { randomBytes, createHash, timingSafeEqual } = await import('node:crypto');
  const moduleInvalidation = creerModuleInvalidation({
    db,
    FieldValue,
    crypto: { randomBytes, createHash, timingSafeEqual },
    requireUser: (_req, _res, next) => next(),
    recalculerMontantCommande: async () => null,
    trouverProduitsIndisponibles: async () => [],
    productById: {},
    reponseProduitIndisponible: () => null,
  });
  await Promise.all([
    moduleInvalidation.invaliderSessionsCompteSupprime(uidDoubleInvalidation, generationDoubleInv),
    moduleInvalidation.invaliderSessionsCompteSupprime(uidDoubleInvalidation, generationDoubleInv),
  ]);
  const sessionDoubleInvApres = await db.collection('sessions_invitees').doc(doubleInvalidation.session.guestSessionId).get();
  const sessionDoubleInvNeuveApres = await db.collection('sessions_invitees').doc(sessionDoubleInvNeuve.guestSessionId).get();
  const factureDoubleInv = await db.collection('factures').doc(doubleInvalidation.factureId).get();
  noter(
    'deux invalidations simultanees restent idempotentes',
    sessionDoubleInvApres.data()?.secretHash === ''
      && sessionDoubleInvApres.data()?.secretInvalide === true
      && sessionDoubleInvNeuveApres.data()?.secretHash === hashDoubleInvNeuf
      && sessionDoubleInvNeuveApres.data()?.secretInvalide === undefined
      && JSON.stringify(factureDoubleInv.data()) === JSON.stringify(doubleInvalidation.facture),
  );

  const uidVerrouSansGen = `invite-verrou-sans-gen-${suffixeSuppression}`;
  const verrouSansGen = await preparerCompteASupprimer(uidVerrouSansGen, `verrou-sans-gen-${suffixeSuppression}`);
  await db.collection('sessions_invitees').doc(verrouSansGen.session.guestSessionId).update({
    generationCompte: FieldValue.delete(),
    ancreIdentite: FieldValue.delete(),
  });
  await auth.deleteUser(uidVerrouSansGen);
  await auth.createUser({ uid: uidVerrouSansGen, email: `${uidVerrouSansGen}@neuf.local` });
  const tokenSansGenNeuf = await jetonAvecGeneration(uidVerrouSansGen, `${uidVerrouSansGen}@neuf.local`);
  const sessionSansGenNeuve = (await appel('POST', '/invite/sessions', { body: {} })).json;
  await appel('POST', '/commandes/migration-session', {
    token: tokenSansGenNeuf,
    body: {
      guestSessionId: sessionSansGenNeuve.guestSessionId,
      guestSessionSecret: sessionSansGenNeuve.guestSessionSecret,
    },
  });
  const hashSansGenNeuf = (await db.collection('sessions_invitees').doc(sessionSansGenNeuve.guestSessionId).get()).data()?.secretHash;
  await auth.deleteUser(uidVerrouSansGen);
  await arreterServeur();
  await db.collection('suppressions_en_cours').doc(uidVerrouSansGen).set({
    proprietaire: 'verrou-sans-generation',
    etat: 'auth_supprime',
  });
  await db.collection('invalidations_sessions_en_attente').doc(uidVerrouSansGen).set({
    uid: uidVerrouSansGen,
    etat: 'en_attente',
  });
  await demarrerServeur();
  await attendreSante();
  const sessionSansGenAncienne = await db.collection('sessions_invitees').doc(verrouSansGen.session.guestSessionId).get();
  const sessionSansGenNeuveApres = await db.collection('sessions_invitees').doc(sessionSansGenNeuve.guestSessionId).get();
  noter(
    'un ancien verrou sans generation n efface pas la session nouvelle',
    sessionSansGenNeuveApres.data()?.secretHash === hashSansGenNeuf
      && sessionSansGenNeuveApres.data()?.secretInvalide === undefined
      && sessionSansGenAncienne.data()?.secretHash === ''
      && sessionSansGenAncienne.data()?.secretInvalide === true
      && await compteAuthPresent(uidVerrouSansGen) === false,
  );

  const uidIdentiteA = `invite-identite-a-${suffixeSuppression}`;
  await auth.createUser({ uid: uidIdentiteA, email: `${uidIdentiteA}@a.local` });
  await attendreCreationDistincte(uidIdentiteA);
  const tokenSansClaim = await jetonPour(uidIdentiteA, `${uidIdentiteA}@a.local`);
  const sessionSansClaim = (await appel('POST', '/invite/sessions', { body: {} })).json;
  await appel('POST', '/invite/commandes', {
    session: sessionSansClaim,
    body: { clientOrderKey: `sans-claim-${suffixeSuppression}`, articles: [articleValide] },
  });
  const migrationSansClaim = await appel('POST', '/commandes/migration-session', {
    token: tokenSansClaim,
    body: {
      guestSessionId: sessionSansClaim.guestSessionId,
      guestSessionSecret: sessionSansClaim.guestSessionSecret,
    },
  });
  noter(
    'un jeton sans claim ne migre pas',
    migrationSansClaim.status === 403 && migrationSansClaim.json?.error === 'CLAIM_GENERATION_ABSENT',
    `status=${migrationSansClaim.status} error=${migrationSansClaim.json?.error || ''}`,
  );

  const initA = await appel('POST', '/account/generation', { token: tokenSansClaim, body: {} });
  const tokenAClaim = await jetonPour(uidIdentiteA, `${uidIdentiteA}@a.local`);
  const claimA = decoderChargeUtile(tokenAClaim).missodoraGeneration;
  const generationASnap = await db.collection('generations_actives').doc(uidIdentiteA).get();
  noter(
    'un claim correspondant a la generation active autorise la migration',
    (initA.status === 201 || initA.status === 200)
      && claimA === generationASnap.data()?.generation
      && generationASnap.data()?.etat === 'active',
    `init=${initA.status}`,
  );
  const migrationClaimOk = await appel('POST', '/commandes/migration-session', {
    token: tokenAClaim,
    body: {
      guestSessionId: sessionSansClaim.guestSessionId,
      guestSessionSecret: sessionSansClaim.guestSessionSecret,
    },
  });
  noter('migration autorisee avec claim actif', migrationClaimOk.status === 201, `status=${migrationClaimOk.status}`);
  const commandesIdentiteA = await db.collection('commandes').where('userId', '==', uidIdentiteA).get();
  for (const docSnap of commandesIdentiteA.docs) {
    await docSnap.ref.update({ statut: 'annulée' });
  }

  const sessionClaimFaux = (await appel('POST', '/invite/sessions', { body: {} })).json;
  await appel('POST', '/invite/commandes', {
    session: sessionClaimFaux,
    body: { clientOrderKey: `claim-faux-${suffixeSuppression}`, articles: [articleValide] },
  });
  await auth.setCustomUserClaims(uidIdentiteA, { missodoraGeneration: 'ab'.repeat(32) });
  const tokenClaimFaux = await jetonPour(uidIdentiteA, `${uidIdentiteA}@a.local`);
  const migrationClaimFaux = await appel('POST', '/commandes/migration-session', {
    token: tokenClaimFaux,
    body: {
      guestSessionId: sessionClaimFaux.guestSessionId,
      guestSessionSecret: sessionClaimFaux.guestSessionSecret,
    },
  });
  noter(
    'un claim incorrect est refuse',
    migrationClaimFaux.status === 403 && migrationClaimFaux.json?.error === 'CLAIM_GENERATION_INVALIDE',
    `status=${migrationClaimFaux.status} error=${migrationClaimFaux.json?.error || ''}`,
  );
  await auth.setCustomUserClaims(uidIdentiteA, {
    missodoraGeneration: claimA,
    missodoraIncarnation: generationASnap.data()?.incarnation,
  });

  const uidConcurrent = `invite-init-conc-${suffixeSuppression}`;
  await auth.createUser({ uid: uidConcurrent, email: `${uidConcurrent}@test.local` });
  await attendreCreationDistincte(uidConcurrent);
  const tokenConcurrent = await jetonPour(uidConcurrent, `${uidConcurrent}@test.local`);
  const [initConcA, initConcB] = await Promise.all([
    appel('POST', '/account/generation', { token: tokenConcurrent, body: {} }),
    appel('POST', '/account/generation', { token: tokenConcurrent, body: {} }),
  ]);
  const generationConc = await db.collection('generations_actives').doc(uidConcurrent).get();
  const historiquesConc = await db.collection('generations_identites').where('uid', '==', uidConcurrent).get();
  noter(
    'deux initialisations simultanees ne creent qu une generation',
    [initConcA.status, initConcB.status].every((status) => status === 200 || status === 201)
      && generationConc.data()?.etat === 'active'
      && historiquesConc.size === 1,
    `A=${initConcA.status} B=${initConcB.status} hist=${historiquesConc.size}`,
  );

  const uidClaimEchec = `invite-claim-echec-${suffixeSuppression}`;
  await auth.createUser({ uid: uidClaimEchec, email: `${uidClaimEchec}@test.local` });
  await attendreCreationDistincte(uidClaimEchec);
  const tokenClaimEchec = await jetonPour(uidClaimEchec, `${uidClaimEchec}@test.local`);
  const initClaimEchec = await appel('POST', '/account/generation', {
    token: tokenClaimEchec,
    body: {},
    headers: { 'x-missodora-test-echec-claim-generation': '1' },
  });
  const generationApresEchec = await db.collection('generations_actives').doc(uidClaimEchec).get();
  const claimsApresEchec = (await auth.getUser(uidClaimEchec)).customClaims || {};
  const retryClaim = await appel('POST', '/account/generation', { token: tokenClaimEchec, body: {} });
  const generationApresRetry = await db.collection('generations_actives').doc(uidClaimEchec).get();
  const historiqueEchec = await db.collection('generations_identites').doc(generationApresEchec.data()?.generation || '_').get();
  const claimsApresRetry = (await auth.getUser(uidClaimEchec)).customClaims || {};
  noter(
    'une erreur setCustomUserClaims n autorise pas la reutilisation sans preuve Auth',
    initClaimEchec.status === 503
      && initClaimEchec.json?.code === 'CLAIM_GENERATION_INDISPONIBLE'
      && generationApresEchec.exists
      && !claimsApresEchec.missodoraGeneration
      && (retryClaim.status === 200 || retryClaim.status === 201)
      && generationApresRetry.data()?.generation !== generationApresEchec.data()?.generation
      && historiqueEchec.data()?.etat === 'orpheline'
      && claimsApresRetry.missodoraGeneration === generationApresRetry.data()?.generation,
    `echec=${initClaimEchec.status} retry=${retryClaim.status}`,
  );

  const uidAdmin = `invite-admin-claim-${suffixeSuppression}`;
  await auth.createUser({ uid: uidAdmin, email: `${uidAdmin}@test.local` });
  await auth.setCustomUserClaims(uidAdmin, { admin: true, missodoraSuppression: 'marque-admin' });
  await attendreCreationDistincte(uidAdmin);
  const tokenAdmin = await jetonPour(uidAdmin, `${uidAdmin}@test.local`);
  const initAdmin = await appel('POST', '/account/generation', { token: tokenAdmin, body: {} });
  const userAdmin = await auth.getUser(uidAdmin);
  noter(
    'les claims administrateur et de suppression sont preserves',
    (initAdmin.status === 201 || initAdmin.status === 200)
      && userAdmin.customClaims?.admin === true
      && userAdmin.customClaims?.missodoraSuppression === 'marque-admin'
      && typeof userAdmin.customClaims?.missodoraGeneration === 'string',
    `init=${initAdmin.status}`,
  );

  const ambiguVierge = await obtenirJetonAuthDateAmbigue(`invite-ambigu-vierge-${suffixeSuppression}`);
  const initAmbiguVierge = await appel('POST', '/account/generation', {
    token: ambiguVierge.token,
    body: {},
  });
  const generationAmbiguVierge = await db.collection('generations_actives').doc(ambiguVierge.uid).get();
  const claimsAmbiguVierge = (await auth.getUser(ambiguVierge.uid)).customClaims || {};
  noter(
    'un compte vierge avec auth_time egal a creationTime initialise une generation',
    initAmbiguVierge.status === 201
      && initAmbiguVierge.json?.resultat === 'initialisee'
      && initAmbiguVierge.json?.claimARenouveler === true
      && generationAmbiguVierge.data()?.etat === 'active'
      && generationAmbiguVierge.data()?.claimEcrit === true
      && (await compterHistoriqueUid(ambiguVierge.uid)) === 1
      && typeof claimsAmbiguVierge.missodoraGeneration === 'string'
      && claimsAmbiguVierge.missodoraGeneration === generationAmbiguVierge.data()?.generation,
    `status=${initAmbiguVierge.status} code=${initAmbiguVierge.json?.code || ''}`,
  );

  const ambiguConcurrent = await obtenirJetonAuthDateAmbigue(`invite-ambigu-conc-${suffixeSuppression}`);
  const [initAmbiguConcA, initAmbiguConcB] = await Promise.all([
    appel('POST', '/account/generation', { token: ambiguConcurrent.token, body: {} }),
    appel('POST', '/account/generation', { token: ambiguConcurrent.token, body: {} }),
  ]);
  const generationAmbiguConc = await db.collection('generations_actives').doc(ambiguConcurrent.uid).get();
  const historiquesAmbiguConc = await compterHistoriqueUid(ambiguConcurrent.uid);
  const statutsAmbiguConc = [initAmbiguConcA.status, initAmbiguConcB.status].sort();
  const codesAmbiguConc = [initAmbiguConcA, initAmbiguConcB].map((item) => item.json?.code || item.json?.resultat || '');
  noter(
    'deux POST ambigus concurrents ne creent qu une generation',
    statutsAmbiguConc[0] === 201
      && statutsAmbiguConc[1] === 409
      && [initAmbiguConcA, initAmbiguConcB].some((item) => (
        item.json?.code === 'COMPTE_NON_VIERGE' || item.json?.code === 'AUTH_DATE_AMBIGUE'
      ))
      && generationAmbiguConc.data()?.etat === 'active'
      && historiquesAmbiguConc === 1,
    `statuts=${statutsAmbiguConc.join('/')} codes=${codesAmbiguConc.join('/')} hist=${historiquesAmbiguConc}`,
  );

  const ambiguClaimEchec = await obtenirJetonAuthDateAmbigue(`invite-ambigu-claim-${suffixeSuppression}`);
  const initAmbiguClaimEchec = await appel('POST', '/account/generation', {
    token: ambiguClaimEchec.token,
    body: {},
    headers: { 'x-missodora-test-echec-claim-generation': '1' },
  });
  const generationAmbiguClaimEchec = await db.collection('generations_actives').doc(ambiguClaimEchec.uid).get();
  const claimsAmbiguClaimEchec = (await auth.getUser(ambiguClaimEchec.uid)).customClaims || {};
  const retryAmbiguClaim = await appel('POST', '/account/generation', {
    token: ambiguClaimEchec.token,
    body: {},
  });
  const generationAmbiguClaimRetry = await db.collection('generations_actives').doc(ambiguClaimEchec.uid).get();
  const historiqueAmbiguClaim = await db.collection('generations_identites')
    .doc(generationAmbiguClaimEchec.data()?.generation || '_')
    .get();
  noter(
    'un echec de claim sur exception vierge n orpheline pas a la seconde tentative ambigue',
    initAmbiguClaimEchec.status === 503
      && initAmbiguClaimEchec.json?.code === 'CLAIM_GENERATION_INDISPONIBLE'
      && generationAmbiguClaimEchec.exists
      && generationAmbiguClaimEchec.data()?.claimEcrit !== true
      && !claimsAmbiguClaimEchec.missodoraGeneration
      && retryAmbiguClaim.status === 409
      && retryAmbiguClaim.json?.code === 'COMPTE_NON_VIERGE'
      && generationAmbiguClaimRetry.data()?.generation === generationAmbiguClaimEchec.data()?.generation
      && historiqueAmbiguClaim.data()?.etat === 'active'
      && (await compterHistoriqueUid(ambiguClaimEchec.uid)) === 1,
    `echec=${initAmbiguClaimEchec.status} retry=${retryAmbiguClaim.status} code=${retryAmbiguClaim.json?.code || ''}`,
  );

  const ambiguActive = await obtenirJetonAuthDateAmbigue(`invite-ambigu-active-${suffixeSuppression}`);
  const poseeActive = await poserGenerationActive(ambiguActive.uid, 'active', ambiguActive.creation);
  const initAmbiguActive = await appel('POST', '/account/generation', {
    token: ambiguActive.token,
    body: {},
  });
  const generationAmbiguActive = await db.collection('generations_actives').doc(ambiguActive.uid).get();
  noter(
    'une generation active existante refuse l exception AUTH_DATE_AMBIGUE',
    initAmbiguActive.status === 409
      && initAmbiguActive.json?.code === 'COMPTE_NON_VIERGE'
      && generationAmbiguActive.data()?.generation === poseeActive.generation
      && generationAmbiguActive.data()?.etat === 'active'
      && (await compterHistoriqueUid(ambiguActive.uid)) === 1,
    `status=${initAmbiguActive.status} code=${initAmbiguActive.json?.code || ''}`,
  );

  const ambiguSupprimee = await obtenirJetonAuthDateAmbigue(`invite-ambigu-suppr-${suffixeSuppression}`);
  const poseeSupprimee = await poserGenerationActive(ambiguSupprimee.uid, 'supprimee', ambiguSupprimee.creation);
  const initAmbiguSupprimee = await appel('POST', '/account/generation', {
    token: ambiguSupprimee.token,
    body: {},
  });
  const generationAmbiguSupprimee = await db.collection('generations_actives').doc(ambiguSupprimee.uid).get();
  noter(
    'une generation supprimee refuse l exception AUTH_DATE_AMBIGUE',
    initAmbiguSupprimee.status === 409
      && initAmbiguSupprimee.json?.code === 'COMPTE_NON_VIERGE'
      && generationAmbiguSupprimee.data()?.generation === poseeSupprimee.generation
      && generationAmbiguSupprimee.data()?.etat === 'supprimee'
      && (await compterHistoriqueUid(ambiguSupprimee.uid)) === 1,
    `status=${initAmbiguSupprimee.status} code=${initAmbiguSupprimee.json?.code || ''}`,
  );

  const ambiguVerrou = await obtenirJetonAuthDateAmbigue(`invite-ambigu-verrou-${suffixeSuppression}`);
  await db.collection('suppressions_en_cours').doc(ambiguVerrou.uid).set({
    etat: 'terminee',
    authCreationTime: ambiguVerrou.creation,
    identiteRecreee: false,
  });
  const initAmbiguVerrou = await appel('POST', '/account/generation', {
    token: ambiguVerrou.token,
    body: {},
  });
  noter(
    'un verrou terminee sans archive refuse l exception AUTH_DATE_AMBIGUE',
    initAmbiguVerrou.status === 409
      && initAmbiguVerrou.json?.code === 'COMPTE_NON_VIERGE'
      && !(await db.collection('generations_actives').doc(ambiguVerrou.uid).get()).exists
      && (await compterHistoriqueUid(ambiguVerrou.uid)) === 0,
    `status=${initAmbiguVerrou.status} code=${initAmbiguVerrou.json?.code || ''}`,
  );

  const ambiguClaimGen = await obtenirJetonAuthDateAmbigue(`invite-ambigu-authgen-${suffixeSuppression}`);
  await auth.setCustomUserClaims(ambiguClaimGen.uid, { missodoraGeneration: 'cc'.repeat(32) });
  const initAmbiguClaimGen = await appel('POST', '/account/generation', {
    token: ambiguClaimGen.token,
    body: {},
  });
  noter(
    'un claim Auth de generation refuse l exception AUTH_DATE_AMBIGUE',
    initAmbiguClaimGen.status === 409
      && initAmbiguClaimGen.json?.code === 'AUTH_DATE_AMBIGUE'
      && !(await db.collection('generations_actives').doc(ambiguClaimGen.uid).get()).exists
      && (await compterHistoriqueUid(ambiguClaimGen.uid)) === 0,
    `status=${initAmbiguClaimGen.status} code=${initAmbiguClaimGen.json?.code || ''}`,
  );

  const ambiguClaimSuppr = await obtenirJetonAuthDateAmbigue(`invite-ambigu-authsup-${suffixeSuppression}`);
  await auth.setCustomUserClaims(ambiguClaimSuppr.uid, { missodoraSuppression: 'marque-test' });
  const initAmbiguClaimSuppr = await appel('POST', '/account/generation', {
    token: ambiguClaimSuppr.token,
    body: {},
  });
  noter(
    'un claim Auth missodoraSuppression refuse l exception AUTH_DATE_AMBIGUE',
    initAmbiguClaimSuppr.status === 409
      && initAmbiguClaimSuppr.json?.code === 'AUTH_DATE_AMBIGUE'
      && !(await db.collection('generations_actives').doc(ambiguClaimSuppr.uid).get()).exists
      && (await compterHistoriqueUid(ambiguClaimSuppr.uid)) === 0,
    `status=${initAmbiguClaimSuppr.status} code=${initAmbiguClaimSuppr.json?.code || ''}`,
  );

  const ambiguJwtGen = await obtenirJetonAuthDateAmbigue(`invite-ambigu-jwtgen-${suffixeSuppression}`, {
    missodoraGeneration: 'dd'.repeat(32),
    missodoraIncarnation: 'ee'.repeat(32),
  });
  await auth.setCustomUserClaims(ambiguJwtGen.uid, {});
  const chargeJwtGen = decoderChargeUtile(ambiguJwtGen.token);
  const initAmbiguJwtGen = await appel('POST', '/account/generation', {
    token: ambiguJwtGen.token,
    body: {},
  });
  noter(
    'un JWT portant une generation refuse l exception AUTH_DATE_AMBIGUE',
    typeof chargeJwtGen.missodoraGeneration === 'string'
      && initAmbiguJwtGen.status === 409
      && (initAmbiguJwtGen.json?.code === 'AUTH_DATE_AMBIGUE'
        || initAmbiguJwtGen.json?.code === 'CLAIM_GENERATION_INVALIDE')
      && !(await db.collection('generations_actives').doc(ambiguJwtGen.uid).get()).exists
      && (await compterHistoriqueUid(ambiguJwtGen.uid)) === 0,
    `status=${initAmbiguJwtGen.status} code=${initAmbiguJwtGen.json?.code || ''}`,
  );

  const ambiguJwtSuppr = await obtenirJetonAuthDateAmbigue(`invite-ambigu-jwtsup-${suffixeSuppression}`, {
    missodoraSuppression: 'marque-jwt',
  });
  await auth.setCustomUserClaims(ambiguJwtSuppr.uid, {});
  const chargeJwtSuppr = decoderChargeUtile(ambiguJwtSuppr.token);
  const initAmbiguJwtSuppr = await appel('POST', '/account/generation', {
    token: ambiguJwtSuppr.token,
    body: {},
  });
  noter(
    'un JWT portant missodoraSuppression refuse l exception AUTH_DATE_AMBIGUE',
    Boolean(chargeJwtSuppr.missodoraSuppression)
      && initAmbiguJwtSuppr.status === 409
      && initAmbiguJwtSuppr.json?.code === 'AUTH_DATE_AMBIGUE'
      && !(await db.collection('generations_actives').doc(ambiguJwtSuppr.uid).get()).exists
      && (await compterHistoriqueUid(ambiguJwtSuppr.uid)) === 0,
    `status=${initAmbiguJwtSuppr.status} code=${initAmbiguJwtSuppr.json?.code || ''}`,
  );

  const uidDateDistincte = `invite-date-distincte-${suffixeSuppression}`;
  await auth.createUser({ uid: uidDateDistincte, email: `${uidDateDistincte}@test.local` });
  await attendreCreationDistincte(uidDateDistincte);
  const tokenDateDistincte = await jetonPour(uidDateDistincte, `${uidDateDistincte}@test.local`);
  const chargeDateDistincte = decoderChargeUtile(tokenDateDistincte);
  const creationDateDistincte = (await auth.getUser(uidDateDistincte)).metadata.creationTime;
  const initDateDistincte = await appel('POST', '/account/generation', {
    token: tokenDateDistincte,
    body: {},
  });
  const generationDateDistincte = await db.collection('generations_actives').doc(uidDateDistincte).get();
  noter(
    'un compte vierge avec auth_time superieur a creationTime conserve le chemin historique',
    Number(chargeDateDistincte.auth_time) > Math.floor(Date.parse(creationDateDistincte) / 1000)
      && (initDateDistincte.status === 201 || initDateDistincte.status === 200)
      && generationDateDistincte.data()?.etat === 'active'
      && (await compterHistoriqueUid(uidDateDistincte)) === 1,
    `status=${initDateDistincte.status} auth_time=${chargeDateDistincte.auth_time}`,
  );

  const uidAnterieur = `invite-jeton-anterieur-${suffixeSuppression}`;
  await auth.createUser({ uid: uidAnterieur, email: `${uidAnterieur}@un.local` });
  const tokenAnterieur = await jetonPour(uidAnterieur, `${uidAnterieur}@un.local`);
  const creationAnterieure = (await auth.getUser(uidAnterieur)).metadata.creationTime;
  await auth.deleteUser(uidAnterieur);
  const limiteAnterieure = Date.now() + 4000;
  while (Date.now() < limiteAnterieure && new Date().toUTCString() === creationAnterieure) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await auth.createUser({ uid: uidAnterieur, email: `${uidAnterieur}@deux.local` });
  const creationRecreee = (await auth.getUser(uidAnterieur)).metadata.creationTime;
  const chargeAnterieure = decoderChargeUtile(tokenAnterieur);
  const initAnterieur = await appel('POST', '/account/generation', {
    token: tokenAnterieur,
    body: {},
  });
  noter(
    'un jeton anterieur au compte recree reste refuse',
    Number(chargeAnterieure.auth_time) < Math.floor(Date.parse(creationRecreee) / 1000)
      && initAnterieur.status === 409
      && initAnterieur.json?.code === 'JETON_ANTERIEUR_AU_COMPTE'
      && !(await db.collection('generations_actives').doc(uidAnterieur).get()).exists
      && (await compterHistoriqueUid(uidAnterieur)) === 0,
    `status=${initAnterieur.status} code=${initAnterieur.json?.code || ''}`,
  );

  const ambiguVerrouCours = await obtenirJetonAuthDateAmbigue(`invite-ambigu-verrou-cours-${suffixeSuppression}`);
  await db.collection('suppressions_en_cours').doc(ambiguVerrouCours.uid).set({
    etat: 'prete_pour_auth',
    proprietaire: 'test-concurrent',
  });
  const initAmbiguVerrouCours = await appel('POST', '/account/generation', {
    token: ambiguVerrouCours.token,
    body: {},
  });
  noter(
    'un verrou de suppression en cours n est pas contourne par l exception',
    initAmbiguVerrouCours.status === 409
      && initAmbiguVerrouCours.json?.code === 'COMPTE_NON_VIERGE'
      && !(await db.collection('generations_actives').doc(ambiguVerrouCours.uid).get()).exists
      && (await compterHistoriqueUid(ambiguVerrouCours.uid)) === 0
      && (await db.collection('suppressions_en_cours').doc(ambiguVerrouCours.uid).get()).exists,
    `status=${initAmbiguVerrouCours.status} code=${initAmbiguVerrouCours.json?.code || ''}`,
  );

  const uidRestException = `invite-rest-exception-${suffixeSuppression}`;
  await auth.createUser({ uid: uidRestException, email: `${uidRestException}@test.local` });
  await attendreCreationDistincte(uidRestException);
  const tokenRestException = await jetonPour(uidRestException, `${uidRestException}@test.local`);
  const restSansGen = await appel('POST', '/account/generation/restaurer', {
    token: tokenRestException,
    body: {},
  });
  noter(
    'la restauration sans generation ne cree toujours rien',
    restSansGen.status === 403
      && restSansGen.json?.code === 'GENERATION_ABSENTE'
      && !(await db.collection('generations_actives').doc(uidRestException).get()).exists
      && (await compterHistoriqueUid(uidRestException)) === 0,
    `status=${restSansGen.status} code=${restSansGen.json?.code || ''}`,
  );
  await appel('POST', '/account/generation', { token: tokenRestException, body: {} });
  const generationRestException = await db.collection('generations_actives').doc(uidRestException).get();
  const claimsRestException = (await auth.getUser(uidRestException)).customClaims || {};
  await auth.setCustomUserClaims(uidRestException, {});
  const tokenRestSansClaim = await jetonPour(uidRestException, `${uidRestException}@test.local`);
  await auth.setCustomUserClaims(uidRestException, claimsRestException);
  const restOk = await appel('POST', '/account/generation/restaurer', {
    token: tokenRestSansClaim,
    body: {},
  });
  const generationRestApres = await db.collection('generations_actives').doc(uidRestException).get();
  noter(
    'la restauration reussie ne cree pas de generation',
    restOk.status === 200
      && restOk.json?.resultat === 'restauree'
      && generationRestApres.data()?.generation === generationRestException.data()?.generation
      && (await compterHistoriqueUid(uidRestException)) === 1,
    `status=${restOk.status}`,
  );

  const ambiguDelete = await obtenirJetonAuthDateAmbigue(`invite-ambigu-delete-${suffixeSuppression}`);
  const deleteAmbigu = await appel('POST', '/account/delete', {
    token: ambiguDelete.token,
    body: {},
  });
  noter(
    'la suppression conserve AUTH_DATE_AMBIGUE hors exception de generation',
    deleteAmbigu.status === 401
      && deleteAmbigu.json?.code === 'AUTH_DATE_AMBIGUE'
      && !(await db.collection('generations_actives').doc(ambiguDelete.uid).get()).exists
      && !(await db.collection('suppressions_en_cours').doc(ambiguDelete.uid).get()).exists,
    `status=${deleteAmbigu.status} code=${deleteAmbigu.json?.code || ''}`,
  );

  const uidRetarde = `invite-mig-retardee-${suffixeSuppression}`;
  const compteRetarde = await preparerCompteASupprimer(uidRetarde, `mig-retardee-${suffixeSuppression}`);
  const sessionRetardee = (await appel('POST', '/invite/sessions', { body: {} })).json;
  await appel('POST', '/invite/commandes', {
    session: sessionRetardee,
    body: { clientOrderKey: `retardee-${suffixeSuppression}`, articles: [articleValide] },
  });
  const suppressionRetardee = appel('POST', '/account/delete', {
    token: compteRetarde.token,
    body: {},
    headers: { 'x-missodora-test-pause-apres-verrou': '1' },
  });
  await attendreVerrou(uidRetarde);
  const limiteGeneration = Date.now() + 4000;
  let generationPendantSuppression = await db.collection('generations_actives').doc(uidRetarde).get();
  while (Date.now() < limiteGeneration && generationPendantSuppression.data()?.etat !== 'suppression_en_cours') {
    await new Promise((resolve) => setTimeout(resolve, 50));
    generationPendantSuppression = await db.collection('generations_actives').doc(uidRetarde).get();
  }
  const migrationRetardee = await appel('POST', '/commandes/migration-session', {
    token: compteRetarde.token,
    body: {
      guestSessionId: sessionRetardee.guestSessionId,
      guestSessionSecret: sessionRetardee.guestSessionSecret,
    },
  });
  const reponseRetardee = await suppressionRetardee;
  const sessionRetardeeApres = await db.collection('sessions_invitees').doc(sessionRetardee.guestSessionId).get();
  noter(
    'une migration retardee apres suppression_en_cours est refusee',
    generationPendantSuppression.data()?.etat === 'suppression_en_cours'
      && migrationRetardee.status === 409
      && migrationRetardee.json?.error === 'GENERATION_NON_ACTIVE'
      && sessionRetardeeApres.data()?.status === 'ouverte'
      && reponseRetardee.status === 200,
    `etat=${generationPendantSuppression.data()?.etat || ''} mig=${migrationRetardee.status}/${migrationRetardee.json?.error || ''} del=${reponseRetardee.status}`,
  );

  const ancienJetonA = tokenAClaim;
  const generationAvantRecreate = claimA;
  const suppressionIdentiteA = await appel('POST', '/account/delete', { token: tokenAClaim, body: {} });
  const creationA = generationASnap.data()?.creationTime;
  const limiteRecreate = Date.now() + 4000;
  while (Date.now() < limiteRecreate && new Date().toUTCString() === creationA) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await auth.createUser({ uid: uidIdentiteA, email: `${uidIdentiteA}@b.local` });
  await attendreCreationDistincte(uidIdentiteA);
  const initAncienJeton = await appel('POST', '/account/generation', { token: ancienJetonA, body: {} });
  const migrationAncienJeton = await appel('POST', '/commandes/migration-session', {
    token: ancienJetonA,
    body: {
      guestSessionId: sessionClaimFaux.guestSessionId,
      guestSessionSecret: sessionClaimFaux.guestSessionSecret,
    },
  });
  const generationBInit = await jetonAvecGeneration(uidIdentiteA, `${uidIdentiteA}@b.local`);
  const generationB = decoderChargeUtile(generationBInit).missodoraGeneration;
  noter(
    'la suppression du compte A aboutit avant la recreation',
    suppressionIdentiteA.status === 200,
    `status=${suppressionIdentiteA.status}`,
  );
  noter(
    'un ancien jeton A ne prend pas la generation de B',
    initAncienJeton.status !== 200
      && initAncienJeton.status !== 201
      && migrationAncienJeton.status !== 200
      && migrationAncienJeton.status !== 201
      && generationB !== generationAvantRecreate
      && /^[a-f0-9]{64}$/.test(String(generationB || '')),
    `init=${initAncienJeton.status} mig=${migrationAncienJeton.status} code=${initAncienJeton.json?.code || initAncienJeton.json?.error || ''}`,
  );

  const promos = await db.collection('promo_codes').get();
  const promosReservees = promos.docs.filter((docSnap) => docSnap.data()?.reservedByUid);
  const reservationsFlash = await db.collection('flash_sale_reservations').get();
  noter('aucune reservation promotionnelle avant paiement', promosReservees.length === 0);
  noter('aucun quota flash reserve avant paiement', reservationsFlash.size === 0);

  const commandesFinCampagne = await db.collection('commandes').get();
  for (const docSnap of commandesFinCampagne.docs) {
    if (!idsCommandesAvantCampagne.has(docSnap.id)) {
      memoriserCommandeCampagne(docSnap.id);
    }
  }
  const commandesCampagne = [];
  for (const commandeId of idsCommandesCampagne) {
    const snap = await db.collection('commandes').doc(commandeId).get();
    if (!snap.exists) {
      throw new Error(`commande de campagne introuvable: ${commandeId}`);
    }
    commandesCampagne.push(snap);
  }
  const avecIntent = commandesCampagne.filter((docSnap) => docSnap.data()?.stripePaymentIntentId);
  noter(
    'aucun PaymentIntent cree avant paiement',
    idsCommandesCampagne.size > 0
      && commandesCampagne.length === idsCommandesCampagne.size
      && avecIntent.length === 0
      && commandesCampagne.every((docSnap) => !idsCommandesAvantCampagne.has(docSnap.id)),
    `inspectees=${commandesCampagne.length} avecIntent=${avecIntent.length}`,
  );

  await arreterServeur();

  const fenetreLimiteMs = 5000;
  await demarrerServeur({
    MISSODORA_LIMITE_INVITE_CREATION_MAX: '2',
    MISSODORA_LIMITE_INVITE_CREATION_FENETRE_MS: String(fenetreLimiteMs),
    MISSODORA_LIMITE_INVITE_REQUETES_MAX: '4',
    MISSODORA_LIMITE_INVITE_REQUETES_FENETRE_MS: String(fenetreLimiteMs),
    MISSODORA_LIMITE_INVITE_SECRET_MAX: '3',
    MISSODORA_LIMITE_INVITE_SECRET_FENETRE_MS: String(fenetreLimiteMs),
  });
  await attendreSante();

  const attendreFenetre = () => new Promise((resolve) => setTimeout(resolve, fenetreLimiteMs + 300));
  await appel('POST', '/invite/sessions', { body: {} });
  await attendreFenetre();

  const s1 = await appel('POST', '/invite/sessions', { body: {} });
  const s2 = await appel('POST', '/invite/sessions', { body: {} });
  const s3 = await appel('POST', '/invite/sessions', { body: {} });
  const s4 = await appel('POST', '/invite/sessions', { body: {} });
  noter(
    'seuil de creation de sessions depasse',
    s1.status === 201 && s2.status === 201 && s3.status === 429 && s3.json?.error === 'TROP_DE_REQUETES',
    `s1=${s1.status} s2=${s2.status} s3=${s3.status}`,
  );
  noter(
    'requetes de creation repetees restent refusees',
    s4.status === 429 && s4.json?.error === 'TROP_DE_REQUETES',
    `s4=${s4.status}`,
  );
  const sessionLimitee = s1.json;
  const commandeAvantFenetre = await appel('POST', '/invite/commandes', {
    session: sessionLimitee,
    body: { clientOrderKey: 'rl-1', articles: [articleValide] },
  });
  noter('autre route encore disponible tant que son propre seuil n est pas atteint', commandeAvantFenetre.status === 201);

  const lectures = [];
  for (let i = 0; i < 4; i += 1) {
    lectures.push(await appel('GET', '/invite/commandes', { session: sessionLimitee }));
  }
  noter(
    'requetes invitees repetees atteignent le seuil',
    lectures[0].status === 200 && lectures[1].status === 200 && lectures[2].status === 200 && lectures[3].status === 429,
    `statuses=${lectures.map((item) => item.status).join('/')}`,
  );

  await attendreFenetre();
  const sApresFenetre = await appel('POST', '/invite/sessions', { body: {} });
  noter('fenetre de limitation de creation expiree', sApresFenetre.status === 201, `status=${sApresFenetre.status}`);

  const secretsInvalides = [];
  for (let i = 0; i < 3; i += 1) {
    secretsInvalides.push(await appel('POST', '/invite/commandes', {
      session: { guestSessionId: sessionLimitee.guestSessionId, guestSessionSecret: '22'.repeat(32) },
      body: { clientOrderKey: `bad-${i}`, articles: [articleValide] },
    }));
  }
  const lectureApresSecrets = await appel('GET', '/invite/commandes', { session: sessionLimitee });
  noter(
    'limite de tentatives de secret invalide',
    secretsInvalides.every((item) => item.status === 401) && lectureApresSecrets.status === 429,
    `invalides=${secretsInvalides.map((item) => item.status).join('/')} lecture=${lectureApresSecrets.status}`,
  );

  await attendreFenetre();
  const sessionAutre = await appel('POST', '/invite/sessions', { body: {} });
  const commandeAutre = await appel('POST', '/invite/commandes', {
    session: sessionAutre.json,
    body: { clientOrderKey: 'apres-rl', articles: [articleValide] },
  });
  noter(
    'autre session utilisable apres expiration des fenetres',
    sessionAutre.status === 201 && commandeAutre.status === 201,
    `session=${sessionAutre.status} commande=${commandeAutre.status}`,
  );

  console.log(`RESULTAT ${resultats.filter((item) => item.ok).length}/${resultats.length}`);
} catch (error) {
  console.error('ECHEC TEST', error.message);
  process.exitCode = 1;
} finally {
  await arreterSecondServeur();
  await arreterServeur();
}
