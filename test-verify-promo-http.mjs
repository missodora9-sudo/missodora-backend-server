// Tests HTTP publics de POST /verify-promo (routes/verifyPromo.js).
// Emulateurs locaux demo-no-project uniquement.
//
// Garde-fous de securite :
// - Refus si MISSODORA_ENV n'est pas test, si le projet n'est pas demo-no-project,
//   si Firestore/Auth ne pointent pas vers 127.0.0.1:8180 / 127.0.0.1:9199,
//   si GOOGLE_APPLICATION_CREDENTIALS est present, ou si la cle Stripe n'est
//   pas une sk_test_ (sk_live_ refusee).
// - Documents Firestore crees et supprimes uniquement si testRunId correspond
//   exactement a l'execution courante.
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
const port = '10008';
const COLLECTION_PROMOS = 'promo_codes';

const MSG_MANQUANT = 'Code promo manquant';
const MSG_INVALIDE = 'Code promo invalide';
const MSG_INDISPONIBLE = 'Ce code promo n’est plus disponible';
const MSG_EXPIRE = 'Code promo expiré';
const MSG_REDUCTION = 'Réduction du code promo invalide';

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
let journal = [];
let testRunId = null;
let nettoyageOk = false;
const detailsNettoyage = [];
const docsCrees = [];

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

