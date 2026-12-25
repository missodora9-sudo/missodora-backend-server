// Test HTTP du middleware de generation active.
// Emulateurs locaux demo-no-project uniquement.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dossier = path.dirname(fileURLToPath(import.meta.url));
const PORT = '10005';
const BASE = `http://127.0.0.1:${PORT}`;
const PROJET = 'demo-no-project';

function arret(message) {
  throw new Error(message);
}

process.env.MISSODORA_ENV = 'test';
process.env.MISSODORA_STRIPE_SIMULE = 'emulator';
process.env.GCLOUD_PROJECT = PROJET;
process.env.GOOGLE_CLOUD_PROJECT = PROJET;
process.env.FIREBASE_PROJECT_ID = PROJET;
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8180';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9199';
process.env.PORT = PORT;
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_local_emulator';
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const resultats = [];
let enfant = null;
let journal = '';
let auth;
let db;

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok });
  console.log(`${ok ? 'OK' : 'ECHEC'} ${nom} ${detail}`);
  if (!ok) throw new Error(nom);
}

async function portOccupe() {
  return new Promise((resolve, reject) => {
    const serveur = net.createServer();
    serveur.once('error', (e) => e.code === 'EADDRINUSE' ? resolve(true) : reject(e));
    serveur.listen(Number(PORT), '127.0.0.1', () => serveur.close(() => resolve(false)));
  });
}

async function attendreServeur() {
  const debut = Date.now();
  while (Date.now() - debut < 20000) {
    if (enfant.exitCode !== null || enfant.signalCode !== null) {
      arret(`Serveur de test arrêté prématurément : ${journal.slice(-1500)}`);
    }
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok && journal.includes(`Server running on port ${PORT}`)) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  arret(`Serveur de test non disponible : ${journal.slice(-1500)}`);
}

async function creerCas(nom, options = {}) {
  const uid = `middleware-${Date.now()}-${nom}`;
  const email = `${uid}@test.local`;
  await auth.createUser({ uid, email });

  const utilisateur = await auth.getUser(uid);
  const generation = 'a'.repeat(64);
  const incarnationAuth = 'b'.repeat(64);
  const incarnationActive = options.incarnationActive || incarnationAuth;

  const claimsAuth = options.claimsAuth === undefined
    ? { missodoraGeneration: generation, missodoraIncarnation: incarnationAuth }
    : options.claimsAuth;

  await auth.setCustomUserClaims(uid, claimsAuth);

  if (options.sansDocument !== true) {
    await db.collection('generations_actives').doc(uid).set({
      uid,
      generation,
      incarnation: incarnationActive,
      etat: options.etat || 'active',
      creationTime: options.creationTime || utilisateur.metadata.creationTime,
      claimEcrit: options.claimEcrit !== false,
    });
  }

  const claimsJeton = options.claimsJeton === undefined
    ? claimsAuth
    : options.claimsJeton;

  const customToken = await auth.createCustomToken(uid, claimsJeton);
  const connexion = await fetch(
    `http://127.0.0.1:9199/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${PROJET}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    },
  );
  const corps = await connexion.json();
  if (!connexion.ok || !corps.idToken) {
    arret(`Impossible d'obtenir le jeton pour ${nom}: ${JSON.stringify(corps)}`);
  }
  return corps.idToken;
}

async function tester(nom, options, statutAttendu, erreurAttendue) {
  const token = await creerCas(nom, options);
  const response = await fetch(`${BASE}/profile/email-verification/confirm`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ code: 'x' }),
  });
  const texte = await response.text();
  let json;
  try { json = JSON.parse(texte); } catch { json = {}; }

  const ok = response.status === statutAttendu
    && (!erreurAttendue || json.error === erreurAttendue);

  noter(nom, ok, `HTTP ${response.status}, erreur=${json.error || 'aucune'}`);
}

async function arreterServeur() {
  if (!enfant || enfant.exitCode !== null || enfant.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      enfant.kill();
      resolve();
    }, 8000);
    enfant.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    enfant.kill();
  });
  enfant = null;
}

try {
  if (await portOccupe()) arret(`Le port ${PORT} est déjà occupé.`);
  const firestore = await fetch('http://127.0.0.1:8180/');
  const authEmulator = await fetch('http://127.0.0.1:9199/');
  const firestoreTexte = await firestore.text();
  const authTexte = await authEmulator.text();
  if (firestore.status !== 200 || !firestoreTexte.includes('Ok')) {
    arret('Firestore Emulator non confirmé sur 8180.');
  }
  if (authEmulator.status !== 200 || !authTexte.includes('authEmulator')) {
    arret('Auth Emulator non confirmé sur 9199.');
  }

  const { initializeApp } = await import('firebase-admin/app');
  const { getAuth } = await import('firebase-admin/auth');
  const { getFirestore } = await import('firebase-admin/firestore');

  const app = initializeApp({ projectId: PROJET });
  auth = getAuth(app);
  db = getFirestore(app);

  enfant = spawn(process.execPath, ['server.js'], {
    cwd: dossier,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  enfant.stdout.on('data', (x) => { journal += String(x); });
  enfant.stderr.on('data', (x) => { journal += String(x); });
  await attendreServeur();

  await tester('Identité valide : middleware franchi', {}, 400,
    'Veuillez saisir un code à 6 chiffres.');

  await tester('Claims absents', {
    claimsAuth: {},
    claimsJeton: {},
  }, 403, 'PREUVE_GENERATION_ABSENTE_OU_INVALIDE');

  await tester('Claims Auth differents du jeton', {
    claimsAuth: {
      missodoraGeneration: 'a'.repeat(64),
      missodoraIncarnation: 'c'.repeat(64),
    },
    claimsJeton: {
      missodoraGeneration: 'a'.repeat(64),
      missodoraIncarnation: 'b'.repeat(64),
    },
  }, 403, 'IDENTITE_GENERATION_INCOHERENTE');

  await tester('Incarnation différente dans Firestore', {
    incarnationActive: 'c'.repeat(64),
  }, 403, 'IDENTITE_GENERATION_INCOHERENTE');

  await tester('Génération en suppression', {
    etat: 'suppression_en_cours',
  }, 403, 'GENERATION_NON_ACTIVE');

  await tester('Claim non confirmé', {
    claimEcrit: false,
  }, 403, 'CLAIM_GENERATION_NON_CONFIRME');

  await tester('CreationTime incohérent', {
    creationTime: '2000-01-01T00:00:00.000Z',
  }, 403, 'CREATION_TIME_INCOHERENT');

  await tester('Compte marqué en suppression', {
    claimsAuth: {
      missodoraGeneration: 'a'.repeat(64),
      missodoraIncarnation: 'b'.repeat(64),
      missodoraSuppression: true,
    },
  }, 403, 'COMPTE_EN_SUPPRESSION');

  await tester('Document de génération absent', {
    sansDocument: true,
  }, 403, 'GENERATION_ABSENTE');

  console.log(`RESULTAT ${resultats.filter((x) => x.ok).length}/${resultats.length}`);
} catch (error) {
  console.error('ECHEC TEST:', error.message);
  process.exitCode = 1;
} finally {
  await arreterServeur();
}