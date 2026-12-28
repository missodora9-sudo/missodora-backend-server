// Tests HTTP authentifies des routes admin produits et promos.
// Emulateurs locaux demo-no-project uniquement.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.METADATA_SERVER_DETECTION = 'none';
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const dossier = path.dirname(fileURLToPath(import.meta.url));
const port = '10000';
const collectionDisponibilite = 'product_availability';
const produitCible = '101';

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
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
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
let uidClient = null;
let codePromo = null;
let promoANettoyer = false;
let disponibiliteInitiale = undefined;
let nettoyageOk = false;
const detailsNettoyage = [];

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
    const debut = Date.now();
    const timer = setInterval(async () => {
      if (processus.exitCode !== null) {
        clearInterval(timer);
        reject(new Error('le serveur s est arrete'));
        return;
      }
      try {
        const sante = await lireTexte(`http://127.0.0.1:${port}/health`);
        if (sante.status === 200) {
          clearInterval(timer);
          resolve();
        }
      } catch (_) {
        if (Date.now() - debut > 20000) {
          clearInterval(timer);
          reject(new Error('sante HTTP indisponible'));
        }
      }
    }, 200);
  });
}

function arreterServeur(processus) {
  if (!processus || processus.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { processus.kill(); } catch (_) { /* deja arrete */ }
      resolve();
    }, 5000);
    processus.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    processus.kill();
  });
}