async function appelVerifyPromo(body) {
  const response = await fetch(`http://127.0.0.1:${port}/verify-promo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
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

function refuserHorsPerimetre(reponse, nom) {
  if (reponse.status === 500 || reponse.status === 503) {
    throw new Error(
      `${nom} : HTTP ${reponse.status} hors perimetre (erreur serveur/Firestore, non testee)`
    );
  }
}

function assertReponsePromo(reponse, attendu, nom) {
  refuserHorsPerimetre(reponse, nom);
  assert.equal(reponse.status, attendu.status, `HTTP ${reponse.status}`);
  assert.equal(reponse.json?.valid, attendu.valid);
  assert.equal(reponse.json?.reduction, attendu.reduction);
  assert.equal(reponse.json?.message, attendu.message);
  return `HTTP ${reponse.status}`;
}

function codePour(etiquette) {
  const code = `VP${testRunId.slice(-12)}${etiquette}`.toUpperCase();
  if (code.length < 3 || code.length > 30) {
    throw new Error(`code promo temporaire hors limites : ${code}`);
  }
  return code;
}

async function creerDocumentPromo(code, champs) {
  const ref = db.collection(COLLECTION_PROMOS).doc(code);
  const avant = await ref.get();
  if (avant.exists) {
    throw new Error(`le document ${COLLECTION_PROMOS}/${code} existe deja`);
  }
  const data = {
    code,
    testRunId,
    isActive: true,
    status: 'active',
    reduction: 15,
    expiresAt: null,
    usedAt: null,
    usedByUid: null,
    reservedByUid: null,
    ...champs,
  };
  await ref.set(data);
  docsCrees.push(code);

  const apres = await ref.get();
  assert.equal(apres.exists, true, `document ${code} absent apres creation`);
  const lu = apres.data();
  assert.equal(lu.testRunId, testRunId);
  assert.equal(lu.code, code);
  assert.equal(lu.isActive, data.isActive);
  assert.equal(lu.status, data.status);
  assert.equal(lu.reduction, data.reduction);
  assert.equal(lu.usedByUid ?? null, data.usedByUid ?? null);
  assert.equal(lu.reservedByUid ?? null, data.reservedByUid ?? null);
  return lu;
}

async function verifierDocumentsCrees() {
  if (docsCrees.length === 0) return;
  const refs = docsCrees.map((code) => db.collection(COLLECTION_PROMOS).doc(code));
  const snaps = await db.getAll(...refs);
  const absents = [];
  const mauvaisMarqueur = [];
  for (const snap of snaps) {
    if (!snap.exists) {
      absents.push(snap.id);
      continue;
    }
    if (snap.data()?.testRunId !== testRunId) {
      mauvaisMarqueur.push(snap.id);
    }
  }
  if (absents.length || mauvaisMarqueur.length) {
    throw new Error(
      [
        absents.length ? `absents : ${absents.join(', ')}` : '',
        mauvaisMarqueur.length ? `testRunId incorrect : ${mauvaisMarqueur.join(', ')}` : '',
      ].filter(Boolean).join(' | ')
    );
  }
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

try {
  await verifierEmulateurs();
  if (await portOccupe()) arret(`le port ${port} est deja occupe.`);

  const { initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  initializeApp({ projectId: 'demo-no-project' });
  db = getFirestore();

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

  const suffixe = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
  testRunId = suffixe;

  const codeInactif = codePour('INA');
  const codeUsed = codePour('USD');
  const codeReserved = codePour('RSV');
  const codeUsedAt = codePour('UAT');
  const codeUsedBy = codePour('UBU');
  const codeReservedBy = codePour('RBU');
  const codeExpire = codePour('EXP');
  const codeDateInvalide = codePour('INV');
  const codeReductionZero = codePour('RZ');
  const codeReductionCent = codePour('RC');
  const codeReductionTexte = codePour('RT');
  const codeValide = codePour('OK');
  const codeInexistant = codePour('ABS');

  await creerDocumentPromo(codeInactif, { isActive: false, reduction: 20 });
  await creerDocumentPromo(codeUsed, { status: 'used', reduction: 20 });
  await creerDocumentPromo(codeReserved, { status: 'reserved', reduction: 20 });
  await creerDocumentPromo(codeUsedAt, {
    usedAt: new Date('2026-01-15T10:00:00.000Z'),
    reduction: 20,
  });
  await creerDocumentPromo(codeUsedBy, { usedByUid: 'uid-test-used', reduction: 20 });
  await creerDocumentPromo(codeReservedBy, {
    reservedByUid: 'uid-test-reserved',
    reduction: 20,
  });
  await creerDocumentPromo(codeExpire, {
    expiresAt: new Date('2020-01-01T00:00:00.000Z'),
    reduction: 20,
  });
  await creerDocumentPromo(codeDateInvalide, {
    expiresAt: 'not-a-date',
    reduction: 20,
  });
  await creerDocumentPromo(codeReductionZero, { reduction: 0 });
  await creerDocumentPromo(codeReductionCent, { reduction: 100 });
  await creerDocumentPromo(codeReductionTexte, { reduction: 'abc' });
  await creerDocumentPromo(codeValide, { reduction: 15 });

  const snapInexistant = await db.collection(COLLECTION_PROMOS).doc(codeInexistant).get();
  if (snapInexistant.exists) {
    throw new Error(`le code inexistant temporaire existe deja : ${codeInexistant}`);
  }

  await verifierDocumentsCrees();

  await verifierAsync('1. code absent', async () => {
    const reponse = await appelVerifyPromo({});
    return assertReponsePromo(reponse, {
      status: 400,
      valid: false,
      reduction: 0,
      message: MSG_MANQUANT,
    }, 'code absent');
  });

  await verifierAsync('2. code null', async () => {
    const reponse = await appelVerifyPromo({ code: null });
    return assertReponsePromo(reponse, {
      status: 400,
      valid: false,
      reduction: 0,
      message: MSG_MANQUANT,
    }, 'code null');
  });

  await verifierAsync('3. code numerique', async () => {
    const reponse = await appelVerifyPromo({ code: 12345 });
    return assertReponsePromo(reponse, {
      status: 400,
      valid: false,
      reduction: 0,
      message: MSG_MANQUANT,
    }, 'code numerique');
  });

  await verifierAsync('4. code vide', async () => {
    const reponse = await appelVerifyPromo({ code: '' });
    return assertReponsePromo(reponse, {
      status: 400,
      valid: false,
      reduction: 0,
      message: MSG_MANQUANT,
    }, 'code vide');
  });

  await verifierAsync('5. code espaces', async () => {
    const reponse = await appelVerifyPromo({ code: '   ' });
    return assertReponsePromo(reponse, {
      status: 400,
      valid: false,
      reduction: 0,
      message: MSG_MANQUANT,
    }, 'code espaces');
  });

  await verifierAsync('6. code inexistant', async () => {
    const reponse = await appelVerifyPromo({ code: codeInexistant });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_INVALIDE,
    }, 'code inexistant');
  });

  await verifierAsync('7. promotion isActive false', async () => {
    const reponse = await appelVerifyPromo({ code: codeInactif });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_INDISPONIBLE,
    }, 'isActive false');
  });

  await verifierAsync("8. promotion status used", async () => {
    const reponse = await appelVerifyPromo({ code: codeUsed });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_INDISPONIBLE,
    }, 'status used');
  });

  await verifierAsync('9. promotion status reserved', async () => {
    const reponse = await appelVerifyPromo({ code: codeReserved });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_INDISPONIBLE,
    }, 'status reserved');
  });

  await verifierAsync('10. promotion usedAt', async () => {
    const reponse = await appelVerifyPromo({ code: codeUsedAt });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_INDISPONIBLE,
    }, 'usedAt');
  });

  await verifierAsync('11. promotion usedByUid', async () => {
    const reponse = await appelVerifyPromo({ code: codeUsedBy });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_INDISPONIBLE,
    }, 'usedByUid');
  });

  await verifierAsync('12. promotion reservedByUid', async () => {
    const reponse = await appelVerifyPromo({ code: codeReservedBy });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_INDISPONIBLE,
    }, 'reservedByUid');
  });

  await verifierAsync('13. promotion expiree', async () => {
    const reponse = await appelVerifyPromo({ code: codeExpire });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_EXPIRE,
    }, 'promotion expiree');
  });

  await verifierAsync('14. promotion date invalide', async () => {
    const reponse = await appelVerifyPromo({ code: codeDateInvalide });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_EXPIRE,
    }, 'date invalide');
  });

  await verifierAsync('15. reduction 0', async () => {
    const reponse = await appelVerifyPromo({ code: codeReductionZero });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_REDUCTION,
    }, 'reduction 0');
  });

  await verifierAsync('16. reduction 100', async () => {
    const reponse = await appelVerifyPromo({ code: codeReductionCent });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_REDUCTION,
    }, 'reduction 100');
  });

  await verifierAsync('17. reduction non numerique', async () => {
    const reponse = await appelVerifyPromo({ code: codeReductionTexte });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: false,
      reduction: 0,
      message: MSG_REDUCTION,
    }, 'reduction non numerique');
  });

  await verifierAsync('18. promotion active reduction 15', async () => {
    const reponse = await appelVerifyPromo({ code: codeValide });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: true,
      reduction: 15,
      message: 'Code promo valide : 15% de réduction !',
    }, 'promotion active');
  });

  await verifierAsync('19. meme promotion espaces et minuscules', async () => {
    const reponse = await appelVerifyPromo({ code: `  ${codeValide.toLowerCase()}  ` });
    return assertReponsePromo(reponse, {
      status: 200,
      valid: true,
      reduction: 15,
      message: 'Code promo valide : 15% de réduction !',
    }, 'espaces et minuscules');
  });

  if (resultats.some((item) => !item.ok)) {
    afficherJournauxServeur();
  }
} catch (error) {
  if (!resultats.some((item) => item.nom === error.message && !item.ok)) {
    console.error(error);
  }
  afficherJournauxServeur();
  process.exitCode = 1;
} finally {
  const okPromos = await etapeNettoyage('promotions temporaires (testRunId courant)', async () => {
    if (!db || !testRunId) return;
    const snapshot = await db
      .collection(COLLECTION_PROMOS)
      .where('testRunId', '==', testRunId)
      .get();

    const ids = new Set([
      ...docsCrees,
      ...snapshot.docs.map((docSnap) => docSnap.id),
    ]);

    for (const id of ids) {
      const snap = await db.collection(COLLECTION_PROMOS).doc(id).get();
      if (!snap.exists) continue;
      const marqueur = snap.data()?.testRunId;
      if (marqueur !== testRunId) {
        throw new Error(
          `refus de supprimer ${COLLECTION_PROMOS}/${id} (testRunId=${marqueur || '(absent)'})`
        );
      }
      await snap.ref.delete();
    }

    const restantsSuivis = [];
    for (const id of ids) {
      const snap = await db.collection(COLLECTION_PROMOS).doc(id).get();
      if (!snap.exists) continue;
      if (snap.data()?.testRunId === testRunId) {
        restantsSuivis.push(id);
        continue;
      }
      throw new Error(
        `document ${id} encore present avec un autre testRunId=${snap.data()?.testRunId}`
      );
    }

    const restantsMarqueur = await db
      .collection(COLLECTION_PROMOS)
      .where('testRunId', '==', testRunId)
      .get();
    if (restantsSuivis.length || !restantsMarqueur.empty) {
      const idsRestants = [
        ...restantsSuivis,
        ...restantsMarqueur.docs.map((docSnap) => docSnap.id),
      ];
      throw new Error(`encore presents : ${[...new Set(idsRestants)].join(', ')}`);
    }
  });

  const okServeur = await etapeNettoyage('arret du backend local', async () => {
    await arreterServeur(enfant);
  });

  nettoyageOk = okPromos && okServeur;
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
