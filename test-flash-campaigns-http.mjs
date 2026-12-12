// Tests HTTP des routes admin de campagnes flash.
// Emulateurs locaux demo-no-project uniquement.

import { spawn } from 'node:child_process';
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

if (process.env.MISSODORA_ENV !== 'test') {
  arret('MISSODORA_ENV doit valoir test.');
}
if (projets.length === 0 || projets.some((id) => id !== 'demo-no-project')) {
  arret('le projet doit etre demo-no-project.');
}
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080') {
  arret(`Firestore Emulator inattendu : ${process.env.FIRESTORE_EMULATOR_HOST || '(absent)'}`);
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9099') {
  arret(`Auth Emulator inattendu : ${process.env.FIREBASE_AUTH_EMULATOR_HOST || '(absent)'}`);
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
}
if (!String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_')) {
  arret('la cle Stripe factice sk_test_ est absente.');
}
if (String(process.env.STRIPE_SECRET_KEY).startsWith('sk_live_')) {
  arret('une cle Stripe live est refusee.');
}

const port = String(process.env.PORT || '');
if (!/^\d+$/.test(port) || port === '0') {
  arret('port HTTP absent.');
}

const leurreVente = {
  marqueur: 'projection-intouchable',
  stockLeft: 7,
  produitsDetail: [{ productId: '101' }],
};
const leurreProduit = {
  stock: 100,
  stockInfini: true,
};

