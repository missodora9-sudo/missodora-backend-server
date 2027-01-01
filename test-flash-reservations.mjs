// Tests d'intégration des réservations de quota flash.
// Emulateurs locaux demo-no-project et simulateur Stripe de test uniquement.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';

process.env.METADATA_SERVER_DETECTION = 'none';
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const firestoreEmulatorHost = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8180';
const authEmulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9199';
process.env.FIRESTORE_EMULATOR_HOST = firestoreEmulatorHost;
process.env.FIREBASE_AUTH_EMULATOR_HOST = authEmulatorHost;

const dossier = path.dirname(fileURLToPath(import.meta.url));
const secretWebhook = 'whsec_test_missodora_emulator';
const stripeOutil = new Stripe('sk_test_missodora_flash_http_not_a_real_key');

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
if (!['127.0.0.1:8180', '127.0.0.1:8280'].includes(firestoreEmulatorHost)) {
  arret('Firestore Emulator inattendu.');
}
if (!['127.0.0.1:9199', '127.0.0.1:9299'].includes(authEmulatorHost)) {
  arret('Auth Emulator inattendu.');
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
if (!String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_')) {
  arret('la cle Stripe factice sk_test_ est absente.');
}
if (String(process.env.STRIPE_SECRET_KEY).startsWith('sk_live_')) arret('une cle Stripe live est refusee.');

const port = String(process.env.PORT || '');
if (!/^\d+$/.test(port) || port === '0') arret('port HTTP absent.');

const leurreVente = {
  marqueur: 'projection-intouchable-reservations',
  stockLeft: 7,
  produitsDetail: [{ productId: '101' }],
};
const leurreProduit = {
  stock: 100,
  stockInfini: true,
};

const resultats = [];
let enfant = null;
let db = null;
let journal = [];
let sequence = 0;
const suffixeExecution = crypto.randomBytes(6).toString('hex');
function evenement(nom) {
  return `${nom}-${suffixeExecution}`;
}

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
  let firestore;
  let auth;
  try {
    firestore = await lireTexte(`http://${firestoreEmulatorHost}/`);
    auth = await lireTexte(`http://${authEmulatorHost}/`);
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
    processus.once('exit', () => resolve());
    processus.kill();
  });
}

function memeDocument(actuel, attendu) {
  if (!actuel || !attendu) return false;
  const cles = Object.keys(attendu);
  return cles.every((cle) => JSON.stringify(actuel[cle]) === JSON.stringify(attendu[cle]))
    && Object.keys(actuel).length === cles.length;
}

async function attendre(condition, delai = 8000) {
  const debut = Date.now();
  while (Date.now() - debut < delai) {
    const valeur = await condition();
    if (valeur) return valeur;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('attente depassee');
}

function campagneActive(campaignId, lignes) {
  return {
    campaignId,
    flashId: `flash-${campaignId}`,
    status: 'active',
    published: true,
    dureeHeures: 2,
    endTimestamp: Date.now() + 60 * 60 * 1000,
    produitsDetail: lignes.map((ligne) => ({
      productId: ligne.productId,
      nom: ligne.nom,
      contenance: ligne.contenance,
      prixNormal: ligne.prixNormal,
      prixFlash: ligne.prixFlash,
      quotaInitial: ligne.quotaInitial,
      quantiteReservee: 0,
      quantiteConsommee: 0,
      flashId: `ligne-${campaignId}-${ligne.productId}-${ligne.contenance}`,
    })),
    createdAt: new Date(),
    createdBy: 'test-reservations',
    updatedAt: new Date(),
    closedAt: null,
    closedBy: null,
  };
}

const ligneRoyale = {
  productId: '101',
  nom: 'DUBAI OUD ROYAL',
  contenance: '30ml',
  prixNormal: 59.99,
  prixFlash: 49.99,
};
const ligneMinuit = {
  productId: '102',
  nom: 'MIDNIGHT OUD NOIR',
  contenance: '100ml',
  prixNormal: 149.99,
  prixFlash: 100,
};

async function ecrireCampagne(campaignId, lignes) {
  const campagne = campagneActive(campaignId, lignes);
  await db.collection('flash_sale_campaigns').doc(campaignId).set(campagne);
  return campagne;
}

async function ecrireCommande(uid, articles, suffixe = '') {
  const generationSnap = await db.collection('generations_actives').doc(uid).get();
  const generationActive = generationSnap.exists ? generationSnap.data() : null;
  const generationCompte = String(generationActive?.generation || '');
  if (
    !generationActive
    || generationActive.etat !== 'active'
    || generationActive.claimEcrit !== true
    || !/^[a-f0-9]{64}$/.test(generationCompte)
  ) {
    throw new Error('Generation active absente ou invalide pour la commande de test.');
  }
  sequence += 1;
  const id = `cmd-flash-${sequence}${suffixe}-${suffixeExecution}`;
  await db.collection('commandes').doc(id).set({
    userId: uid,
    generationCompte,
    statut: 'en_attente',
    articles,
    total: 1,
    montantTotal: 1,
    montant: 1,
  });
  return id;
}

function articleFlash(campaignId, ligne, quantite, prixFlash = ligne.prixFlash) {
  return {
    productId: ligne.productId,
    contenance: ligne.contenance,
    quantite,
    estVenteFlash: true,
    campaignId,
    prixFlash,
  };
}

async function payer(token, commandeId, scenario, codePromo) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (scenario) headers['x-missodora-stripe-scenario'] = scenario;
  const response = await fetch(`http://127.0.0.1:${port}/create-payment-intent`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      commandeId,
      ...(codePromo ? { codePromo } : {}),
    }),
  });
  const texte = await response.text();
  let json = null;
  try { json = JSON.parse(texte); } catch (_) { json = { brut: texte }; }
  return { status: response.status, json };
}

async function envoyerWebhook(type, paymentIntent, eventId, scenario) {
  const scenarioEffectif = scenario || (
    type === 'payment_intent.succeeded'
      ? 'lecture-succeeded'
      : type === 'payment_intent.canceled'
        ? 'lecture-annulee'
        : ''
  );
  const evenement = {
    id: eventId,
    object: 'event',
    type,
    data: { object: paymentIntent },
  };
  const payload = JSON.stringify(evenement);
  const signature = stripeOutil.webhooks.generateTestHeaderString({
    payload,
    secret: secretWebhook,
  });
  const headers = {
    'Content-Type': 'application/json',
    'stripe-signature': signature,
  };
  if (scenarioEffectif) headers['x-missodora-stripe-scenario'] = scenarioEffectif;
  const response = await fetch(`http://127.0.0.1:${port}/webhook/stripe`, {
    method: 'POST',
    headers,
    body: payload,
  });
  return { status: response.status, texte: await response.text() };
}

function intentDe(tentative, { recu, devise = 'eur', uid, commandeId, attemptId, montant }) {
  return {
    id: `pi_sim_${tentative.attemptId}`,
    object: 'payment_intent',
    amount: montant ?? tentative.amountCents,
    amount_received: recu ?? tentative.amountCents,
    currency: devise,
    status: recu === 0 ? 'canceled' : 'succeeded',
    metadata: {
      uid,
      commandeId,
      attemptId: attemptId ?? tentative.attemptId,
      generation: tentative.generation,
      incarnation: tentative.incarnation,
    },
  };
}

async function campagneDe(campaignId) {
  const snap = await db.collection('flash_sale_campaigns').doc(campaignId).get();
  return snap.data();
}

function compteur(campagne, productId, contenance) {
  return campagne.produitsDetail.find((ligne) => (
    ligne.productId === productId && ligne.contenance === contenance
  ));
}

