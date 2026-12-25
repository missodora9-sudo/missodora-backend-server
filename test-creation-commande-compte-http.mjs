// Tests HTTP de POST /commandes.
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

const PORT_SUITE = '10003';
if (process.env.PORT_SUITE && process.env.PORT_SUITE !== PORT_SUITE) {
  arret('PORT_SUITE doit valoir 10003.');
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

async function attendreJournal(fragment, delaiMs = 4000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (journal.join('').includes(fragment)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`journal sans ${fragment}`);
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
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8180',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9199',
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

const articleValide = {
  productId: '101',
  contenance: '100ml',
  quantite: 1,
};

async function commandesCompte(uid, generationCompte) {
  const snap = await db.collection('commandes').where('userId', '==', uid).get();
  return snap.docs.filter((docSnap) => String(docSnap.data()?.generationCompte || '') === String(generationCompte || ''));
}

async function clesCompte(uid, generationCompte) {
  const snap = await db.collection('cles_commandes_compte').where('uid', '==', uid).get();
  return snap.docs.filter((docSnap) => String(docSnap.data()?.generationCompte || '') === String(generationCompte || ''));
}

async function annulerCommandesPayables(uid) {
  const snap = await db.collection('commandes').where('userId', '==', uid).get();
  for (const docSnap of snap.docs) {
    const statut = String(docSnap.data()?.statut || '').trim().toLowerCase();
    if (['en_attente', 'pending', 'en attente', 'en attente de paiement', 'non payé'].includes(statut)) {
      await docSnap.ref.update({ statut: 'annulée' });
    }
  }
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
  const uidA = `compte-cmd-a-${suffixe}`;
  const uidB = `compte-cmd-b-${suffixe}`;
  const articleAvecPrixClient = { ...articleValide, prix: 1, nom: 'FAUX', total: 1 };

  const sansJeton = await appel('POST', '/commandes', {
    body: { clientOrderKey: `sans-jeton-${suffixe}`, articles: [articleValide] },
  });
  noter('jeton absent refuse', sansJeton.status === 401, `status=${sansJeton.status}`);

  const jetonInvalide = await appel('POST', '/commandes', {
    token: 'jeton-invalide',
    body: { clientOrderKey: `jeton-invalide-${suffixe}`, articles: [articleValide] },
  });
  noter('jeton invalide refuse', jetonInvalide.status === 401, `status=${jetonInvalide.status}`);

  await auth.createUser({ uid: uidA, email: `${uidA}@test.local` });
  await attendreCreationDistincte(uidA);
  const tokenSansClaim = await jetonPour(uidA, `${uidA}@test.local`);
  const claimAbsent = await appel('POST', '/commandes', {
    token: tokenSansClaim,
    body: { clientOrderKey: `claim-absent-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'claim absent refuse',
    claimAbsent.status === 403 && claimAbsent.json?.error === 'CLAIM_GENERATION_ABSENT',
    `status=${claimAbsent.status} error=${claimAbsent.json?.error || ''}`,
  );

  const generationAbsente = await appel('POST', '/commandes', {
    token: tokenSansClaim,
    body: { clientOrderKey: `gen-absente-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'generation absente refusee tant que le claim manque',
    generationAbsente.status === 403,
    `status=${generationAbsente.status}`,
  );

  const tokenA = await jetonAvecGeneration(uidA, `${uidA}@test.local`);
  const claimA = decoderChargeUtile(tokenA).missodoraGeneration;
  const generationASnap = await db.collection('generations_actives').doc(uidA).get();
  noter(
    'generation active initialisee',
    generationASnap.exists
      && generationASnap.data()?.etat === 'active'
      && generationASnap.data()?.generation === claimA,
  );

  await auth.setCustomUserClaims(uidA, { missodoraGeneration: 'ab'.repeat(32) });
  const tokenClaimFaux = await jetonPour(uidA, `${uidA}@test.local`);
  const claimIncorrect = await appel('POST', '/commandes', {
    token: tokenClaimFaux,
    body: { clientOrderKey: `claim-faux-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'claim incorrect refuse',
    claimIncorrect.status === 403 && claimIncorrect.json?.error === 'CLAIM_GENERATION_INVALIDE',
    `status=${claimIncorrect.status} error=${claimIncorrect.json?.error || ''}`,
  );
  await auth.setCustomUserClaims(uidA, {
    missodoraGeneration: claimA,
    missodoraIncarnation: generationASnap.data()?.incarnation,
  });
  const tokenARestaure = await jetonPour(uidA, `${uidA}@test.local`);

  const uidSansGen = `compte-cmd-sansgen-${suffixe}`;
  await auth.createUser({ uid: uidSansGen, email: `${uidSansGen}@test.local` });
  await attendreCreationDistincte(uidSansGen);
  await auth.setCustomUserClaims(uidSansGen, { missodoraGeneration: 'cd'.repeat(32) });
  const tokenSansGen = await jetonPour(uidSansGen, `${uidSansGen}@test.local`);
  const generationAbsenteAvecClaim = await appel('POST', '/commandes', {
    token: tokenSansGen,
    body: { clientOrderKey: `gen-absente-claim-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'generation absente refusee',
    generationAbsenteAvecClaim.status === 403 && generationAbsenteAvecClaim.json?.error === 'GENERATION_ABSENTE',
    `status=${generationAbsenteAvecClaim.status} error=${generationAbsenteAvecClaim.json?.error || ''}`,
  );

  await db.collection('generations_actives').doc(uidA).update({ etat: 'suppression_en_cours' });
  const suppressionEnCours = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: { clientOrderKey: `gen-suppr-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'generation suppression_en_cours refusee',
    suppressionEnCours.status === 409 && suppressionEnCours.json?.error === 'GENERATION_NON_ACTIVE',
    `status=${suppressionEnCours.status} error=${suppressionEnCours.json?.error || ''}`,
  );
  await db.collection('generations_actives').doc(uidA).update({ etat: 'supprimee' });
  const generationSupprimee = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: { clientOrderKey: `gen-supprimee-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'generation supprimee refusee',
    generationSupprimee.status === 409 && generationSupprimee.json?.error === 'GENERATION_NON_ACTIVE',
    `status=${generationSupprimee.status} error=${generationSupprimee.json?.error || ''}`,
  );
  await db.collection('generations_actives').doc(uidA).update({ etat: 'active' });
  await db.collection('generations_identites').doc(claimA).set({ etat: 'active' }, { merge: true });

  const champsInterdits = [
    { userId: uidB },
    { uid: uidB },
    { generationCompte: claimA },
    { id: 'CMD-pirate' },
    { statut: 'payée' },
    { total: 1 },
    { codePromo: 'PROMO' },
    { reductionAppliquee: 90 },
    { montantReduction: 10 },
    { stripePaymentIntentId: 'pi_faux' },
    { paymentCreationAttempt: { status: 'created' } },
    { detailFacturation: [] },
    { temp: false },
  ];
  for (const extra of champsInterdits) {
    const nomChamp = Object.keys(extra)[0];
    const refus = await appel('POST', '/commandes', {
      token: tokenARestaure,
      body: {
        clientOrderKey: `interdit-${nomChamp}-${suffixe}`,
        articles: [articleValide],
        ...extra,
      },
    });
    noter(
      `champ interdit ${nomChamp} refuse`,
      refus.status === 400 && refus.json?.error === 'DONNEES_INVALIDES',
      `status=${refus.status} error=${refus.json?.error || ''}`,
    );
  }

  const articlesInvalides = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: { clientOrderKey: `articles-vides-${suffixe}`, articles: [] },
  });
  noter('articles invalides refuses', articlesInvalides.status === 400, `status=${articlesInvalides.status}`);

  const produitInexistant = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `produit-inconnu-${suffixe}`,
      articles: [{ productId: '999999', contenance: '100ml', quantite: 1 }],
    },
  });
  noter(
    'produit inexistant refuse',
    produitInexistant.status === 400 && produitInexistant.json?.error === 'PRODUIT_INCONNU',
    `status=${produitInexistant.status} error=${produitInexistant.json?.error || ''}`,
  );

  const contenanceInvalide = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `contenance-${suffixe}`,
      articles: [{ productId: '101', contenance: '999ml', quantite: 1 }],
    },
  });
  noter(
    'contenance invalide refusee',
    contenanceInvalide.status === 400 && contenanceInvalide.json?.error === 'CONTENANCE_NON_TARIFEE',
    `status=${contenanceInvalide.status} error=${contenanceInvalide.json?.error || ''}`,
  );

  const quantiteInvalide = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `quantite-${suffixe}`,
      articles: [{ productId: '101', contenance: '100ml', quantite: 0 }],
    },
  });
  noter(
    'quantite invalide refusee',
    quantiteInvalide.status === 400 && quantiteInvalide.json?.error === 'QUANTITE_INVALIDE',
    `status=${quantiteInvalide.status} error=${quantiteInvalide.json?.error || ''}`,
  );

  await db.collection('product_availability').doc('101').set({ disponible: false });
  const produitIndisponible = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: { clientOrderKey: `produit-indispo-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'produit indisponible refuse',
    produitIndisponible.status === 409 && produitIndisponible.json?.error === 'PRODUCT_UNAVAILABLE',
    `status=${produitIndisponible.status} error=${produitIndisponible.json?.error || ''}`,
  );
  await db.collection('product_availability').doc('101').delete();

  const campagneInvalide = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `flash-invalide-${suffixe}`,
      articles: [{
        productId: '101',
        contenance: '100ml',
        quantite: 1,
        estVenteFlash: true,
        campaignId: `camp-absente-${suffixe}`,
      }],
    },
  });
  noter(
    'campagne flash invalide refusee',
    campagneInvalide.status === 404 && campagneInvalide.json?.error === 'CAMPAGNE_INTROUVABLE',
    `status=${campagneInvalide.status} error=${campagneInvalide.json?.error || ''}`,
  );

  const campaignExpiree = `camp-expiree-${suffixe}`;
  await db.collection('flash_sale_campaigns').doc(campaignExpiree).set({
    campaignId: campaignExpiree,
    status: 'active',
    published: true,
    endTimestamp: Date.now() - 1000,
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
    ],
  });
  const flashExpiree = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `flash-expiree-${suffixe}`,
      articles: [{
        productId: '101',
        contenance: '100ml',
        quantite: 1,
        estVenteFlash: true,
        campaignId: campaignExpiree,
        prixFlash: 99.99,
      }],
    },
  });
  noter(
    'campagne flash expiree refusee',
    flashExpiree.status === 409 && flashExpiree.json?.error === 'CAMPAGNE_EXPIREE',
    `status=${flashExpiree.status} error=${flashExpiree.json?.error || ''}`,
  );

  const campaignId = `camp-compte-${suffixe}`;
  await db.collection('flash_sale_campaigns').doc(campaignId).set({
    campaignId,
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
    ],
  });

  const prixFlashFalsifie = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `flash-falsifie-${suffixe}`,
      articles: [{
        productId: '101',
        contenance: '100ml',
        quantite: 1,
        estVenteFlash: true,
        campaignId,
        prixFlash: 1,
      }],
    },
  });
  noter(
    'prix flash falsifie refuse',
    prixFlashFalsifie.status === 409 && prixFlashFalsifie.json?.error === 'PRIX_FLASH_FALSIFIE',
    `status=${prixFlashFalsifie.status} error=${prixFlashFalsifie.json?.error || ''}`,
  );

  const reservationsAvant = await db.collection('flash_sale_reservations').get();
  const creation = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `ok-${suffixe}`,
      articles: [articleAvecPrixClient],
    },
  });
  noter(
    'creation valide 201',
    creation.status === 201 && creation.json?.resultat === 'creee' && Boolean(creation.json?.commandeId),
    `status=${creation.status} error=${creation.json?.error || ''}`,
  );

  const commandeCreee = await db.collection('commandes').doc(creation.json.commandeId).get();
  const dataCreee = commandeCreee.data() || {};
  noter(
    'userId et generationCompte poses par le serveur',
    dataCreee.userId === uidA
      && dataCreee.generationCompte === claimA
      && dataCreee.id === creation.json.commandeId
      && dataCreee.temp === false
      && dataCreee.statut === 'en_attente'
      && dataCreee.facturationComplete === false
      && creation.json?.facturationRequise === true,
  );
  noter(
    'prix client falsifie ignore et recalcul serveur',
    dataCreee.articles?.[0]?.prix === 149.99
      && dataCreee.total === 149.99
      && dataCreee.montantIndicatifCents === 14999
      && creation.json?.montantIndicatifCents === 14999,
    `prix=${dataCreee.articles?.[0]?.prix} total=${dataCreee.total}`,
  );
  noter(
    'aucun etat de paiement cree',
    dataCreee.stripePaymentIntentId === undefined
      && dataCreee.paymentCreationAttempt === undefined
      && dataCreee.detailFacturation === undefined
      && dataCreee.reductionAppliquee === undefined
      && dataCreee.codePromo === undefined,
  );
  noter(
    'profil absent laisse un snapshot vide',
    dataCreee.clientSnapshot?.prenom === ''
      && dataCreee.clientSnapshot?.nom === ''
      && dataCreee.clientSnapshot?.email === ''
      && dataCreee.clientSnapshot?.telephone === '',
  );

  const commandesApresCreation = await commandesCompte(uidA, claimA);
  const clesApresCreation = await clesCompte(uidA, claimA);
  noter(
    'une seule commande et une seule cle apres creation',
    commandesApresCreation.length === 1 && clesApresCreation.length === 1,
    `commandes=${commandesApresCreation.length} cles=${clesApresCreation.length}`,
  );

  const rejeu = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `ok-${suffixe}`,
      articles: [articleAvecPrixClient],
    },
  });
  noter(
    'rejeu identique 200',
    rejeu.status === 200
      && rejeu.json?.resultat === 'existante'
      && rejeu.json?.commandeId === creation.json.commandeId,
    `status=${rejeu.status}`,
  );
  const commandesApresRejeu = await commandesCompte(uidA, claimA);
  noter(
    'rejeu sans creation multiple',
    commandesApresRejeu.length === 1,
    `commandes=${commandesApresRejeu.length}`,
  );

  const rejeuOrdreProprietes = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      articles: [{ quantite: 1, contenance: '100ml', prix: 1, nom: 'FAUX', productId: '101' }],
      clientOrderKey: `ok-${suffixe}`,
    },
  });
  noter(
    'canonicalisation stable malgre l ordre des proprietes JSON',
    rejeuOrdreProprietes.status === 200
      && rejeuOrdreProprietes.json?.commandeId === creation.json.commandeId,
    `status=${rejeuOrdreProprietes.status}`,
  );

  await db.collection('product_availability').doc('101').set({ disponible: false });
  const rejeuApresIndispo = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `ok-${suffixe}`,
      articles: [articleAvecPrixClient],
    },
  });
  noter(
    'rejeu apres reponse perdue independant du catalogue courant',
    rejeuApresIndispo.status === 200
      && rejeuApresIndispo.json?.commandeId === creation.json.commandeId,
    `status=${rejeuApresIndispo.status} error=${rejeuApresIndispo.json?.error || ''}`,
  );
  await db.collection('product_availability').doc('101').delete();

  const conflit = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: {
      clientOrderKey: `ok-${suffixe}`,
      articles: [{ productId: '101', contenance: '50ml', quantite: 1 }],
    },
  });
  noter(
    'meme cle contenu different 409',
    conflit.status === 409 && conflit.json?.error === 'CLIENT_ORDER_KEY_CONFLICT',
    `status=${conflit.status} error=${conflit.json?.error || ''}`,
  );

  const cleConcurrente = `conc-${suffixe}`;
  const [conc1, conc2] = await Promise.all([
    appel('POST', '/commandes', {
      token: tokenARestaure,
      body: { clientOrderKey: cleConcurrente, articles: [articleValide] },
    }),
    appel('POST', '/commandes', {
      token: tokenARestaure,
      body: { clientOrderKey: cleConcurrente, articles: [articleValide] },
    }),
  ]);
  const idsConcurrents = new Set([conc1.json?.commandeId, conc2.json?.commandeId].filter(Boolean));
  const commandesConcurrentes = (await commandesCompte(uidA, claimA))
    .filter((docSnap) => docSnap.data()?.clientOrderKey === cleConcurrente);
  noter(
    'deux requetes simultanees produisent un seul document',
    (conc1.status === 201 || conc1.status === 200)
      && (conc2.status === 201 || conc2.status === 200)
      && idsConcurrents.size === 1
      && commandesConcurrentes.length === 1,
    `s1=${conc1.status} s2=${conc2.status} ids=${idsConcurrents.size} docs=${commandesConcurrentes.length}`,
  );

  const tokenB = await jetonAvecGeneration(uidB, `${uidB}@test.local`);
  const creationB = await appel('POST', '/commandes', {
    token: tokenB,
    body: { clientOrderKey: `ok-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'un autre compte peut reutiliser la meme clientOrderKey',
    creationB.status === 201 && creationB.json?.commandeId !== creation.json.commandeId,
    `status=${creationB.status}`,
  );

  const commandeAvantGeneration = creation.json.commandeId;
  await annulerCommandesPayables(uidA);
  const suppression = await appel('POST', '/account/delete', {
    token: tokenARestaure,
    body: {},
  });
  noter(
    'suppression du premier compte',
    suppression.status === 200,
    `status=${suppression.status} code=${suppression.json?.code || suppression.json?.error || ''}`,
  );

  const ancienJetonApresSuppression = await appel('POST', '/commandes', {
    token: tokenARestaure,
    body: { clientOrderKey: `apres-suppr-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'ancien jeton refuse apres suppression',
    ancienJetonApresSuppression.status === 401 || ancienJetonApresSuppression.status === 403,
    `status=${ancienJetonApresSuppression.status}`,
  );

  const limiteCreation = Date.now() + 3000;
  const identiteAvant = Date.now();
  while (Date.now() < limiteCreation) {
    if (new Date().toUTCString() !== new Date(identiteAvant).toUTCString()) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await auth.createUser({ uid: uidA, email: `${uidA}@recree.local` });
  const tokenRecree = await jetonAvecGeneration(uidA, `${uidA}@recree.local`);
  const claimRecree = decoderChargeUtile(tokenRecree).missodoraGeneration;
  noter(
    'la recreation produit une generation distincte',
    Boolean(claimRecree) && claimRecree !== claimA,
  );

  const creationRecree = await appel('POST', '/commandes', {
    token: tokenRecree,
    body: { clientOrderKey: `ok-${suffixe}`, articles: [articleValide] },
  });
  noter(
    'la nouvelle generation peut reutiliser la clientOrderKey sans rejouer l ancienne commande',
    creationRecree.status === 201
      && creationRecree.json?.commandeId
      && creationRecree.json.commandeId !== commandeAvantGeneration,
    `status=${creationRecree.status} id=${creationRecree.json?.commandeId || ''}`,
  );
  const ancienneCommande = await db.collection('commandes').doc(commandeAvantGeneration).get();
  const nouvelleCommande = await db.collection('commandes').doc(creationRecree.json.commandeId).get();
  noter(
    'les deux generations conservent des documents distincts',
    ancienneCommande.exists
      && nouvelleCommande.exists
      && ancienneCommande.data()?.generationCompte === claimA
      && nouvelleCommande.data()?.generationCompte === claimRecree
      && ancienneCommande.data()?.userId === uidA
      && nouvelleCommande.data()?.userId === uidA,
  );
  const commandesAncienneGen = await commandesCompte(uidA, claimA);
  const commandesNouvelleGen = await commandesCompte(uidA, claimRecree);
  noter(
    'espaces de cles distincts entre generations',
    commandesAncienneGen.length >= 1
      && commandesNouvelleGen.length === 1
      && (await clesCompte(uidA, claimA)).length >= 1
      && (await clesCompte(uidA, claimRecree)).length === 1,
    `ancienne=${commandesAncienneGen.length} nouvelle=${commandesNouvelleGen.length}`,
  );

  const session = (await appel('POST', '/invite/sessions', { body: {} })).json;
  const commandeInvitee = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: `mig-${suffixe}`, articles: [articleValide] },
  });
  const migration = await appel('POST', '/commandes/migration-session', {
    token: tokenB,
    body: {
      guestSessionId: session.guestSessionId,
      guestSessionSecret: session.guestSessionSecret,
    },
  });
  const commandeMigreeId = migration.json?.commandes?.[0]?.commandeId;
  const commandeMigree = commandeMigreeId
    ? await db.collection('commandes').doc(commandeMigreeId).get()
    : null;
  const attribution = commandeInvitee.json?.guestOrderId
    ? await db.collection('attributions_commandes_invitees').doc(
      require('crypto').createHash('sha256').update(String(commandeInvitee.json.guestOrderId), 'utf8').digest('hex'),
    ).get()
    : null;
  const claimB = decoderChargeUtile(tokenB).missodoraGeneration;
  const uidPause = `compte-cmd-pause-${suffixe}`;
  const tokenPause = await jetonAvecGeneration(uidPause, `${uidPause}@test.local`);
  const pausePromise = appel('POST', '/commandes', {
    token: tokenPause,
    body: { clientOrderKey: `pause-${suffixe}`, articles: [articleValide] },
    headers: { 'x-missodora-test-pause-avant-transaction-commande': '1' },
  });
  await attendreJournal(`PAUSE_AVANT_TRANSACTION_COMMANDE ${uidPause}`);
  await db.collection('generations_actives').doc(uidPause).update({ etat: 'suppression_en_cours' });
  const creationPendantChangement = await pausePromise;
  const commandesPause = await db.collection('commandes').where('userId', '==', uidPause).get();
  noter(
    'generation modifiee avant transaction refuse la creation',
    creationPendantChangement.status === 409
      && creationPendantChangement.json?.error === 'GENERATION_NON_ACTIVE'
      && commandesPause.size === 0,
    `status=${creationPendantChangement.status} docs=${commandesPause.size}`,
  );
  await db.collection('generations_actives').doc(uidPause).update({ etat: 'active' });

  const uidMigInactif = `compte-cmd-mig-inactif-${suffixe}`;
  const tokenMigInactif = await jetonAvecGeneration(uidMigInactif, `${uidMigInactif}@test.local`);
  const sessionMigInactif = (await appel('POST', '/invite/sessions', { body: {} })).json;
  await appel('POST', '/invite/commandes', {
    session: sessionMigInactif,
    body: { clientOrderKey: `mig-inactif-${suffixe}`, articles: [articleValide] },
  });
  await db.collection('generations_actives').doc(uidMigInactif).update({ etat: 'suppression_en_cours' });
  const migrationInactive = await appel('POST', '/commandes/migration-session', {
    token: tokenMigInactif,
    body: {
      guestSessionId: sessionMigInactif.guestSessionId,
      guestSessionSecret: sessionMigInactif.guestSessionSecret,
    },
  });
  const commandesMigInactif = await db.collection('commandes').where('userId', '==', uidMigInactif).get();
  noter(
    'migration refusee si la generation n est plus active',
    migrationInactive.status === 409
      && migrationInactive.json?.error === 'GENERATION_NON_ACTIVE'
      && commandesMigInactif.size === 0,
    `status=${migrationInactive.status} error=${migrationInactive.json?.error || ''}`,
  );
  await db.collection('generations_actives').doc(uidMigInactif).update({ etat: 'active' });

  noter(
    'commande migree portant generationCompte',
    commandeInvitee.status === 201
      && migration.status === 201
      && commandeMigree?.exists
      && commandeMigree.data()?.generationCompte === claimB
      && commandeMigree.data()?.userId === uidB
      && attribution?.exists
      && attribution.data()?.generationCompte === claimB,
    `mig=${migration.status} gen=${commandeMigree?.data()?.generationCompte || ''}`,
  );

  const reservationsApres = await db.collection('flash_sale_reservations').get();
  noter(
    'aucun quota flash reserve a la creation',
    reservationsApres.size === reservationsAvant.size,
    `avant=${reservationsAvant.size} apres=${reservationsApres.size}`,
  );

  const commandesCreees = [
    creation.json.commandeId,
    [...idsConcurrents][0],
    creationB.json.commandeId,
    creationRecree.json.commandeId,
    commandeMigreeId,
  ];
  for (const commandeId of commandesCreees) {
    const snap = await db.collection('commandes').doc(String(commandeId)).get();
    noter(
      `aucun PaymentIntent sur ${commandeId}`,
      snap.exists && !snap.data()?.stripePaymentIntentId,
    );
  }

  console.log(`RESULTAT ${resultats.filter((item) => item.ok).length}/${resultats.length}`);
} catch (error) {
  console.error('ECHEC TEST', error.message);
  process.exitCode = 1;
} finally {
  await arreterServeur();
}