const resultats = [];

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? 'OK  ' : 'ECHEC'} ${nom}${detail ? ` — ${detail}` : ''}`);
  if (!ok) {
    throw new Error(nom);
  }
}

async function lireTexte(url) {
  const response = await fetch(url);
  return { status: response.status, texte: await response.text() };
}

async function verifierEmulateurs() {
  let firestore;
  let auth;
  try {
    firestore = await lireTexte('http://127.0.0.1:8080/');
    auth = await lireTexte('http://127.0.0.1:9099/');
  } catch (error) {
    arret(`emulateurs injoignables : ${error.message}`);
  }

  if (firestore.status !== 200 || !firestore.texte.includes('Ok')) {
    arret('le port 8080 ne repond pas comme l emulateur Firestore.');
  }
  if (auth.status !== 200 || !auth.texte.includes('authEmulator')) {
    arret('le port 9099 ne repond pas comme l emulateur Auth.');
  }
}

async function jetonPour(auth, uid, email, admin) {
  await auth.createUser({ uid, email });
  if (admin) {
    await auth.setCustomUserClaims(uid, { admin: true });
  }
  const jetonPersonnalise = await auth.createCustomToken(uid);
  const response = await fetch(
    'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-no-project',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: jetonPersonnalise,
        returnSecureToken: true,
      }),
    }
  );
  const corps = await response.json();
  if (!response.ok || !corps.idToken) {
    arret(`jeton Auth Emulator refuse pour ${uid}.`);
  }
  return corps.idToken;
}

async function appel(methode, chemin, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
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

function attendreSante(enfant) {
  return new Promise((resolve, reject) => {
    const debut = Date.now();
    const timer = setInterval(async () => {
      if (enfant.exitCode !== null) {
        clearInterval(timer);
        reject(new Error('le serveur de test s est arrete.'));
        return;
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) {
          clearInterval(timer);
          resolve();
          return;
        }
      } catch {
        // Le serveur demarre encore.
      }
      if (Date.now() - debut > 30000) {
        clearInterval(timer);
        reject(new Error('le serveur de test ne repond pas.'));
      }
    }, 300);
  });
}

function arreterServeur(enfant) {
  if (!enfant || enfant.exitCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      enfant.kill();
      resolve();
    }, 5000);
    enfant.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    enfant.kill();
  });
}

function memeDocument(actuel, attendu) {
  if (!actuel || !attendu) return false;
  const cles = Object.keys(attendu);
  if (Object.keys(actuel).length !== cles.length) return false;
  return cles.every((cle) => JSON.stringify(actuel[cle]) === JSON.stringify(attendu[cle]));
}

const campagneValide = {
  produitsDetail: [{
    productId: '101',
    contenance: '50ml',
    prixFlash: 90,
    quota: 5,
  }],
  dureeHeures: 24,
};

let enfant = null;
let db = null;
let journal = [];

try {
  await verifierEmulateurs();

  const { initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getAuth } = await import('firebase-admin/auth');

  initializeApp({ projectId: 'demo-no-project' });
  db = getFirestore();
  const auth = getAuth();

  await db.collection('flash_sales').doc('active_sale').set(leurreVente);
  await db.collection('produits').doc('101').set(leurreProduit);

  journal = [];
  const envServeur = {
    ...process.env,
    MISSODORA_ENV: 'test',
    GCLOUD_PROJECT: 'demo-no-project',
    GOOGLE_CLOUD_PROJECT: 'demo-no-project',
    FIREBASE_PROJECT_ID: 'demo-no-project',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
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

  const adminToken = await jetonPour(
    auth,
    'admin-flash-http',
    'admin-flash-http@test.local',
    true
  );
  const clientToken = await jetonPour(
    auth,
    'client-flash-http',
    'client-flash-http@test.local',
    false
  );

  const sansToken = [
    ['POST', '/admin/flash-campaigns', campagneValide],
    ['GET', '/admin/flash-campaigns'],
    ['GET', '/admin/flash-campaigns/inconnue'],
    ['POST', '/admin/flash-campaigns/inconnue/close'],
    ['POST', '/admin/flash-sale'],
  ];

  for (const [methode, chemin, body] of sansToken) {
    const reponse = await appel(methode, chemin, { body });
    noter(
      `sans token ${methode} ${chemin}`,
      reponse.status === 401,
      `statut ${reponse.status}`
    );
  }

  const clientInterdit = [
    ['POST', '/admin/flash-campaigns', campagneValide],
    ['GET', '/admin/flash-campaigns'],
    ['GET', '/admin/flash-campaigns/inconnue'],
    ['POST', '/admin/flash-campaigns/inconnue/close'],
    ['POST', '/admin/flash-sale'],
  ];

  for (const [methode, chemin, body] of clientInterdit) {
    const reponse = await appel(methode, chemin, { token: clientToken, body });
    noter(
      `client ordinaire ${methode} ${chemin}`,
      reponse.status === 403,
      `statut ${reponse.status}`
    );
  }

  const creation = await appel('POST', '/admin/flash-campaigns', {
    token: adminToken,
    body: campagneValide,
  });
  const campagne = creation.json?.campagne;
  noter(
    'administrateur cree une campagne',
    creation.status === 201
      && creation.json?.published === false
      && campagne?.status === 'draft'
      && campagne?.produitsDetail?.[0]?.prixNormal === 99.99
      && campagne?.produitsDetail?.[0]?.quotaInitial === 5,
    `statut ${creation.status}`
  );

  const campaignId = campagne.campaignId;

  const liste = await appel('GET', '/admin/flash-campaigns', { token: adminToken });
  noter(
    'administrateur lit la liste',
    liste.status === 200
      && Array.isArray(liste.json?.campagnes)
      && liste.json.campagnes.some((item) => item.campaignId === campaignId),
    `statut ${liste.status}`
  );

  const detail = await appel('GET', `/admin/flash-campaigns/${campaignId}`, {
    token: adminToken,
  });
  noter(
    'administrateur lit le detail',
    detail.status === 200 && detail.json?.campagne?.campaignId === campaignId,
    `statut ${detail.status}`
  );

  const absente = await appel('GET', '/admin/flash-campaigns/campagne-absente', {
    token: adminToken,
  });
  noter(
    'campagne inexistante',
    absente.status === 404 && absente.json?.error === 'CAMPAGNE_INTROUVABLE',
    `statut ${absente.status}`
  );

  const invalide = await appel('POST', '/admin/flash-campaigns', {
    token: adminToken,
    body: {
      produitsDetail: [{
        productId: '101',
        contenance: '100ml',
        prixFlash: 10.129,
        quota: 1,
      }],
      dureeHeures: 24,
    },
  });
  noter(
    'donnees invalides',
    invalide.status === 400 && invalide.json?.error === 'PRIX_FLASH_INVALIDE',
    `statut ${invalide.status} ${invalide.json?.error || ''}`
  );

  const publication = await appel('POST', '/admin/flash-sale', { token: adminToken });
  noter(
    'ancienne publication desactivee',
    publication.status === 409
      && publication.json?.error === 'PUBLICATION_FLASH_DESACTIVEE',
    `statut ${publication.status}`
  );

  const fermeture = await appel(
    'POST',
    `/admin/flash-campaigns/${campaignId}/close`,
    { token: adminToken }
  );
  const apresFermeture = await db.collection('flash_sale_campaigns').doc(campaignId).get();
  const empreinte = JSON.stringify(apresFermeture.data());
  noter(
    'fermeture conserve le document',
    fermeture.status === 200
      && fermeture.json?.dejaFermee === false
      && fermeture.json?.campagne?.status === 'closed'
      && apresFermeture.exists
      && apresFermeture.data().status === 'closed',
    `statut ${fermeture.status}`
  );

  const seconde = await appel(
    'POST',
    `/admin/flash-campaigns/${campaignId}/close`,
    { token: adminToken }
  );
  const apresSeconde = await db.collection('flash_sale_campaigns').doc(campaignId).get();
  noter(
    'seconde fermeture sans reecriture',
    seconde.status === 200
      && seconde.json?.dejaFermee === true
      && apresSeconde.exists
      && JSON.stringify(apresSeconde.data()) === empreinte,
    `statut ${seconde.status}`
  );

  const vente = await db.collection('flash_sales').doc('active_sale').get();
  const produit = await db.collection('produits').doc('101').get();
  noter(
    'leurres inchanges',
    vente.exists
      && produit.exists
      && memeDocument(vente.data(), leurreVente)
      && memeDocument(produit.data(), leurreProduit),
    'active_sale et produits/101'
  );

  console.log(`\n${resultats.length} tests HTTP reussis.`);
} catch (error) {
  if (!resultats.some((item) => item.nom === error.message && !item.ok)) {
    console.error(error);
  }
  const extrait = journal.join('').replace(/sk_[A-Za-z0-9_]+/g, 'sk_[masque]');
  if (extrait.trim()) {
    console.error(extrait.slice(-2000));
  }
  console.error(`\n${resultats.filter((item) => item.ok).length} reussis, echec rencontre.`);
  process.exitCode = 1;
} finally {
  await arreterServeur(enfant);
  if (db) {
    try {
      const vente = await db.collection('flash_sales').doc('active_sale').get();
      const produit = await db.collection('produits').doc('101').get();
      const intacts = vente.exists
        && produit.exists
        && memeDocument(vente.data(), leurreVente)
        && memeDocument(produit.data(), leurreProduit);
      console.log(intacts
        ? 'FIN : leurres toujours intacts.'
        : 'FIN : ANOMALIE, un leurre a change.');
      if (!intacts) {
        process.exitCode = 1;
      }
    } catch (error) {
      console.error('FIN : lecture des leurres impossible.', error.message);
      process.exitCode = 1;
    }
  }
}