async function jetonPour(uid, email, admin) {
  await auth.createUser({ uid, email });
  if (admin) {
    await auth.setCustomUserClaims(uid, { admin: true });
    const verifie = await auth.getUser(uid);
    if (verifie.customClaims?.admin !== true) {
      throw new Error(`claim admin absent pour ${uid}`);
    }
  }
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
  return corps.idToken;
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
  try {
    await auth.deleteUser(uid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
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
  uidClient = `cli${suffixe}`;
  codePromo = `TEST_ADMIN_${suffixe.toUpperCase()}`;
  if (codePromo.length < 3 || codePromo.length > 30) {
    throw new Error(`code promo temporaire hors limites : ${codePromo}`);
  }

  const tokenAdmin = await jetonPour(uidAdmin, `${uidAdmin}@test.local`, true);
  const tokenClient = await jetonPour(uidClient, `${uidClient}@test.local`, false);

  const refDisponibilite = db.collection(collectionDisponibilite).doc(produitCible);
  const snapDisponibilite = await refDisponibilite.get();
  disponibiliteInitiale = {
    existe: snapDisponibilite.exists,
    data: snapDisponibilite.exists ? snapDisponibilite.data() : null,
  };

  const snapPromo = await db.collection('promo_codes').doc(codePromo).get();
  if (snapPromo.exists) {
    throw new Error(`le code promo temporaire existe deja : ${codePromo}`);
  }
  promoANettoyer = true;

  const sansTokenProduits = await appel('GET', '/admin/products');
  noter(
    'GET /admin/products sans token',
    sansTokenProduits.status === 401,
    `HTTP ${sansTokenProduits.status}`
  );

  const sansTokenPromos = await appel('GET', '/admin/promos');
  noter(
    'GET /admin/promos sans token',
    sansTokenPromos.status === 401,
    `HTTP ${sansTokenPromos.status}`
  );

  const clientProduits = await appel('GET', '/admin/products', { token: tokenClient });
  noter(
    'GET /admin/products non administrateur',
    clientProduits.status === 403,
    `HTTP ${clientProduits.status}`
  );

  const clientPromos = await appel('GET', '/admin/promos', { token: tokenClient });
  noter(
    'GET /admin/promos non administrateur',
    clientPromos.status === 403,
    `HTTP ${clientPromos.status}`
  );

  const listeProduits = await appel('GET', '/admin/products', { token: tokenAdmin });
  const produits = listeProduits.json?.products;
  noter(
    'GET /admin/products',
    listeProduits.status === 200
      && Array.isArray(produits)
      && produits.some((item) => String(item?.productId) === produitCible),
    `HTTP ${listeProduits.status}`
  );

  const disponibleActuel = disponibiliteInitiale.existe
    ? disponibiliteInitiale.data?.disponible === true
    : true;
  const disponibleCible = !disponibleActuel;

  const dispoPubliqueInitiale = await appel('GET', '/products/availability');
  const produitsPublicsInitiaux = dispoPubliqueInitiale.json?.products;
  const produitPublicInitial = Array.isArray(produitsPublicsInitiaux)
    ? produitsPublicsInitiaux.find((item) => String(item?.productId) === produitCible)
    : null;
  noter(
    'GET /products/availability sans token',
    dispoPubliqueInitiale.status === 200
      && Array.isArray(produitsPublicsInitiaux)
      && produitPublicInitial?.disponible === disponibleActuel,
    `HTTP ${dispoPubliqueInitiale.status}`
  );

  const dispo = await appel('POST', `/admin/products/${produitCible}/availability`, {
    token: tokenAdmin,
    body: { disponible: disponibleCible },
  });
  const enregistre = await refDisponibilite.get();
  noter(
    `POST /admin/products/${produitCible}/availability`,
    dispo.status === 200
      && dispo.json?.productId === produitCible
      && typeof dispo.json?.nom === 'string'
      && dispo.json.nom.length > 0
      && dispo.json?.disponible === disponibleCible
      && enregistre.exists
      && enregistre.data()?.productId === produitCible
      && enregistre.data()?.disponible === disponibleCible,
    `HTTP ${dispo.status}`
  );

  const dispoPubliqueMaj = await appel('GET', '/products/availability');
  const produitsPublicsMaj = dispoPubliqueMaj.json?.products;
  const produitPublicMaj = Array.isArray(produitsPublicsMaj)
    ? produitsPublicsMaj.find((item) => String(item?.productId) === produitCible)
    : null;
  noter(
    'GET /products/availability après mise à jour',
    dispoPubliqueMaj.status === 200
      && Array.isArray(produitsPublicsMaj)
      && produitPublicMaj?.disponible === disponibleCible,
    `HTTP ${dispoPubliqueMaj.status}`
  );

  const listePromos = await appel('GET', '/admin/promos', { token: tokenAdmin });
  noter(
    'GET /admin/promos',
    listePromos.status === 200
      && listePromos.json?.success === true
      && Array.isArray(listePromos.json?.promos),
    `HTTP ${listePromos.status}`
  );

  const creation = await appel('POST', '/admin/promos', {
    token: tokenAdmin,
    body: { code: codePromo, reduction: 10 },
  });
  const promoCreee = await db.collection('promo_codes').doc(codePromo).get();
  noter(
    'POST /admin/promos',
    creation.status === 201
      && creation.json?.success === true
      && creation.json?.code === codePromo
      && creation.json?.reduction === 10
      && promoCreee.exists
      && promoCreee.data()?.code === codePromo
      && promoCreee.data()?.reduction === 10
      && promoCreee.data()?.isActive === true
      && promoCreee.data()?.status === 'active',
    `HTTP ${creation.status}`
  );

  const desactivation = await appel('POST', `/admin/promos/${codePromo}/disable`, {
    token: tokenAdmin,
  });
  const promoDesactivee = await db.collection('promo_codes').doc(codePromo).get();
  noter(
    `POST /admin/promos/${codePromo}/disable`,
    desactivation.status === 200
      && desactivation.json?.success === true
      && promoDesactivee.exists
      && promoDesactivee.data()?.isActive === false
      && promoDesactivee.data()?.status === 'disabled',
    `HTTP ${desactivation.status}`
  );

  const suppression = await appel('DELETE', `/admin/promos/${codePromo}`, {
    token: tokenAdmin,
  });
  const promoSupprimee = await db.collection('promo_codes').doc(codePromo).get();
  noter(
    `DELETE /admin/promos/${codePromo}`,
    suppression.status === 200
      && suppression.json?.success === true
      && suppression.json?.deleted === true
      && promoSupprimee.exists === false,
    `HTTP ${suppression.status}`
  );
} catch (error) {
  if (!resultats.some((item) => item.nom === error.message && !item.ok)) {
    console.error(error);
  }
  const extrait = journal.join('').replace(/sk_[A-Za-z0-9_]+/g, 'sk_[masque]');
  if (extrait.trim()) console.error(extrait.slice(-2500));
  process.exitCode = 1;
} finally {
  const okDisponibilite = await etapeNettoyage('disponibilite produit 101', async () => {
    if (!db || disponibiliteInitiale === undefined) return;
    const ref = db.collection(collectionDisponibilite).doc(produitCible);
    if (disponibiliteInitiale.existe) {
      await ref.set(disponibiliteInitiale.data);
    } else {
      await ref.delete();
    }
  });

  const okPromo = await etapeNettoyage('promotion temporaire', async () => {
    if (!db || !promoANettoyer || !codePromo) return;
    const refPromo = db.collection('promo_codes').doc(codePromo);
    const actuel = await refPromo.get();
    if (!actuel.exists) return;
    const proprietaire = actuel.data()?.createdBy;
    if (proprietaire === uidAdmin) {
      await refPromo.delete();
      return;
    }
    throw new Error(
      `document present mais createdBy=${proprietaire || '(absent)'} (uidAdmin=${uidAdmin})`
    );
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
    await supprimerUtilisateur(uidAdmin);
    await supprimerUtilisateur(uidClient);
  });

  const okServeur = await etapeNettoyage('arret du backend local', async () => {
    await arreterServeur(enfant);
  });

  nettoyageOk = okDisponibilite && okPromo && okJournaux && okUtilisateurs && okServeur;
  const reussis = resultats.filter((item) => item.ok).length;
  const echecs = resultats.filter((item) => !item.ok).length;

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