async function reservationDe(attemptId) {
  const snap = await db.collection('flash_sale_reservations').doc(attemptId).get();
  return snap.exists ? snap.data() : null;
}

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

  const uid = 'client-flash-reservations';
  await db.collection('users').doc(uid).set({
    email: 'client-flash-reservations@test.local',
    verifiedContactEmail: 'client-flash-reservations@test.local',
    emailContactVerified: true,
  });
  try {
    await auth.getUser(uid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;

    await auth.createUser({
      uid,
      email: 'client-flash-reservations@test.local',
    });
  }
  async function echangerJeton(uidCompte) {
    const jetonPersonnalise = await auth.createCustomToken(uidCompte);
    const echange = await fetch(
      `http://${authEmulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-no-project`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: jetonPersonnalise, returnSecureToken: true }),
      }
    );
    const corpsJeton = await echange.json();
    if (!echange.ok || !corpsJeton.idToken) {
      throw new Error('jeton Auth Emulator refuse.');
    }
    return corpsJeton.idToken;
  }

  async function attendreCreationDistincte(uidCompte) {
    const creationTime = (await auth.getUser(uidCompte)).metadata.creationTime;
    const limite = Date.now() + 5000;
    while (Date.now() < limite && new Date().toUTCString() === creationTime) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (new Date().toUTCString() === creationTime) {
      arret('auth_time ne peut pas être distingué de creationTime.');
    }
  }

  await attendreCreationDistincte(uid);
  let token = await echangerJeton(uid);

  async function reservationsCommande(commandeId) {
    const snap = await db.collection('flash_sale_reservations')
      .where('commandeId', '==', commandeId)
      .get();
    return snap.docs.map((docSnap) => docSnap.data());
  }

  const envServeur = {
    ...process.env,
    METADATA_SERVER_DETECTION: 'none',
    MISSODORA_ENV: 'test',
    MISSODORA_STRIPE_SIMULE: 'emulator',
    GCLOUD_PROJECT: 'demo-no-project',
    GOOGLE_CLOUD_PROJECT: 'demo-no-project',
    FIREBASE_PROJECT_ID: 'demo-no-project',
    FIRESTORE_EMULATOR_HOST: firestoreEmulatorHost,
    FIREBASE_AUTH_EMULATOR_HOST: authEmulatorHost,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: secretWebhook,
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

  const initialisationGeneration = await fetch(`http://127.0.0.1:${port}/account/generation`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  const texteInitialisation = await initialisationGeneration.text();
  let corpsInitialisation;
  try {
    corpsInitialisation = JSON.parse(texteInitialisation);
  } catch (_) {
    corpsInitialisation = { brut: texteInitialisation };
  }
  if (
    ![200, 201].includes(initialisationGeneration.status)
    || corpsInitialisation.claimARenouveler !== true
  ) {
    throw new Error(`initialisation generation refusee : HTTP ${initialisationGeneration.status} ${JSON.stringify(corpsInitialisation)}`);
  }
  token = await echangerJeton(uid);

  await ecrireCampagne('campagne-simple', [{ ...ligneRoyale, quotaInitial: 5 }]);
  const commandeSimple = await ecrireCommande(uid, [
    articleFlash('campagne-simple', ligneRoyale, 1),
  ]);
  const paiementSimple = await payer(token, commandeSimple);
  const tentativeSimple = (await db.collection('commandes').doc(commandeSimple).get())
    .data().paymentCreationAttempt;
  if (paiementSimple.status !== 200 || !tentativeSimple?.attemptId) {
    throw new Error("Paiement simple refuse ou tentative absente : HTTP " + paiementSimple.status + " ; reponse " + JSON.stringify(paiementSimple.json) + " ; tentative " + JSON.stringify(tentativeSimple));
  }
  const reservationSimple = await reservationDe(tentativeSimple.attemptId);
  const apresSimple = await campagneDe('campagne-simple');
  noter(
    'reservation simple',
    paiementSimple.status === 200
      && reservationSimple?.status === 'reserved'
      && reservationSimple.paymentIntentId === paiementSimple.json.paymentIntentId
      && compteur(apresSimple, '101', '30ml').quantiteReservee === 1
      && compteur(apresSimple, '101', '30ml').quantiteConsommee === 0
      && tentativeSimple.flashCampaignId === 'campagne-simple',
    `statut ${paiementSimple.status}`
  );

  await ecrireCampagne('campagne-multiple', [
    { ...ligneRoyale, quotaInitial: 5 },
    { ...ligneMinuit, quotaInitial: 4 },
  ]);
  const commandeMultiple = await ecrireCommande(uid, [
    articleFlash('campagne-multiple', ligneRoyale, 2),
    articleFlash('campagne-multiple', ligneMinuit, 1),
  ]);
  const paiementMultiple = await payer(token, commandeMultiple);
  const apresMultiple = await campagneDe('campagne-multiple');
  noter(
    'reservation multiple',
    paiementMultiple.status === 200
      && compteur(apresMultiple, '101', '30ml').quantiteReservee === 2
      && compteur(apresMultiple, '102', '100ml').quantiteReservee === 1,
    `statut ${paiementMultiple.status}`
  );

  await ecrireCampagne('campagne-derniere', [{ ...ligneRoyale, quotaInitial: 1 }]);
  const premiereCourse = await ecrireCommande(uid, [
    articleFlash('campagne-derniere', ligneRoyale, 1),
  ], '-a');
  const secondeCourse = await ecrireCommande(uid, [
    articleFlash('campagne-derniere', ligneRoyale, 1),
  ], '-b');
  const courses = await Promise.all([
    payer(token, premiereCourse),
    payer(token, secondeCourse),
  ]);
  const succesCourses = courses.filter((course) => course.status === 200);
  const refusCourses = courses.filter((course) => (
    course.status === 409
      && ['QUOTA_INSUFFISANT', 'CAMPAGNE_EPUISEE'].includes(course.json?.error)
  ));
  const apresCourse = await campagneDe('campagne-derniere');
  noter(
    'deux paiements simultanés sur la dernière unité',
    succesCourses.length === 1
      && refusCourses.length === 1
      && compteur(apresCourse, '101', '30ml').quantiteReservee === 1
      && compteur(apresCourse, '101', '30ml').quantiteConsommee === 0,
    courses.map((course) => `${course.status}:${course.json?.error || 'ok'}`).join(' ')
  );

  const intentSimple = intentDe(tentativeSimple, { uid, commandeId: commandeSimple });
  const premierSucces = await envoyerWebhook(
    'payment_intent.succeeded',
    intentSimple,
    evenement('evt_succes_simple')
  );
  const secondSucces = await envoyerWebhook(
    'payment_intent.succeeded',
    intentSimple,
    evenement('evt_succes_simple')
  );
  const troisiemeSucces = await envoyerWebhook(
    'payment_intent.succeeded',
    intentSimple,
    evenement('evt_succes_simple_autre')
  );
  const campagneConsommee = await campagneDe('campagne-simple');
  const reservationConsommee = await reservationDe(tentativeSimple.attemptId);
  noter(
    'succès et double webhook',
    premierSucces.status === 200
      && secondSucces.status === 200
      && troisiemeSucces.status === 200
      && reservationConsommee.status === 'consumed'
      && reservationConsommee.paymentIntentId === intentSimple.id
      && compteur(campagneConsommee, '101', '30ml').quantiteReservee === 0
      && compteur(campagneConsommee, '101', '30ml').quantiteConsommee === 1,
    `compteur ${compteur(campagneConsommee, '101', '30ml').quantiteConsommee}`
  );

  await ecrireCampagne('campagne-annulation', [{ ...ligneRoyale, quotaInitial: 3 }]);
  const commandeAnnulation = await ecrireCommande(uid, [
    articleFlash('campagne-annulation', ligneRoyale, 1),
  ]);
  await payer(token, commandeAnnulation);
  const tentativeAnnulation = (await db.collection('commandes').doc(commandeAnnulation).get())
    .data().paymentCreationAttempt;
  const intentAnnule = intentDe(tentativeAnnulation, {
    uid,
    commandeId: commandeAnnulation,
    recu: 0,
  });
  await envoyerWebhook('payment_intent.canceled', intentAnnule, evenement('evt_annulation_1'));
  await envoyerWebhook('payment_intent.canceled', intentAnnule, evenement('evt_annulation_1'));
  await envoyerWebhook('payment_intent.canceled', intentAnnule, evenement('evt_annulation_2'));
  const apresAnnulation = await campagneDe('campagne-annulation');
  const reservationAnnulee = await reservationDe(tentativeAnnulation.attemptId);
  noter(
    'annulation et double libération',
    reservationAnnulee.status === 'released'
      && compteur(apresAnnulation, '101', '30ml').quantiteReservee === 0
      && compteur(apresAnnulation, '101', '30ml').quantiteConsommee === 0,
    `reservee ${compteur(apresAnnulation, '101', '30ml').quantiteReservee}`
  );

  await ecrireCampagne('campagne-echec', [{ ...ligneRoyale, quotaInitial: 3 }]);
  const commandeEchec = await ecrireCommande(uid, [
    articleFlash('campagne-echec', ligneRoyale, 1),
  ]);
  await payer(token, commandeEchec);
  const tentativeEchec = (await db.collection('commandes').doc(commandeEchec).get())
    .data().paymentCreationAttempt;
  const echecPaiement = await envoyerWebhook(
    'payment_intent.payment_failed',
    intentDe(tentativeEchec, { uid, commandeId: commandeEchec }),
    evenement('evt_payment_failed')
  );
  const reservationEchec = await reservationDe(tentativeEchec.attemptId);
  const apresEchec = await campagneDe('campagne-echec');
  noter(
    'payment_failed sans libération',
    echecPaiement.status === 200
      && reservationEchec.status === 'reserved'
      && compteur(apresEchec, '101', '30ml').quantiteReservee === 1,
    echecPaiement.texte
  );

  await ecrireCampagne('campagne-refus', [{ ...ligneRoyale, quotaInitial: 1 }]);
  const commandeRefus = await ecrireCommande(uid, [
    articleFlash('campagne-refus', ligneRoyale, 1),
  ]);
  const refus = await payer(token, commandeRefus, 'invalid_request');
  const tentativeRefus = (await db.collection('commandes').doc(commandeRefus).get())
    .data().paymentCreationAttempt;
  const reservationRefus = await reservationDe(tentativeRefus.attemptId);
  const apresRefus = await campagneDe('campagne-refus');
  const reprise = await payer(token, commandeRefus);
  const apresReprise = await campagneDe('campagne-refus');
  noter(
    'erreur Stripe définitive',
    refus.status === 500
      && tentativeRefus.status === 'refused'
      && reservationRefus.status === 'released'
      && compteur(apresRefus, '101', '30ml').quantiteReservee === 0
      && reprise.status === 200
      && compteur(apresReprise, '101', '30ml').quantiteReservee === 1,
    `statut ${refus.status} puis ${reprise.status}`
  );

  const scenariosIncertains = ['connection', 'timeout', 'idempotency', 'api_error', 'reponse_perdue'];
  await ecrireCampagne('campagne-incertaine', [{ ...ligneRoyale, quotaInitial: 8 }]);
  for (const scenario of scenariosIncertains) {
    const commande = await ecrireCommande(uid, [
      articleFlash('campagne-incertaine', ligneRoyale, 1),
    ], `-${scenario}`);
    const reponse = await payer(token, commande, scenario);
    const tentative = (await db.collection('commandes').doc(commande).get())
      .data().paymentCreationAttempt;
    const reservation = await reservationDe(tentative.attemptId);
    const nouvelEssai = await payer(token, commande);
    noter(
      `erreur ${scenario} conserve la réservation`,
      reponse.status === 500
        && tentative.status === 'uncertain'
        && !tentative.paymentIntentId
        && reservation.status === 'reserved'
        && nouvelEssai.status === 409
        && nouvelEssai.json?.error === 'TENTATIVE_PAIEMENT_A_VERIFIER',
      `${reponse.status}/${tentative.status}/${nouvelEssai.json?.error}`
    );
  }
  const apresIncertain = await campagneDe('campagne-incertaine');
  noter(
    'erreur réseau et résultat incertain',
    compteur(apresIncertain, '101', '30ml').quantiteReservee === scenariosIncertains.length
      && compteur(apresIncertain, '101', '30ml').quantiteConsommee === 0,
    `reservee ${compteur(apresIncertain, '101', '30ml').quantiteReservee}`
  );

  await ecrireCampagne('campagne-avance', [{ ...ligneRoyale, quotaInitial: 2 }]);
  const commandeAvance = await ecrireCommande(uid, [
    articleFlash('campagne-avance', ligneRoyale, 1),
  ]);
  const promesseAvance = payer(token, commandeAvance, 'pause-avant-finalisation');
  const etatAvant = await attendre(async () => {
    const commande = (await db.collection('commandes').doc(commandeAvance).get()).data();
    const tentative = commande?.paymentCreationAttempt;
    if (!tentative?.attemptId || tentative.status !== 'creating') return null;
    const reservation = await reservationDe(tentative.attemptId);
    if (reservation?.status !== 'reserved') return null;
    return { tentative, reservation };
  });
  const webhookAvance = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(etatAvant.tentative, { uid, commandeId: commandeAvance }),
    evenement('evt_avant_finalisation')
  );
  const reponseAvance = await promesseAvance;
  const reservationAvance = await reservationDe(etatAvant.tentative.attemptId);
  const apresAvance = await campagneDe('campagne-avance');
  noter(
    'webhook reçu avant finalisation',
    webhookAvance.status === 200
      && reponseAvance.status === 200
      && reponseAvance.json?.alreadyPaid === true
      && reservationAvance.status === 'consumed'
      && reservationAvance.paymentIntentId === `pi_sim_${etatAvant.tentative.attemptId}`,
    `statut ${reponseAvance.status}`
  );
  noter(
    'finalisation après consommation',
    compteur(apresAvance, '101', '30ml').quantiteReservee === 0
      && compteur(apresAvance, '101', '30ml').quantiteConsommee === 1,
    `consommee ${compteur(apresAvance, '101', '30ml').quantiteConsommee}`
  );

  await ecrireCampagne('campagne-a', [{ ...ligneRoyale, quotaInitial: 3 }]);
  await ecrireCampagne('campagne-b', [{
    ...ligneRoyale,
    prixFlash: 39.99,
    quotaInitial: 3,
  }]);
  const commandeBascule = await ecrireCommande(uid, [
    articleFlash('campagne-a', ligneRoyale, 1),
  ]);
  const paiementA = await payer(token, commandeBascule);
  await db.collection('commandes').doc(commandeBascule).update({
    articles: [articleFlash('campagne-b', ligneRoyale, 1, 39.99)],
  });
  const paiementB = await payer(token, commandeBascule);
  const ancienneTentative = (await db.collection('commandes').doc(commandeBascule).get()).data();
  const reservationA = await reservationDe(
    (await db.collection('flash_sale_reservations')
      .where('commandeId', '==', commandeBascule)
      .where('campaignId', '==', 'campagne-a')
      .get()).docs[0].id
  );
  const compteurA = compteur(await campagneDe('campagne-a'), '101', '30ml');
  const compteurB = compteur(await campagneDe('campagne-b'), '101', '30ml');
  noter(
    'tentative d’une autre campagne',
    paiementA.status === 200
      && paiementB.status === 200
      && reservationA.status === 'released'
      && reservationA.campaignId === 'campagne-a'
      && ancienneTentative.paymentCreationAttempt.flashCampaignId === 'campagne-b'
      && compteurA.quantiteReservee === 0
      && compteurA.quantiteConsommee === 0
      && compteurB.quantiteReservee === 1
      && compteurB.quantiteConsommee === 0,
    `${paiementA.status}/${paiementB.status}`
  );

  await ecrireCampagne('campagne-prix', [{ ...ligneRoyale, quotaInitial: 2 }]);
  const commandePrix = await ecrireCommande(uid, [
    articleFlash('campagne-prix', ligneRoyale, 1, 1),
  ]);
  const prixFaux = await payer(token, commandePrix);
  const reservationsPrix = await db.collection('flash_sale_reservations')
    .where('commandeId', '==', commandePrix)
    .get();
  noter(
    'prix falsifié',
    prixFaux.status === 409
      && prixFaux.json?.error === 'PRIX_FLASH_FALSIFIE'
      && reservationsPrix.empty
      && compteur(await campagneDe('campagne-prix'), '101', '30ml').quantiteReservee === 0,
    prixFaux.json?.error
  );

  await ecrireCampagne('campagne-brouillon', [{ ...ligneRoyale, quotaInitial: 2 }]);
  await db.collection('flash_sale_campaigns').doc('campagne-brouillon').update({
    status: 'draft',
    published: false,
    endTimestamp: null,
  });
  const commandeBrouillon = await ecrireCommande(uid, [
    articleFlash('campagne-brouillon', ligneRoyale, 1),
  ]);
  const brouillon = await payer(token, commandeBrouillon);
  const mauvaiseLigne = await ecrireCommande(uid, [
    articleFlash('campagne-b', ligneMinuit, 1),
  ]);
  const autreProduit = await payer(token, mauvaiseLigne);
  noter(
    'campagne invalide',
    brouillon.status === 409
      && brouillon.json?.error === 'CAMPAGNE_NON_PAYABLE'
      && autreProduit.status === 409
      && autreProduit.json?.error === 'LIGNE_FLASH_ABSENTE'
      && compteur(await campagneDe('campagne-b'), '101', '30ml').quantiteReservee === 1,
    `${brouillon.json?.error}/${autreProduit.json?.error}`
  );

  const commandeOrdinaire = await ecrireCommande(uid, [{
    productId: '101',
    contenance: '30ml',
    quantite: 1,
  }]);
  const paiementOrdinaire = await payer(token, commandeOrdinaire);
  const commandeOrdinaireLue = (await db.collection('commandes').doc(commandeOrdinaire).get()).data();
  const reservationOrdinaire = await db.collection('flash_sale_reservations')
    .where('commandeId', '==', commandeOrdinaire)
    .get();
  const intentOrdinaire = intentDe(commandeOrdinaireLue.paymentCreationAttempt, {
    uid,
    commandeId: commandeOrdinaire,
  });
  const webhookOrdinaire = await envoyerWebhook(
    'payment_intent.succeeded',
    intentOrdinaire,
    evenement('evt_ordinaire')
  );
  const ordinairePayee = (await db.collection('commandes').doc(commandeOrdinaire).get()).data();
  noter(
    'paiement ordinaire sans réservation',
    paiementOrdinaire.status === 200
      && !commandeOrdinaireLue.paymentCreationAttempt.flashCampaignId
      && reservationOrdinaire.empty
      && webhookOrdinaire.status === 200
      && ordinairePayee.statut === 'payée'
      && compteur(await campagneDe('campagne-prix'), '101', '30ml').quantiteReservee === 0,
    `statut ${paiementOrdinaire.status}`
  );

  await ecrireCampagne('campagne-course', [{ ...ligneRoyale, quotaInitial: 1 }]);
  const commandeCourse = await ecrireCommande(uid, [
    articleFlash('campagne-course', ligneRoyale, 1),
  ]);
  await payer(token, commandeCourse);
  const tentativeCourse = (await db.collection('commandes').doc(commandeCourse).get())
    .data().paymentCreationAttempt;
  const intentCourse = intentDe(tentativeCourse, { uid, commandeId: commandeCourse });
  const intentCourseAnnule = intentDe(tentativeCourse, {
    uid,
    commandeId: commandeCourse,
    recu: 0,
  });
  await Promise.all([
    envoyerWebhook('payment_intent.succeeded', intentCourse, evenement('evt_course_succes')),
    envoyerWebhook('payment_intent.canceled', intentCourseAnnule, evenement('evt_course_annulation')),
  ]);
  const reservationCourse = await reservationDe(tentativeCourse.attemptId);
  const compteurCourse = compteur(await campagneDe('campagne-course'), '101', '30ml');
  const commandeCourseLue = (await db.collection('commandes').doc(commandeCourse).get()).data();
  const succesGagnant = reservationCourse.status === 'consumed'
    && compteurCourse.quantiteConsommee === 1
    && compteurCourse.quantiteReservee === 0
    && commandeCourseLue.statut === 'payée';
  const annulationGagnante = reservationCourse.status === 'released'
    && compteurCourse.quantiteConsommee === 0
    && compteurCourse.quantiteReservee === 0
    && commandeCourseLue.statut !== 'payée';
  noter(
    'succeeded et canceled concurrents',
    succesGagnant || annulationGagnante,
    reservationCourse.status
  );

  await ecrireCampagne('campagne-meta', [{ ...ligneRoyale, quotaInitial: 2 }]);
  const commandeMeta = await ecrireCommande(uid, [
    articleFlash('campagne-meta', ligneRoyale, 1),
  ]);
  await payer(token, commandeMeta);
  const tentativeMeta = (await db.collection('commandes').doc(commandeMeta).get())
    .data().paymentCreationAttempt;
  const mauvaiseMeta = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(tentativeMeta, {
      uid: 'autre-client',
      commandeId: commandeMeta,
      attemptId: 'tentative-etrangere',
    }),
    evenement('evt_meta_incorrecte')
  );
  const evenementMeta = await db.collection('stripe_webhook_events').doc(evenement('evt_meta_incorrecte')).get();
  const reservationMeta = await reservationDe(tentativeMeta.attemptId);
  noter(
    'métadonnées incorrectes',
    mauvaiseMeta.status === 200
      && evenementMeta.data()?.status === 'rejected'
      && reservationMeta.status === 'reserved'
      && compteur(await campagneDe('campagne-meta'), '101', '30ml').quantiteReservee === 1,
    evenementMeta.data()?.status
  );

  const mauvaisMontant = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(tentativeMeta, {
      uid,
      commandeId: commandeMeta,
      recu: 1,
    }),
    evenement('evt_montant_incorrect')
  );
  const mauvaiseDevise = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(tentativeMeta, {
      uid,
      commandeId: commandeMeta,
      devise: 'usd',
    }),
    evenement('evt_devise_incorrecte')
  );
  const evenementMontant = await db.collection('stripe_webhook_events').doc(evenement('evt_montant_incorrect')).get();
  const evenementDevise = await db.collection('stripe_webhook_events').doc(evenement('evt_devise_incorrecte')).get();
  const reservationMontant = await reservationDe(tentativeMeta.attemptId);
  noter(
    'montant ou devise incorrects',
    mauvaisMontant.status === 200
      && mauvaiseDevise.status === 200
      && evenementMontant.data()?.status === 'rejected'
      && evenementDevise.data()?.status === 'rejected'
      && reservationMontant.status === 'reserved'
      && compteur(await campagneDe('campagne-meta'), '101', '30ml').quantiteReservee === 1
      && compteur(await campagneDe('campagne-meta'), '101', '30ml').quantiteConsommee === 0,
    `${evenementMontant.data()?.reason}/${evenementDevise.data()?.reason}`
  );

  await ecrireCampagne('campagne-reprise', [{ ...ligneRoyale, quotaInitial: 4 }]);
  const repriseMeme = await (async () => {
    const commandeId = await ecrireCommande(uid, [
      articleFlash('campagne-reprise', ligneRoyale, 1),
    ]);
    await payer(token, commandeId);
    const avant = (await db.collection('commandes').doc(commandeId).get()).data();
    const ancienne = avant.paymentCreationAttempt;
    await envoyerWebhook(
      'payment_intent.canceled',
      intentDe(ancienne, { uid, commandeId, recu: 0 }),
      evenement('evt_reprise_meme')
    );
    const reprise = await payer(token, commandeId, 'lecture-annulee');
    const apres = (await db.collection('commandes').doc(commandeId).get()).data();
    return { commandeId, reprise, ancienne, apres: apres.paymentCreationAttempt };
  })();
  const reservationAncienneReprise = await reservationDe(repriseMeme.ancienne.attemptId);
  const reservationNouvelleReprise = await reservationDe(repriseMeme.apres.attemptId);
  const compteurReprise = compteur(await campagneDe('campagne-reprise'), '101', '30ml');
  noter(
    'reprise après webhook canceled',
    repriseMeme.reprise.status === 200
      && repriseMeme.apres.attemptId !== repriseMeme.ancienne.attemptId
      && reservationAncienneReprise.status === 'released'
      && reservationNouvelleReprise.status === 'reserved'
      && reservationNouvelleReprise.attemptId === repriseMeme.apres.attemptId,
    `statut ${repriseMeme.reprise.status}`
  );
  noter(
    'reprise vers la même campagne',
    compteurReprise.quantiteReservee === 1
      && compteurReprise.quantiteConsommee === 0
      && reservationAncienneReprise.campaignId === 'campagne-reprise'
      && reservationNouvelleReprise.campaignId === 'campagne-reprise',
    `reservee ${compteurReprise.quantiteReservee}`
  );

  await ecrireCampagne('campagne-reprise-a', [{ ...ligneRoyale, quotaInitial: 3 }]);
  await ecrireCampagne('campagne-reprise-b', [{
    ...ligneRoyale,
    prixFlash: 39.99,
    quotaInitial: 3,
  }]);
  const commandeAutre = await ecrireCommande(uid, [
    articleFlash('campagne-reprise-a', ligneRoyale, 1),
  ]);
  await payer(token, commandeAutre);
  const tentativeAutre = (await db.collection('commandes').doc(commandeAutre).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeAutre, { uid, commandeId: commandeAutre, recu: 0 }),
    evenement('evt_reprise_autre')
  );
  await db.collection('commandes').doc(commandeAutre).update({
    articles: [articleFlash('campagne-reprise-b', ligneRoyale, 1, 39.99)],
  });
  const paiementAutre = await payer(token, commandeAutre, 'lecture-annulee');
  const tentativeAutreApres = (await db.collection('commandes').doc(commandeAutre).get())
    .data().paymentCreationAttempt;
  const compteurRepriseA = compteur(await campagneDe('campagne-reprise-a'), '101', '30ml');
  const compteurRepriseB = compteur(await campagneDe('campagne-reprise-b'), '101', '30ml');
  noter(
    'reprise vers une autre campagne',
    paiementAutre.status === 200
      && (await reservationDe(tentativeAutre.attemptId)).status === 'released'
      && (await reservationDe(tentativeAutreApres.attemptId)).campaignId === 'campagne-reprise-b'
      && compteurRepriseA.quantiteReservee === 0
      && compteurRepriseA.quantiteConsommee === 0
      && compteurRepriseB.quantiteReservee === 1,
    `statut ${paiementAutre.status}`
  );

  await ecrireCampagne('campagne-statuts', [{ ...ligneRoyale, quotaInitial: 4 }]);
  const commandeStatuts = await ecrireCommande(uid, [
    articleFlash('campagne-statuts', ligneRoyale, 1),
  ]);
  await payer(token, commandeStatuts);
  const refStatuts = db.collection('commandes').doc(commandeStatuts);
  const tentativeStatuts = (await refStatuts.get()).data().paymentCreationAttempt;
  await refStatuts.update({ 'paymentCreationAttempt.status': 'creating' });
  const refusCreating = await payer(token, commandeStatuts);
  await refStatuts.update({ 'paymentCreationAttempt.status': 'uncertain' });
  const refusUncertain = await payer(token, commandeStatuts);
  await refStatuts.update({ 'paymentCreationAttempt.status': 'canceled' });
  const refusStripeActif = await payer(token, commandeStatuts);
  await refStatuts.update({ 'paymentCreationAttempt.status': 'created' });
  const refusProcessing = await payer(token, commandeStatuts, 'lecture-processing');
  const refusSucceeded = await payer(token, commandeStatuts, 'lecture-succeeded');
  const reservationsStatuts = await reservationsCommande(commandeStatuts);
  noter(
    'tentative creating refusée',
    refusCreating.status === 409
      && refusCreating.json?.error === 'PAYMENT_INTENT_TENTATIVE_INCOHERENTE',
    refusCreating.json?.error
  );
  noter(
    'tentative uncertain refusée',
    refusUncertain.status === 409
      && refusUncertain.json?.error === 'PAYMENT_INTENT_TENTATIVE_INCOHERENTE',
    refusUncertain.json?.error
  );
  noter(
    'Firestore canceled mais Stripe non canceled',
    refusStripeActif.status === 409
      && refusStripeActif.json?.error === 'PAYMENT_INTENT_TENTATIVE_INCOHERENTE',
    refusStripeActif.json?.error
  );
  noter(
    'PaymentIntent processing refusé',
    refusProcessing.status === 409
      && refusProcessing.json?.error === 'PAIEMENT_EN_COURS',
    refusProcessing.json?.error
  );
  noter(
    'PaymentIntent succeeded refusé',
    refusSucceeded.status === 409
      && refusSucceeded.json?.error === 'COMMANDE_DEJA_PAYEE',
    refusSucceeded.json?.error
  );
  noter(
    'refus de statut sans nouvelle réservation',
    reservationsStatuts.length === 1
      && reservationsStatuts[0].attemptId === tentativeStatuts.attemptId
      && reservationsStatuts[0].status === 'reserved'
      && compteur(await campagneDe('campagne-statuts'), '101', '30ml').quantiteReservee === 1,
    `reservations ${reservationsStatuts.length}`
  );

  const reservationAvantConflit = await reservationDe(repriseMeme.apres.attemptId);
  const tentativeAvantConflit = (await db.collection('commandes').doc(repriseMeme.commandeId).get())
    .data().paymentCreationAttempt;
  const ancienWebhook = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(repriseMeme.ancienne, { uid, commandeId: repriseMeme.commandeId, recu: 0 }),
    evenement('evt_ancien_apres_reprise')
  );
  const ancienSucces = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(repriseMeme.ancienne, { uid, commandeId: repriseMeme.commandeId }),
    evenement('evt_ancien_succes_apres_reprise')
  );
  const replay = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(repriseMeme.ancienne, { uid, commandeId: repriseMeme.commandeId, recu: 0 }),
    evenement('evt_reprise_meme')
  );
  const evenementAncien = await db.collection('stripe_webhook_events').doc(evenement('evt_ancien_apres_reprise')).get();
  const reservationApresConflit = await reservationDe(repriseMeme.apres.attemptId);
  const tentativeApresConflit = (await db.collection('commandes').doc(repriseMeme.commandeId).get())
    .data().paymentCreationAttempt;
  noter(
    'ancien webhook après la nouvelle tentative',
    ancienWebhook.status === 200
      && ancienSucces.status === 200
      && replay.status === 200
      && evenementAncien.data()?.status === 'rejected'
      && tentativeApresConflit.attemptId === tentativeAvantConflit.attemptId
      && tentativeApresConflit.status === tentativeAvantConflit.status
      && reservationApresConflit.status === reservationAvantConflit.status
      && reservationApresConflit.campaignId === reservationAvantConflit.campaignId
      && compteur(await campagneDe('campagne-reprise'), '101', '30ml').quantiteReservee === 1
      && compteur(await campagneDe('campagne-reprise'), '101', '30ml').quantiteConsommee === 0,
    evenementAncien.data()?.status
  );

  await db.collection('promo_codes').doc('REPRISE10').set({
    isActive: true,
    status: 'active',
    reduction: 10,
  });
  await db.collection('promo_codes').doc('REPRISE20').set({
    isActive: true,
    status: 'active',
    reduction: 20,
  });
  await db.collection('promo_codes').doc('REPRISE11').set({
    isActive: true,
    status: 'active',
    reduction: 10,
  });
  await ecrireCampagne('campagne-promo', [{ ...ligneRoyale, quotaInitial: 3 }]);
  const commandePromo = await ecrireCommande(uid, [
    articleFlash('campagne-promo', ligneRoyale, 1),
  ]);
  await payer(token, commandePromo, null, 'REPRISE10');
  const tentativePromo = (await db.collection('commandes').doc(commandePromo).get())
    .data().paymentCreationAttempt;
  await db.collection('commandes').doc(commandePromo).update({
    'paymentCreationAttempt.status': 'canceled',
  });
  const promoDeplacee = await payer(token, commandePromo, 'lecture-annulee', 'REPRISE20');
  const promo10 = (await db.collection('promo_codes').doc('REPRISE10').get()).data();
  const promo20 = (await db.collection('promo_codes').doc('REPRISE20').get()).data();
  const tentativePromoApres = (await db.collection('commandes').doc(commandePromo).get())
    .data().paymentCreationAttempt;
  noter(
    'code promo encore réservé puis réattribué',
    promoDeplacee.status === 200
      && promo10.status === 'active'
      && promo10.isActive === true
      && !promo10.reservedAttemptId
      && promo20.status === 'reserved'
      && promo20.reservedAttemptId === tentativePromoApres.attemptId
      && promo20.reservedAttemptId !== tentativePromo.attemptId
      && promo20.reservedByUid === uid
      && promo20.reservedCommandeId === commandePromo,
    `${promo10.status}/${promo20.status}`
  );

  const commandePromoActif = await ecrireCommande(uid, [
    articleFlash('campagne-promo', ligneRoyale, 1),
  ]);
  await payer(token, commandePromoActif, null, 'REPRISE11');
  const tentativePromoActif = (await db.collection('commandes').doc(commandePromoActif).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativePromoActif, { uid, commandeId: commandePromoActif, recu: 0 }),
    evenement('evt_promo_actif')
  );
  const promoApresWebhook = (await db.collection('promo_codes').doc('REPRISE11').get()).data();
  const reprisePromoActif = await payer(token, commandePromoActif, 'lecture-annulee', 'REPRISE11');
  const promoApresReprise = (await db.collection('promo_codes').doc('REPRISE11').get()).data();
  const tentativePromoActifApres = (await db.collection('commandes').doc(commandePromoActif).get())
    .data().paymentCreationAttempt;
  noter(
    'code promo déjà actif sans seconde libération',
    promoApresWebhook.status === 'active'
      && !promoApresWebhook.reservedAttemptId
      && reprisePromoActif.status === 200
      && promoApresReprise.status === 'reserved'
      && promoApresReprise.reservedAttemptId === tentativePromoActifApres.attemptId
      && promoApresReprise.isActive === true,
    `${promoApresWebhook.status}->${promoApresReprise.status}`
  );

  const commandeOrdinaireReprise = await ecrireCommande(uid, [{
    productId: '101',
    contenance: '30ml',
    quantite: 1,
  }]);
  await payer(token, commandeOrdinaireReprise);
  const tentativeOrdinaire = (await db.collection('commandes').doc(commandeOrdinaireReprise).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeOrdinaire, { uid, commandeId: commandeOrdinaireReprise, recu: 0 }),
    evenement('evt_ordinaire_annule')
  );
  const repriseOrdinaire = await payer(token, commandeOrdinaireReprise, 'lecture-annulee');
  const reservationsOrdinaires = await reservationsCommande(commandeOrdinaireReprise);
  const tentativeOrdinaireApres = (await db.collection('commandes').doc(commandeOrdinaireReprise).get())
    .data().paymentCreationAttempt;
  noter(
    'commande ordinaire annulée puis reprise',
    repriseOrdinaire.status === 200
      && tentativeOrdinaireApres.attemptId !== tentativeOrdinaire.attemptId
      && !tentativeOrdinaireApres.flashCampaignId
      && reservationsOrdinaires.length === 0,
    `statut ${repriseOrdinaire.status}`
  );

  await ecrireCampagne('campagne-sans-webhook', [{ ...ligneRoyale, quotaInitial: 2 }]);
  const commandeSansWebhook = await ecrireCommande(uid, [
    articleFlash('campagne-sans-webhook', ligneRoyale, 1),
  ]);
  await payer(token, commandeSansWebhook);
  const tentativeSansWebhook = (await db.collection('commandes').doc(commandeSansWebhook).get())
    .data().paymentCreationAttempt;
  const repriseSansWebhook = await payer(token, commandeSansWebhook, 'lecture-annulee');
  const tentativeSansWebhookApres = (await db.collection('commandes').doc(commandeSansWebhook).get())
    .data().paymentCreationAttempt;
  const reservationSansWebhook = await reservationDe(tentativeSansWebhook.attemptId);
  const nouvelleSansWebhook = await reservationDe(tentativeSansWebhookApres.attemptId);
  const compteurSansWebhook = compteur(await campagneDe('campagne-sans-webhook'), '101', '30ml');
  noter(
    'annulation Stripe confirmée avant le webhook',
    repriseSansWebhook.status === 200
      && reservationSansWebhook.status === 'released'
      && nouvelleSansWebhook.status === 'reserved'
      && nouvelleSansWebhook.attemptId !== tentativeSansWebhook.attemptId
      && compteurSansWebhook.quantiteReservee === 1
      && compteurSansWebhook.quantiteConsommee === 0,
    `reservee ${compteurSansWebhook.quantiteReservee}`
  );

  await ecrireCampagne('campagne-identite', [{ ...ligneRoyale, quotaInitial: 8 }]);
  async function paiementPuisRefus(scenario, preparer) {
    const commandeId = await ecrireCommande(uid, [
      articleFlash('campagne-identite', ligneRoyale, 1),
    ]);
    await payer(token, commandeId);
    if (preparer) await preparer(commandeId);
    const refus = await payer(token, commandeId, scenario);
    const reservations = await reservationsCommande(commandeId);
    return { refus, reservations };
  }
  const refusMontant = await paiementPuisRefus(null, async (commandeId) => {
    await db.collection('commandes').doc(commandeId).update({
      'paymentCreationAttempt.amountCents': 1,
    });
  });
  const refusAttempt = await paiementPuisRefus('lecture-attempt-incorrect');
  const refusDevise = await paiementPuisRefus('lecture-devise-usd');
  const refusUid = await paiementPuisRefus('lecture-uid-incorrect');
  const refusCommande = await paiementPuisRefus('lecture-commande-incorrecte');
  noter(
    'mauvais propriétaire, commande, montant, devise ou attemptId',
    [refusMontant, refusAttempt, refusDevise, refusUid, refusCommande]
      .every((cas) => cas.refus.status === 409 && cas.reservations.length === 1 && cas.reservations[0].status === 'reserved')
      && refusMontant.refus.json?.error === 'PAYMENT_INTENT_TENTATIVE_INCOHERENTE'
      && refusAttempt.refus.json?.error === 'PAYMENT_INTENT_TENTATIVE_INCOHERENTE'
      && refusDevise.refus.json?.error === 'PAYMENT_INTENT_INCOHERENT'
      && refusUid.refus.json?.error === 'PAYMENT_INTENT_INCOHERENT'
      && refusCommande.refus.json?.error === 'PAYMENT_INTENT_INCOHERENT',
    [
      refusMontant.refus.json?.error,
      refusAttempt.refus.json?.error,
      refusDevise.refus.json?.error,
      refusUid.refus.json?.error,
      refusCommande.refus.json?.error,
    ].join('/')
  );

  function promoActive(code) {
    return db.collection('promo_codes').doc(code).set({
      isActive: true,
      status: 'active',
      reduction: 10,
    });
  }

  function promoLiberee(promo) {
    return Boolean(
      promo
      && promo.status === 'active'
      && promo.isActive === true
      && promo.reduction === 10
      && promo.reservedByUid === null
      && promo.reservedCommandeId === null
      && promo.reservedAttemptId === null
      && promo.reservedPaymentIntentId === null
      && promo.reservedAt === null
    );
  }

  await promoActive('REFUS10');
  await ecrireCampagne('campagne-refus-promo', [{ ...ligneRoyale, quotaInitial: 2 }]);
  const commandeRefusPromo = await ecrireCommande(uid, [
    articleFlash('campagne-refus-promo', ligneRoyale, 1),
  ]);
  const refusPromo = await payer(token, commandeRefusPromo, 'invalid_request', 'REFUS10');
  const commandeApresRefusPromo = (await db.collection('commandes').doc(commandeRefusPromo).get()).data();
  const tentativeRefusPromo = commandeApresRefusPromo.paymentCreationAttempt;
  const reservationRefusPromo = await reservationDe(tentativeRefusPromo.attemptId);
  const promoApresRefus = (await db.collection('promo_codes').doc('REFUS10').get()).data();
  const campagneApresRefusPromo = await campagneDe('campagne-refus-promo');
  noter(
    'invalid_request avec flash et promo',
    refusPromo.status === 500
      && tentativeRefusPromo.status === 'refused'
      && !tentativeRefusPromo.paymentIntentId
      && !commandeApresRefusPromo.stripePaymentIntentId
      && !commandeApresRefusPromo.paymentCreationLock
      && reservationRefusPromo.status === 'released'
      && compteur(campagneApresRefusPromo, '101', '30ml').quantiteReservee === 0
      && promoLiberee(promoApresRefus),
    `statut ${tentativeRefusPromo.status}/${promoApresRefus?.status}`
  );

  const reprisePromoRefus = await payer(token, commandeRefusPromo, null, 'REFUS10');
  const tentativeReprisePromo = (await db.collection('commandes').doc(commandeRefusPromo).get())
    .data().paymentCreationAttempt;
  const promoApresRepriseRefus = (await db.collection('promo_codes').doc('REFUS10').get()).data();
  const reservationReprisePromo = await reservationDe(tentativeReprisePromo.attemptId);
  const campagneApresReprisePromo = await campagneDe('campagne-refus-promo');
  noter(
    'nouvelle tentative avec le même code après refus Stripe',
    reprisePromoRefus.status === 200
      && tentativeReprisePromo.attemptId !== tentativeRefusPromo.attemptId
      && tentativeReprisePromo.status === 'created'
      && promoApresRepriseRefus.status === 'reserved'
      && promoApresRepriseRefus.reservedAttemptId === tentativeReprisePromo.attemptId
      && promoApresRepriseRefus.reservedAttemptId !== tentativeRefusPromo.attemptId
      && promoApresRepriseRefus.reservedByUid === uid
      && promoApresRepriseRefus.reservedCommandeId === commandeRefusPromo
      && reservationReprisePromo.status === 'reserved'
      && compteur(campagneApresReprisePromo, '101', '30ml').quantiteReservee === 1,
    `${tentativeRefusPromo.attemptId}->${tentativeReprisePromo.attemptId}`
  );

  const ancienWebhookPromo = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeRefusPromo, {
      uid,
      commandeId: commandeRefusPromo,
      recu: 0,
    }),
    evenement('evt_ancien_refus_promo')
  );
  const evenementAncienPromo = await db.collection('stripe_webhook_events')
    .doc(evenement('evt_ancien_refus_promo'))
    .get();
  const promoApresAncienWebhook = (await db.collection('promo_codes').doc('REFUS10').get()).data();
  const reservationApresAncienWebhook = await reservationDe(tentativeReprisePromo.attemptId);
  const tentativeApresAncienWebhook = (await db.collection('commandes').doc(commandeRefusPromo).get())
    .data().paymentCreationAttempt;
  noter(
    'ancien webhook après nouvelle tentative promo',
    ancienWebhookPromo.status === 200
      && evenementAncienPromo.data()?.status === 'rejected'
      && tentativeApresAncienWebhook.attemptId === tentativeReprisePromo.attemptId
      && tentativeApresAncienWebhook.status === 'created'
      && promoApresAncienWebhook.reservedAttemptId === tentativeReprisePromo.attemptId
      && reservationApresAncienWebhook.status === 'reserved'
      && compteur(await campagneDe('campagne-refus-promo'), '101', '30ml').quantiteReservee === 1,
    evenementAncienPromo.data()?.status
  );

  const scenariosPromoIncertains = [
    ['connection', 'INCERTCONNECTION'],
    ['timeout', 'INCERTTIMEOUT'],
    ['idempotency', 'INCERTIDEMPOTENCY'],
    ['api_error', 'INCERTAPIERROR'],
    ['reponse_perdue', 'INCERTREPONSE'],
  ];
  await ecrireCampagne('campagne-promo-incertaine', [{ ...ligneRoyale, quotaInitial: 8 }]);
  for (const [scenario, code] of scenariosPromoIncertains) {
    await promoActive(code);
    const commande = await ecrireCommande(uid, [
      articleFlash('campagne-promo-incertaine', ligneRoyale, 1),
    ], `-${scenario}-promo`);
    const reponse = await payer(token, commande, scenario, code);
    const tentative = (await db.collection('commandes').doc(commande).get())
      .data().paymentCreationAttempt;
    const reservation = await reservationDe(tentative.attemptId);
    const promo = (await db.collection('promo_codes').doc(code).get()).data();
    const nouvelEssai = await payer(token, commande, null, code);
    noter(
      `erreur ${scenario} conserve la promo`,
      reponse.status === 500
        && tentative.status === 'uncertain'
        && !tentative.paymentIntentId
        && reservation.status === 'reserved'
        && promo.status === 'reserved'
        && promo.reservedAttemptId === tentative.attemptId
        && promo.reservedByUid === uid
        && promo.reservedCommandeId === commande
        && nouvelEssai.status === 409
        && nouvelEssai.json?.error === 'TENTATIVE_PAIEMENT_A_VERIFIER',
      `${reponse.status}/${tentative.status}/${promo.status}/${nouvelEssai.json?.error}`
    );
  }
  const apresPromoIncertaine = await campagneDe('campagne-promo-incertaine');
  noter(
    'promos incertaines conservent le quota',
    compteur(apresPromoIncertaine, '101', '30ml').quantiteReservee === scenariosPromoIncertains.length
      && compteur(apresPromoIncertaine, '101', '30ml').quantiteConsommee === 0,
    `reservee ${compteur(apresPromoIncertaine, '101', '30ml').quantiteReservee}`
  );

  await promoActive('ORDINAIRE10');
  const commandeOrdinairePromo = await ecrireCommande(uid, [{
    productId: '101',
    contenance: '30ml',
    quantite: 1,
  }]);
  const refusOrdinairePromo = await payer(token, commandeOrdinairePromo, 'invalid_request', 'ORDINAIRE10');
  const tentativeOrdinairePromo = (await db.collection('commandes').doc(commandeOrdinairePromo).get())
    .data().paymentCreationAttempt;
  const promoOrdinaire = (await db.collection('promo_codes').doc('ORDINAIRE10').get()).data();
  const reservationsOrdinairePromo = await reservationsCommande(commandeOrdinairePromo);
  noter(
    'commande ordinaire avec promo et invalid_request',
    refusOrdinairePromo.status === 500
      && tentativeOrdinairePromo.status === 'uncertain'
      && tentativeOrdinairePromo.errorCode !== 'RESERVATION_PROMO_A_VERIFIER'
      && promoOrdinaire.status === 'reserved'
      && promoOrdinaire.reservedAttemptId === tentativeOrdinairePromo.attemptId
      && reservationsOrdinairePromo.length === 0,
    `${tentativeOrdinairePromo.status}/${promoOrdinaire.status}`
  );

  await db.collection('promo_codes').doc('CODEABSENT').delete().catch(() => {});
  await ecrireCampagne('campagne-code-absent', [{ ...ligneRoyale, quotaInitial: 1 }]);
  const commandeCodeAbsent = await ecrireCommande(uid, [
    articleFlash('campagne-code-absent', ligneRoyale, 1),
  ]);
  const codeAbsent = await payer(token, commandeCodeAbsent, 'invalid_request', 'CODEABSENT');
  const tentativeCodeAbsent = (await db.collection('commandes').doc(commandeCodeAbsent).get())
    .data().paymentCreationAttempt;
  noter(
    'code promo absent avant paiement',
    codeAbsent.status === 400
      && codeAbsent.json?.error === 'CODE_PROMO_INVALIDE'
      && !tentativeCodeAbsent
      && compteur(await campagneDe('campagne-code-absent'), '101', '30ml').quantiteReservee === 0
      && (await reservationsCommande(commandeCodeAbsent)).length === 0,
    codeAbsent.json?.error
  );

  await db.collection('promo_codes').doc('AUTRE99').set({
    isActive: true,
    status: 'reserved',
    reduction: 10,
    reservedByUid: 'autre-client',
    reservedCommandeId: 'autre-commande',
    reservedAttemptId: 'autre-tentative',
    reservedPaymentIntentId: null,
    reservedAt: new Date(),
  });
  await ecrireCampagne('campagne-promo-autre', [{ ...ligneRoyale, quotaInitial: 1 }]);
  const commandeAutrePromo = await ecrireCommande(uid, [
    articleFlash('campagne-promo-autre', ligneRoyale, 1),
  ]);
  const promoAutreAvant = (await db.collection('promo_codes').doc('AUTRE99').get()).data();
  const refusAutrePromo = await payer(token, commandeAutrePromo, 'invalid_request', 'AUTRE99');
  const tentativeAutrePromo = (await db.collection('commandes').doc(commandeAutrePromo).get())
    .data().paymentCreationAttempt;
  const promoAutreApres = (await db.collection('promo_codes').doc('AUTRE99').get()).data();
  noter(
    'promo réservée par une autre tentative',
    refusAutrePromo.status === 409
      && refusAutrePromo.json?.error === 'CODE_PROMO_DEJA_RESERVE'
      && !tentativeAutrePromo
      && promoAutreApres.status === 'reserved'
      && promoAutreApres.reservedAttemptId === 'autre-tentative'
      && promoAutreApres.reservedByUid === promoAutreAvant.reservedByUid
      && compteur(await campagneDe('campagne-promo-autre'), '101', '30ml').quantiteReservee === 0,
    refusAutrePromo.json?.error
  );

  async function refusApresPerturbationPromo(code, campagneId, perturber) {
    for (let essai = 1; essai <= 25; essai += 1) {
      await promoActive(code);
      await ecrireCampagne(campagneId, [{ ...ligneRoyale, quotaInitial: 1 }]);
      const commandeId = await ecrireCommande(
        uid,
        [articleFlash(campagneId, ligneRoyale, 1)],
        `-perturb-${essai}`
      );
      let injecte = false;
      let perturbation = Promise.resolve();
      const unsub = db.collection('commandes').doc(commandeId).onSnapshot((snap) => {
        const attempt = snap.data()?.paymentCreationAttempt;
        if (injecte || attempt?.status !== 'creating') return;
        injecte = true;
        perturbation = Promise.resolve()
          .then(() => perturber(db.collection('promo_codes').doc(code)))
          .then(() => db.collection('flash_sale_campaigns').doc(campagneId).update({
            updatedAt: new Date(),
          }))
          .catch(() => {});
      });
      const reponse = await payer(token, commandeId, 'invalid_request', code);
      unsub();
      await perturbation;
      const commande = (await db.collection('commandes').doc(commandeId).get()).data();
      const tentative = commande.paymentCreationAttempt || null;
      if (tentative?.errorCode === 'RESERVATION_PROMO_A_VERIFIER') {
        return { reponse, commandeId, tentative, essai };
      }
    }
    return null;
  }

  const promoDisparue = await refusApresPerturbationPromo(
    'DISPARUE10',
    'campagne-promo-disparue',
    (promoRef) => promoRef.delete()
  );
  const etatPromoDisparue = promoDisparue
    ? await db.collection('promo_codes').doc('DISPARUE10').get()
    : null;
  const quotaPromoDisparue = await campagneDe('campagne-promo-disparue');
  noter(
    'promo absente pendant le refus Stripe',
    Boolean(promoDisparue)
      && promoDisparue.reponse.status === 500
      && promoDisparue.tentative.status === 'uncertain'
      && promoDisparue.tentative.errorCode === 'RESERVATION_PROMO_A_VERIFIER'
      && !etatPromoDisparue.exists
      && (await reservationDe(promoDisparue.tentative.attemptId)).status === 'reserved'
      && compteur(quotaPromoDisparue, '101', '30ml').quantiteReservee === 1
      && compteur(quotaPromoDisparue, '101', '30ml').quantiteConsommee === 0,
    promoDisparue ? `essai ${promoDisparue.essai}` : 'injection impossible'
  );

  const promoEtrangere = await refusApresPerturbationPromo(
    'ETRANGERE10',
    'campagne-promo-etrangere',
    (promoRef) => promoRef.update({ reservedAttemptId: 'autre-tentative' })
  );
  const etatPromoEtrangere = promoEtrangere
    ? (await db.collection('promo_codes').doc('ETRANGERE10').get()).data()
    : null;
  const quotaPromoEtrangere = await campagneDe('campagne-promo-etrangere');
  noter(
    'promo d’une autre tentative pendant le refus Stripe',
    Boolean(promoEtrangere)
      && promoEtrangere.reponse.status === 500
      && promoEtrangere.tentative.status === 'uncertain'
      && promoEtrangere.tentative.errorCode === 'RESERVATION_PROMO_A_VERIFIER'
      && etatPromoEtrangere.status === 'reserved'
      && etatPromoEtrangere.reservedAttemptId === 'autre-tentative'
      && (await reservationDe(promoEtrangere.tentative.attemptId)).status === 'reserved'
      && compteur(quotaPromoEtrangere, '101', '30ml').quantiteReservee === 1
      && compteur(quotaPromoEtrangere, '101', '30ml').quantiteConsommee === 0,
    promoEtrangere ? `essai ${promoEtrangere.essai}` : 'injection impossible'
  );

  await ecrireCampagne('campagne-retrieve', [{ ...ligneRoyale, quotaInitial: 6 }]);
  const commandeRetrieve = await ecrireCommande(uid, [
    articleFlash('campagne-retrieve', ligneRoyale, 1),
  ]);
  await payer(token, commandeRetrieve);
  const tentativeRetrieve = (await db.collection('commandes').doc(commandeRetrieve).get())
    .data().paymentCreationAttempt;
  const intentRetrieve = intentDe(tentativeRetrieve, { uid, commandeId: commandeRetrieve });
  const lectureIndisponible = await envoyerWebhook(
    'payment_intent.succeeded',
    intentRetrieve,
    evenement('evt_lecture_indisponible'),
    'lecture-indisponible'
  );
  const lectureTimeout = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeRetrieve, { uid, commandeId: commandeRetrieve, recu: 0 }),
    evenement('evt_lecture_timeout'),
    'lecture-timeout'
  );
  const evenementIndisponible = await db.collection('stripe_webhook_events').doc(evenement('evt_lecture_indisponible')).get();
  const evenementTimeout = await db.collection('stripe_webhook_events').doc(evenement('evt_lecture_timeout')).get();
  const reservationApresLecture = await reservationDe(tentativeRetrieve.attemptId);
  const compteurApresLecture = compteur(await campagneDe('campagne-retrieve'), '101', '30ml');
  noter(
    'retrieve en erreur réseau ou timeout',
    lectureIndisponible.status === 503
      && lectureTimeout.status === 503
      && !evenementIndisponible.exists
      && !evenementTimeout.exists
      && reservationApresLecture.status === 'reserved'
      && compteurApresLecture.quantiteReservee === 1
      && compteurApresLecture.quantiteConsommee === 0,
    `${lectureIndisponible.status}/${lectureTimeout.status}`
  );

  const intentAbsent = {
    ...intentRetrieve,
    id: 'pi_introuvable_retrieve',
  };
  const lectureAbsente = await envoyerWebhook(
    'payment_intent.succeeded',
    intentAbsent,
    evenement('evt_lecture_absente'),
    'lecture-succeeded'
  );
  const evenementAbsent = await db.collection('stripe_webhook_events').doc(evenement('evt_lecture_absente')).get();
  const reservationApresAbsent = await reservationDe(tentativeRetrieve.attemptId);
  const tentativeApresAbsent = (await db.collection('commandes').doc(commandeRetrieve).get())
    .data().paymentCreationAttempt;
  const compteurApresAbsent = compteur(await campagneDe('campagne-retrieve'), '101', '30ml');
  noter(
    'retrieve introuvable',
    lectureAbsente.status === 200
      && evenementAbsent.exists
      && evenementAbsent.data().status === 'rejected'
      && reservationApresAbsent.status === 'reserved'
      && reservationApresAbsent.paymentIntentId === tentativeRetrieve.paymentIntentId
      && tentativeApresAbsent.paymentIntentId === tentativeRetrieve.paymentIntentId
      && compteurApresAbsent.quantiteReservee === 1
      && compteurApresAbsent.quantiteConsommee === 0,
    lectureAbsente.texte
  );

  const lectureIncompatible = await envoyerWebhook(
    'payment_intent.succeeded',
    intentRetrieve,
    evenement('evt_statut_incompatible'),
    'lecture-processing'
  );
  const evenementIncompatible = await db.collection('stripe_webhook_events').doc(evenement('evt_statut_incompatible')).get();
  const reservationIncompatible = await reservationDe(tentativeRetrieve.attemptId);
  const tentativeIncompatible = (await db.collection('commandes').doc(commandeRetrieve).get())
    .data().paymentCreationAttempt;
  const compteurIncompatible = compteur(await campagneDe('campagne-retrieve'), '101', '30ml');
  noter(
    'statut Stripe incompatible',
    lectureIncompatible.status === 200
      && evenementIncompatible.data()?.status === 'rejected'
      && reservationIncompatible.status === 'reserved'
      && reservationIncompatible.paymentIntentId === tentativeRetrieve.paymentIntentId
      && tentativeIncompatible.paymentIntentId === tentativeRetrieve.paymentIntentId
      && compteurIncompatible.quantiteReservee === 1
      && compteurIncompatible.quantiteConsommee === 0,
    lectureIncompatible.texte
  );

  const lectureCoherente = await envoyerWebhook(
    'payment_intent.succeeded',
    intentRetrieve,
    evenement('evt_retrieve_coherent')
  );
  const reservationCoherente = await reservationDe(tentativeRetrieve.attemptId);
  const tentativeCoherente = (await db.collection('commandes').doc(commandeRetrieve).get())
    .data().paymentCreationAttempt;
  const compteurCoherent = compteur(await campagneDe('campagne-retrieve'), '101', '30ml');
  noter(
    'retrieve cohérent associe les deux documents',
    lectureCoherente.status === 200
      && reservationCoherente.status === 'consumed'
      && reservationCoherente.paymentIntentId === intentRetrieve.id
      && tentativeCoherente.paymentIntentId === intentRetrieve.id
      && reservationCoherente.paymentIntentId === tentativeCoherente.paymentIntentId
      && compteurCoherent.quantiteReservee === 0
      && compteurCoherent.quantiteConsommee === 1,
    lectureCoherente.texte
  );

  await ecrireCampagne('campagne-course-webhook', [{ ...ligneRoyale, quotaInitial: 2 }]);
  const commandeCourseWebhook = await ecrireCommande(uid, [
    articleFlash('campagne-course-webhook', ligneRoyale, 1),
  ]);
  await payer(token, commandeCourseWebhook);
  const tentativeCourseWebhook = (await db.collection('commandes').doc(commandeCourseWebhook).get())
    .data().paymentCreationAttempt;
  const [courseA, courseB] = await Promise.all([
    envoyerWebhook(
      'payment_intent.succeeded',
      intentDe(tentativeCourseWebhook, { uid, commandeId: commandeCourseWebhook }),
      evenement('evt_course_webhook')
    ),
    envoyerWebhook(
      'payment_intent.succeeded',
      intentDe(tentativeCourseWebhook, { uid, commandeId: commandeCourseWebhook }),
      evenement('evt_course_webhook')
    ),
  ]);
  const compteurCourseWebhook = compteur(await campagneDe('campagne-course-webhook'), '101', '30ml');
  noter(
    'deux webhooks simultanés du même événement',
    courseA.status === 200
      && courseB.status === 200
      && compteurCourseWebhook.quantiteReservee === 0
      && compteurCourseWebhook.quantiteConsommee === 1,
    `${courseA.status}/${courseB.status} consommee ${compteurCourseWebhook.quantiteConsommee}`
  );

  const conflitPresent = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(tentativeCourseWebhook, { uid, commandeId: commandeCourseWebhook }),
    evenement('evt_course_webhook'),
    'conflit-already-exists'
  );
  const conflitAbsent = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(tentativeCourseWebhook, { uid, commandeId: commandeCourseWebhook }),
    evenement('evt_conflit_absent'),
    'conflit-already-exists'
  );
  const evenementConflitAbsent = await db.collection('stripe_webhook_events').doc(evenement('evt_conflit_absent')).get();
  const precondition = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeCourseWebhook, { uid, commandeId: commandeCourseWebhook, recu: 0 }),
    evenement('evt_precondition_absente'),
    'conflit-precondition'
  );
  const compteurConflit = compteur(await campagneDe('campagne-course-webhook'), '101', '30ml');
  noter(
    'conflit ALREADY_EXISTS ou FAILED_PRECONDITION',
    conflitPresent.status === 200
      && conflitAbsent.status === 503
      && !evenementConflitAbsent.exists
      && precondition.status === 503
      && compteurConflit.quantiteReservee === 0
      && compteurConflit.quantiteConsommee === 1,
    `${conflitPresent.status}/${conflitAbsent.status}/${precondition.status}`
  );

  await ecrireCampagne('campagne-campagne-fausse', [{ ...ligneRoyale, quotaInitial: 2 }]);
  const commandeCampagne = await ecrireCommande(uid, [
    articleFlash('campagne-campagne-fausse', ligneRoyale, 1),
  ]);
  await payer(token, commandeCampagne);
  const tentativeCampagne = (await db.collection('commandes').doc(commandeCampagne).get())
    .data().paymentCreationAttempt;
  await db.collection('commandes').doc(commandeCampagne).update({
    'paymentCreationAttempt.flashCampaignId': 'autre-campagne',
  });
  const campagneDiscordante = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(tentativeCampagne, { uid, commandeId: commandeCampagne }),
    evenement('evt_campagne_discordante')
  );
  const evenementCampagne = await db.collection('stripe_webhook_events').doc(evenement('evt_campagne_discordante')).get();
  const compteurCampagne = compteur(await campagneDe('campagne-campagne-fausse'), '101', '30ml');
  noter(
    'identifiants de campagne incohérents',
    campagneDiscordante.status === 200
      && evenementCampagne.data()?.status === 'rejected'
      && (await reservationDe(tentativeCampagne.attemptId)).status === 'reserved'
      && compteurCampagne.quantiteReservee === 1
      && compteurCampagne.quantiteConsommee === 0,
    campagneDiscordante.texte
  );

  await ecrireCampagne('campagne-incertaine-ancienne', [{ ...ligneRoyale, quotaInitial: 2 }]);
  const commandeAncienne = await ecrireCommande(uid, [
    articleFlash('campagne-incertaine-ancienne', ligneRoyale, 1),
  ], '-ancienne');
  await payer(token, commandeAncienne, 'reponse_perdue');
  const refAncienne = db.collection('commandes').doc(commandeAncienne);
  const tentativeAncienne = (await refAncienne.get()).data().paymentCreationAttempt;
  await refAncienne.update({
    'paymentCreationAttempt.createdAt': new Date(Date.now() - 23 * 60 * 60 * 1000),
  });
  const repriseAncienne = await payer(token, commandeAncienne);
  const reservationAncienne = await reservationDe(tentativeAncienne.attemptId);
  const compteurAncien = compteur(await campagneDe('campagne-incertaine-ancienne'), '101', '30ml');
  noter(
    'tentative uncertain ancienne sans nouvel objet',
    repriseAncienne.status === 409
      && repriseAncienne.json?.error === 'TENTATIVE_PAIEMENT_A_VERIFIER'
      && reservationAncienne.status === 'reserved'
      && !reservationAncienne.paymentIntentId
      && compteurAncien.quantiteReservee === 1
      && compteurAncien.quantiteConsommee === 0,
    repriseAncienne.json?.error
  );

  const vente = await db.collection('flash_sales').doc('active_sale').get();
  const produit = await db.collection('produits').doc('101').get();
  noter(
    'leurres intacts pendant les tests',
    memeDocument(vente.data(), leurreVente) && memeDocument(produit.data(), leurreProduit),
    'active_sale et produits/101'
  );

  console.log(`\n${resultats.length} tests de réservation réussis.`);
} catch (error) {
  if (!resultats.some((item) => item.nom === error.message && !item.ok)) {
    console.error(error);
  }
  const extrait = journal.join('').replace(/sk_[A-Za-z0-9_]+/g, 'sk_[masque]');
  if (extrait.trim()) console.error(extrait.slice(-2500));
  console.error(`\n${resultats.filter((item) => item.ok).length} réussis, échec rencontré.`);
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
        : 'FIN : ANOMALIE, un leurre a changé.');
      if (!intacts) process.exitCode = 1;
    } catch (error) {
      console.error('FIN : lecture des leurres impossible.', error.message);
      process.exitCode = 1;
    }
  }
}
