// Tests HTTP des routes admin de campagnes flash.
// Emulateurs locaux demo-no-project uniquement.

import { randomUUID } from 'node:crypto';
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
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8180') {
  arret(`Firestore Emulator inattendu : ${process.env.FIRESTORE_EMULATOR_HOST || '(absent)'}`);
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9199') {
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
    firestore = await lireTexte('http://127.0.0.1:8180/');
    auth = await lireTexte('http://127.0.0.1:9199/');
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

async function jetonPour(auth, uid, email, admin, utilisateursCrees) {
  await auth.createUser({ uid, email });
  utilisateursCrees.push(uid);
  if (admin) {
    await auth.setCustomUserClaims(uid, { admin: true });
  }
  const jetonPersonnalise = await auth.createCustomToken(uid);
  const response = await fetch(
    'http://127.0.0.1:9199/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-no-project',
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
let auth = null;
let journal = [];
const utilisateursCrees = [];

try {
  await verifierEmulateurs();

  const { initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getAuth } = await import('firebase-admin/auth');

  initializeApp({ projectId: 'demo-no-project' });
  db = getFirestore();
  auth = getAuth();

  await db.collection('flash_sales').doc('active_sale').set(leurreVente);
  await db.collection('produits').doc('101').set(leurreProduit);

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

  const adminUid = `admin-flash-http-${randomUUID()}`;
  const clientUid = `client-flash-http-${randomUUID()}`;
  const adminToken = await jetonPour(
    auth,
    adminUid,
    `${adminUid}@test.local`,
    true,
    utilisateursCrees
  );
  const clientToken = await jetonPour(
    auth,
    clientUid,
    `${clientUid}@test.local`,
    false,
    utilisateursCrees
  );

  const sansToken = [
    ['POST', '/admin/flash-campaigns', campagneValide],
    ['GET', '/admin/flash-campaigns'],
    ['GET', '/admin/flash-campaigns/inconnue'],
    ['POST', '/admin/flash-campaigns/inconnue/close'],
    ['POST', '/admin/flash-campaigns/inconnue/publish'],
    ['DELETE', '/admin/flash-sale'],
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
    ['POST', '/admin/flash-campaigns/inconnue/publish'],
    ['DELETE', '/admin/flash-sale'],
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

  const fermeePubliee = await appel(
    'POST',
    `/admin/flash-campaigns/${campaignId}/publish`,
    { token: adminToken }
  );
  const apresRefusFermee = await db.collection('flash_sale_campaigns').doc(campaignId).get();
  noter(
    'campagne fermee non publiable',
    fermeePubliee.status === 409
      && fermeePubliee.json?.error === 'CAMPAGNE_FERMEE_NON_PUBLIABLE'
      && JSON.stringify(apresRefusFermee.data()) === empreinte,
    `statut ${fermeePubliee.status} ${fermeePubliee.json?.error || ''}`
  );

  const residuelles = await db.collection('flash_sale_campaigns').where('status', '==', 'active').get();
  for (const docSnap of residuelles.docs) {
    await docSnap.ref.update({ status: 'closed', published: false });
  }

  const premierBrouillon = await appel('POST', '/admin/flash-campaigns', {
    token: adminToken,
    body: campagneValide,
  });
  const secondBrouillon = await appel('POST', '/admin/flash-campaigns', {
    token: adminToken,
    body: campagneValide,
  });
  const idCourseA = premierBrouillon.json?.campagne?.campaignId;
  const idCourseB = secondBrouillon.json?.campagne?.campaignId;
  const avantCourse = Date.now();
  const course = await Promise.all([
    appel('POST', `/admin/flash-campaigns/${idCourseA}/publish`, { token: adminToken }),
    appel('POST', `/admin/flash-campaigns/${idCourseB}/publish`, { token: adminToken }),
  ]);
  const apresCourse = Date.now();
  const reussites = course.filter((item) => item.status === 200);
  const echecs = course.filter((item) => item.status === 409);
  const gagante = reussites[0]?.json?.campagne;
  const finAttendue = 24 * 60 * 60 * 1000;
  const projectionCourse = gagante?.campaignId
    ? await db.collection('flash_sales').doc(gagante.campaignId).get()
    : { exists: false, data: () => null };
  const venteApresCourse = await db.collection('flash_sales').doc('active_sale').get();
  const stockApresCourse = await db.collection('produits').doc('101').get();
  const lignePublique = projectionCourse.data()?.produitsDetail?.[0];
  noter(
    'une seule publication simultanee de la meme combinaison',
    premierBrouillon.status === 201
      && secondBrouillon.status === 201
      && reussites.length === 1
      && echecs.length === 1
      && echecs[0].json?.error === 'COMBINAISON_DEJA_ACTIVE'
      && gagante?.status === 'active'
      && gagante?.published === true
      && gagante?.publishedBy === adminUid
      && Number.isFinite(gagante?.endTimestamp)
      && gagante.endTimestamp >= avantCourse + finAttendue - 5000
      && gagante.endTimestamp <= apresCourse + finAttendue + 5000
      && projectionCourse.data()?.campaignId === gagante.campaignId
      && projectionCourse.data()?.endTimestamp === gagante.endTimestamp
      && lignePublique?.quotaInitial === undefined
      && lignePublique?.quantiteReservee === undefined
      && lignePublique?.quantiteConsommee === undefined
      && memeDocument(venteApresCourse.data(), leurreVente)
      && memeDocument(stockApresCourse.data(), leurreProduit),
    `statuts ${course.map((item) => item.status).join(',')}`
  );

  const republication = await appel(
    'POST',
    `/admin/flash-campaigns/${gagante.campaignId}/publish`,
    { token: adminToken }
  );
  const apresRepublication = await db.collection('flash_sale_campaigns').doc(gagante.campaignId).get();
  noter(
    'republication refusee',
    republication.status === 409
      && republication.json?.error === 'CAMPAGNE_DEJA_PUBLIEE'
      && apresRepublication.data()?.endTimestamp === gagante.endTimestamp,
    `statut ${republication.status}`
  );

  const troisieme = await appel('POST', '/admin/flash-campaigns', {
    token: adminToken,
    body: campagneValide,
  });
  const idTroisieme = troisieme.json?.campagne?.campaignId;
  const secondeActive = await appel(
    'POST',
    `/admin/flash-campaigns/${idTroisieme}/publish`,
    { token: adminToken }
  );
  const brouillonRestant = await db.collection('flash_sale_campaigns').doc(idTroisieme).get();
  noter(
    'meme combinaison refusee',
    troisieme.status === 201
      && secondeActive.status === 409
      && secondeActive.json?.error === 'COMBINAISON_DEJA_ACTIVE'
      && brouillonRestant.data()?.status === 'draft',
    `statut ${secondeActive.status}`
  );

  const suppression = await appel('DELETE', '/admin/flash-sale', { token: adminToken });
  const suppressionReservee = await appel('DELETE', '/admin/flash-sale?campaignId=active_sale', {
    token: adminToken,
  });
  const projectionApresSuppression = await db.collection('flash_sales').doc('active_sale').get();
  const projectionGagante = await db.collection('flash_sales').doc(gagante.campaignId).get();
  const stockFinal = await db.collection('produits').doc('101').get();
  noter(
    'suppression ne retire ni active_sale ni une autre campagne',
    suppression.status === 400
      && suppression.json?.error === 'CAMPAGNE_ID_REQUIS'
      && suppressionReservee.status === 409
      && suppressionReservee.json?.error === 'IDENTIFIANT_RESERVE'
      && memeDocument(projectionApresSuppression.data(), leurreVente)
      && projectionGagante.exists
      && memeDocument(stockFinal.data(), leurreProduit),
    `statut ${suppression.status}`
  );

  const idCourseSuppression = (await appel('POST', '/admin/flash-campaigns', {
    token: adminToken,
    body: campagneValide,
  })).json?.campagne?.campaignId;
  const courseSuppression = await Promise.allSettled([
    appel('POST', `/admin/flash-campaigns/${idCourseSuppression}/publish`, { token: adminToken }),
    appel('DELETE', '/admin/flash-sale?campaignId=active_sale', { token: adminToken }),
  ]);
  const publicationCourse = courseSuppression[0].status === 'fulfilled'
    ? courseSuppression[0].value
    : { status: 0, json: null };
  const apresCourseSuppression = await db.collection('flash_sales').doc('active_sale').get();
  const gaganteToujoursLa = await db.collection('flash_sale_campaigns').doc(gagante.campaignId).get();
  const toujoursPayable = gaganteToujoursLa.data()?.status === 'active'
    && gaganteToujoursLa.data()?.published === true
    && Number(gaganteToujoursLa.data()?.endTimestamp) > Date.now();
  noter(
    'suppression concurrente ne retire pas active_sale',
    toujoursPayable
      && memeDocument(apresCourseSuppression.data(), leurreVente)
      && publicationCourse.status === 409
      && publicationCourse.json?.error === 'COMBINAISON_DEJA_ACTIVE',
    `publication ${publicationCourse.status}`
  );

  const gaganteRef = db.collection('flash_sale_campaigns').doc(gagante.campaignId);
  const gaganteAvantExpiration = (await gaganteRef.get()).data();
  const produitsExpires = gaganteAvantExpiration.produitsDetail.map((ligne, index) => (
    index === 0
      ? { ...ligne, quantiteReservee: 3, quantiteConsommee: 2 }
      : ligne
  ));
  const finPassee = Date.now() - 60_000;
  await gaganteRef.update({
    endTimestamp: finPassee,
    produitsDetail: produitsExpires,
  });
  await db.collection('flash_sale_campaigns').doc('active-illisible').set({
    campaignId: 'active-illisible',
    status: 'active',
    published: true,
    endTimestamp: null,
    produitsDetail: [{
      productId: '101',
      contenance: '50ml',
      quotaInitial: 4,
      quantiteReservee: 1,
      quantiteConsommee: 1,
    }],
  });
  const brouillonSuivant = await appel('POST', '/admin/flash-campaigns', {
    token: adminToken,
    body: campagneValide,
  });
  const idSuivant = brouillonSuivant.json?.campagne?.campaignId;
  const publicationBloquee = await appel(
    'POST',
    `/admin/flash-campaigns/${idSuivant}/publish`,
    { token: adminToken }
  );
  const gaganteBloquee = (await gaganteRef.get()).data();
  const illisibleBloquee = (await db.collection('flash_sale_campaigns').doc('active-illisible').get()).data();
  const projectionBloquee = await db.collection('flash_sales').doc('active_sale').get();
  noter(
    'date illisible occupe encore sa combinaison',
    brouillonSuivant.status === 201
      && publicationBloquee.status === 409
      && publicationBloquee.json?.error === 'COMBINAISON_DEJA_ACTIVE'
      && gaganteBloquee.status === 'active'
      && gaganteBloquee.published === true
      && gaganteBloquee.endTimestamp === finPassee
      && JSON.stringify(gaganteBloquee.produitsDetail) === JSON.stringify(produitsExpires)
      && illisibleBloquee.status === 'active'
      && illisibleBloquee.published === true
      && memeDocument(projectionBloquee.data(), leurreVente),
    `statut ${publicationBloquee.status} ${publicationBloquee.json?.error || ''}`
  );

  await db.collection('flash_sale_campaigns').doc('active-illisible').update({
    status: 'closed',
    published: false,
  });
  const publicationExpiree = await appel(
    'POST',
    `/admin/flash-campaigns/${idSuivant}/publish`,
    { token: adminToken }
  );
  const gaganteFermee = (await gaganteRef.get()).data();
  const projectionSuivante = await db.collection('flash_sales').doc('active_sale').get();
  const stockApresRemplacement = await db.collection('produits').doc('101').get();
  noter(
    'campagne expiree intacte et nouvelle publiee',
    publicationExpiree.status === 200
      && publicationExpiree.json?.campagne?.status === 'active'
      && publicationExpiree.json?.campagne?.campaignId === idSuivant
      && Number(publicationExpiree.json?.campagne?.endTimestamp) > Date.now()
      && gaganteFermee.status === 'active'
      && gaganteFermee.published === true
      && gaganteFermee.endTimestamp === finPassee
      && JSON.stringify(gaganteFermee.produitsDetail) === JSON.stringify(produitsExpires)
      && (await db.collection('flash_sales').doc(idSuivant).get()).data()?.campaignId === idSuivant
      && memeDocument(projectionSuivante.data(), leurreVente)
      && memeDocument(stockApresRemplacement.data(), leurreProduit),
    `statut ${publicationExpiree.status}`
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
  if (auth) {
    const erreursNettoyage = [];
    for (const uid of utilisateursCrees) {
      try {
        await auth.deleteUser(uid);
      } catch (error) {
        erreursNettoyage.push(`${uid}: ${error.message}`);
      }
    }
    if (erreursNettoyage.length > 0) {
      console.error('FIN : nettoyage Auth incomplet.', erreursNettoyage.join(' ; '));
      process.exitCode = 1;
    }
  }
  if (db) {
    try {
      const vente = await db.collection('flash_sales').doc('active_sale').get();
      const produit = await db.collection('produits').doc('101').get();
      const actives = await db.collection('flash_sale_campaigns').where('status', '==', 'active').get();
      const payables = actives.docs.filter((docSnap) => {
        const data = docSnap.data() || {};
        return data.published === true && Number(data.endTimestamp) > Date.now();
      });
      const stockIntact = produit.exists && memeDocument(produit.data(), leurreProduit);
      const projectionCoherente = vente.exists && memeDocument(vente.data(), leurreVente);
      const intacts = stockIntact && projectionCoherente;
      console.log(intacts
        ? 'FIN : stock intact et projection coherente.'
        : 'FIN : ANOMALIE, stock ou projection incoherent.');
      if (!intacts) {
        process.exitCode = 1;
      }
    } catch (error) {
      console.error('FIN : lecture des leurres impossible.', error.message);
      process.exitCode = 1;
    }
  }
}
