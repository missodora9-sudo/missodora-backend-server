// Tests HTTP d'annulation Stripe et de suppression de compte.
// Emulateurs locaux demo-no-project et simulateur Stripe uniquement.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';

process.env.METADATA_SERVER_DETECTION = 'none';
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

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

const port = String(process.env.PORT || '');
if (!/^\d+$/.test(port) || port === '0') arret('port HTTP absent.');

const resultats = [];
let enfant = null;
let db = null;
let auth = null;
let journal = [];
let sequence = 0;

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? 'OK  ' : 'ECHEC'} ${nom}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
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

async function creerSession(uid) {
  await db.collection('users').doc(uid).set({
    email: `${uid}@test.local`,
    verifiedContactEmail: `${uid}@test.local`,
    emailContactVerified: true,
  });
  try {
    await auth.getUser(uid);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    await auth.createUser({ uid, email: `${uid}@test.local` });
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
  if (!echange.ok || !corps.idToken) arret(`jeton refuse pour ${uid}`);
  return corps.idToken;
}

async function compteAuthExiste(uid) {
  try {
    await auth.getUser(uid);
    return true;
  } catch (error) {
    if (error.code === 'auth/user-not-found') return false;
    throw error;
  }
}

async function ecrireCommande(uid) {
  sequence += 1;
  const id = `cmd-annulation-${sequence}`;
  await db.collection('commandes').doc(id).set({
    userId: uid,
    statut: 'en_attente',
    temp: false,
    articles: [{
      productId: '101',
      contenance: '30ml',
      quantite: 1,
    }],
    total: 59.99,
  });
  return id;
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

function intentDe(tentative, { uid, commandeId, recu = 0 }) {
  return {
    id: `pi_sim_${tentative.attemptId}`,
    object: 'payment_intent',
    amount: tentative.amountCents,
    amount_received: recu,
    currency: 'eur',
    status: recu === 0 ? 'canceled' : 'succeeded',
    metadata: {
      uid,
      commandeId,
      attemptId: tentative.attemptId,
    },
  };
}

async function envoyerWebhook(type, paymentIntent, eventId, scenario) {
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
  const response = await fetch(`http://127.0.0.1:${port}/webhook/stripe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': signature,
      'x-missodora-stripe-scenario': scenario,
    },
    body: payload,
  });
  return { status: response.status, texte: await response.text() };
}

async function recupererPaiement(token, commandeId, scenario) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (scenario) headers['x-missodora-stripe-scenario'] = scenario;
  const response = await fetch(`http://127.0.0.1:${port}/recover-payment-intent`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ commandeId }),
  });
  const texte = await response.text();
  let json = null;
  try { json = JSON.parse(texte); } catch (_) { json = { brut: texte }; }
  return { status: response.status, json };
}

async function supprimerCompte(token, scenario) {
  const headers = { Authorization: `Bearer ${token}` };
  if (scenario) headers['x-missodora-stripe-scenario'] = scenario;
  const response = await fetch(`http://127.0.0.1:${port}/account/delete`, {
    method: 'POST',
    headers,
  });
  const texte = await response.text();
  let json = null;
  try { json = JSON.parse(texte); } catch (_) { json = { brut: texte }; }
  return { status: response.status, json };
}

try {
  await verifierEmulateurs();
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

  const uidAnnule = 'client-annulation-ok';
  const tokenAnnule = await creerSession(uidAnnule);
  const commandeAnnule = await ecrireCommande(uidAnnule);
  const paiementAnnule = await payer(tokenAnnule, commandeAnnule);
  const tentativeAnnule = (await db.collection('commandes').doc(commandeAnnule).get())
    .data().paymentCreationAttempt;
  const webhookAnnule = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeAnnule, { uid: uidAnnule, commandeId: commandeAnnule }),
    'evt_annulation_ok',
    'lecture-annulee'
  );
  const apresAnnulation = (await db.collection('commandes').doc(commandeAnnule).get()).data();
  noter(
    'annulation confirmee laisse la commande payable',
    paiementAnnule.status === 200
      && webhookAnnule.status === 200
      && apresAnnulation.statut === 'en_attente'
      && apresAnnulation.paymentCreationAttempt.status === 'canceled',
    `${webhookAnnule.status}/${apresAnnulation.statut}/${apresAnnulation.paymentCreationAttempt?.status}`
  );

  const reprise = await fetch(`http://127.0.0.1:${port}/create-payment-intent`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenAnnule}`,
      'Content-Type': 'application/json',
      'x-missodora-stripe-scenario': 'lecture-annulee',
    },
    body: JSON.stringify({ commandeId: commandeAnnule }),
  });
  const repriseJson = await reprise.json();
  const apresReprise = (await db.collection('commandes').doc(commandeAnnule).get()).data();
  noter(
    'nouvelle tentative possible apres annulation',
    reprise.status === 200
      && apresReprise.statut === 'en_attente'
      && apresReprise.paymentCreationAttempt.attemptId !== tentativeAnnule.attemptId
      && apresReprise.paymentCreationAttempt.status === 'created'
      && apresReprise.stripePaymentIntentId === `pi_sim_${apresReprise.paymentCreationAttempt.attemptId}`
      && apresReprise.paymentCreationAttempt.paymentIntentId === apresReprise.stripePaymentIntentId
      && apresReprise.previousStripePaymentIntentId === tentativeAnnule.paymentIntentId
      && apresReprise.previousPaymentAttemptId === tentativeAnnule.attemptId
      && repriseJson?.paymentIntentId === apresReprise.stripePaymentIntentId,
    `${reprise.status}/${repriseJson?.error || apresReprise.paymentCreationAttempt?.status}/${apresReprise.stripePaymentIntentId || ''}`
  );

  const ancienWebhook = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeAnnule, { uid: uidAnnule, commandeId: commandeAnnule }),
    'evt_ancien_apres_reprise',
    'lecture-annulee'
  );
  const apresAncien = (await db.collection('commandes').doc(commandeAnnule).get()).data();
  noter(
    'ancien evenement canceled apres nouvelle tentative',
    ancienWebhook.status === 200
      && apresAncien.paymentCreationAttempt.attemptId === apresReprise.paymentCreationAttempt.attemptId
      && apresAncien.paymentCreationAttempt.status === apresReprise.paymentCreationAttempt.status
      && apresAncien.statut === 'en_attente',
    ancienWebhook.texte
  );

  const uidPaye = 'client-paye-conserve';
  const tokenPaye = await creerSession(uidPaye);
  const commandePaye = await ecrireCommande(uidPaye);
  await payer(tokenPaye, commandePaye);
  const tentativePaye = (await db.collection('commandes').doc(commandePaye).get())
    .data().paymentCreationAttempt;
  const webhookPaye = await envoyerWebhook(
    'payment_intent.succeeded',
    intentDe(tentativePaye, { uid: uidPaye, commandeId: commandePaye, recu: tentativePaye.amountCents }),
    'evt_succes_conserve',
    'lecture-succeeded'
  );
  await db.collection('factures').doc('facture-conservee').set({
    commandeId: commandePaye,
    uid: uidPaye,
    numero: 'F-TEST-1',
  });
  const annulationTardive = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativePaye, { uid: uidPaye, commandeId: commandePaye }),
    'evt_annulation_tardive_payee',
    'lecture-annulee'
  );
  const apresTardive = (await db.collection('commandes').doc(commandePaye).get()).data();
  noter(
    'annulation tardive apres paiement succeeded',
    webhookPaye.status === 200
      && annulationTardive.status === 200
      && apresTardive.statut === 'payée'
      && apresTardive.paymentCreationAttempt.status === 'succeeded',
    `${apresTardive.statut}/${apresTardive.paymentCreationAttempt?.status}`
  );

  const suppressionPaye = await supprimerCompte(tokenPaye, 'lecture-succeeded');
  const commandeConservee = await db.collection('commandes').doc(commandePaye).get();
  const factureConservee = await db.collection('factures').doc('facture-conservee').get();
  const evenementConserve = await db.collection('stripe_webhook_events').doc('evt_succes_conserve').get();
  noter(
    'commandes payees et factures conservees apres suppression',
    suppressionPaye.status === 200
      && commandeConservee.exists
      && commandeConservee.data().statut === 'payée'
      && factureConservee.exists
      && evenementConserve.exists,
    `${suppressionPaye.status}/${suppressionPaye.json?.code || ''}`
  );

  const uidSuccesPending = 'client-succes-pending';
  const tokenSuccesPending = await creerSession(uidSuccesPending);
  const commandeSuccesPending = await ecrireCommande(uidSuccesPending);
  await payer(tokenSuccesPending, commandeSuccesPending);
  const tentativeSuccesPending = (await db.collection('commandes').doc(commandeSuccesPending).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeSuccesPending, { uid: uidSuccesPending, commandeId: commandeSuccesPending }),
    'evt_succes_pending',
    'lecture-annulee'
  );
  const refusSucces = await supprimerCompte(tokenSuccesPending, 'lecture-succeeded');
  noter(
    'suppression refusee si Stripe succeeded et commande en_attente',
    refusSucces.status === 409
      && refusSucces.json?.code === 'PAYMENT_SUCCEEDED_ORDER_PENDING',
    `${refusSucces.status}/${refusSucces.json?.code || ''}`
  );

  const uidProcessing = 'client-processing';
  const tokenProcessing = await creerSession(uidProcessing);
  const commandeProcessing = await ecrireCommande(uidProcessing);
  await payer(tokenProcessing, commandeProcessing);
  const tentativeProcessing = (await db.collection('commandes').doc(commandeProcessing).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeProcessing, { uid: uidProcessing, commandeId: commandeProcessing }),
    'evt_processing',
    'lecture-annulee'
  );
  const refusProcessing = await supprimerCompte(tokenProcessing, 'lecture-processing');
  noter(
    'suppression refusee si PaymentIntent processing',
    refusProcessing.status === 409
      && refusProcessing.json?.code === 'PAYMENT_IN_PROGRESS',
    `${refusProcessing.status}/${refusProcessing.json?.code || ''}`
  );

  const uidIndispo = 'client-stripe-indispo';
  const tokenIndispo = await creerSession(uidIndispo);
  const commandeIndispo = await ecrireCommande(uidIndispo);
  await payer(tokenIndispo, commandeIndispo);
  const tentativeIndispo = (await db.collection('commandes').doc(commandeIndispo).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeIndispo, { uid: uidIndispo, commandeId: commandeIndispo }),
    'evt_annulation_indispo',
    'lecture-annulee'
  );
  const refusIndispo = await supprimerCompte(tokenIndispo, 'lecture-indisponible');
  noter(
    'suppression refusee si Stripe indisponible',
    refusIndispo.status === 503,
    `${refusIndispo.status}/${refusIndispo.json?.code || ''}`
  );

  const uidMontant = 'client-montant-faux';
  const tokenMontant = await creerSession(uidMontant);
  const commandeMontant = await ecrireCommande(uidMontant);
  await payer(tokenMontant, commandeMontant);
  const tentativeMontant = (await db.collection('commandes').doc(commandeMontant).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeMontant, { uid: uidMontant, commandeId: commandeMontant }),
    'evt_annulation_montant',
    'lecture-annulee'
  );
  await db.collection('commandes').doc(commandeMontant).update({
    'paymentCreationAttempt.amountCents': 1,
  });
  const refusMontant = await supprimerCompte(tokenMontant, 'lecture-annulee');
  noter(
    'suppression refusee si montant incoherent',
    refusMontant.status === 409
      && refusMontant.json?.code === 'PAYMENT_CANCELLATION_UNCONFIRMED',
    `${refusMontant.status}/${refusMontant.json?.code || ''}`
  );

  const uidPromo = 'client-promo-active';
  const tokenPromo = await creerSession(uidPromo);
  const commandePromo = await ecrireCommande(uidPromo);
  await payer(tokenPromo, commandePromo);
  const tentativePromo = (await db.collection('commandes').doc(commandePromo).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativePromo, { uid: uidPromo, commandeId: commandePromo }),
    'evt_annulation_promo',
    'lecture-annulee'
  );
  await db.collection('commandes').doc(commandePromo).update({ codePromo: 'ACTIF10' });
  await db.collection('promo_codes').doc('ACTIF10').set({
    status: 'reserved',
    reservedByUid: uidPromo,
    reservedCommandeId: commandePromo,
    reservedAttemptId: tentativePromo.attemptId,
    reservedPaymentIntentId: tentativePromo.paymentIntentId,
  });
  const refusPromo = await supprimerCompte(tokenPromo, 'lecture-annulee');
  noter(
    'suppression refusee si reservation promo encore active',
    refusPromo.status === 409
      && refusPromo.json?.code === 'PAYMENT_RESERVATION_ACTIVE',
    `${refusPromo.status}/${refusPromo.json?.code || ''}`
  );

  const uidSuppression = 'client-suppression-annulee';
  const tokenSuppression = await creerSession(uidSuppression);
  const commandeSuppression = await ecrireCommande(uidSuppression);
  await payer(tokenSuppression, commandeSuppression);
  const tentativeSuppression = (await db.collection('commandes').doc(commandeSuppression).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeSuppression, { uid: uidSuppression, commandeId: commandeSuppression }),
    'evt_annulation_suppression',
    'lecture-annulee'
  );
  await db.collection('factures').doc('facture-suppression-annulee').set({
    commandeId: commandeSuppression,
    uid: uidSuppression,
    numero: 'F-SUPPRESSION-1',
  });
  const suppressionAnnule = await supprimerCompte(tokenSuppression, 'lecture-annulee');
  const commandeAnnuleConservee = await db.collection('commandes').doc(commandeSuppression).get();
  const evenementAnnulation = await db.collection('stripe_webhook_events').doc('evt_annulation_suppression').get();
  const factureSuppression = await db.collection('factures').doc('facture-suppression-annulee').get();
  const profilSuppression = await db.collection('users').doc(uidSuppression).get();
  noter(
    'suppression autorisee apres annulation Stripe confirmee',
    suppressionAnnule.status === 200
      && commandeAnnuleConservee.exists
      && commandeAnnuleConservee.data().statut === 'en_attente'
      && evenementAnnulation.exists
      && factureSuppression.exists
      && !profilSuppression.exists
      && await compteAuthExiste(uidSuppression) === false,
    `${suppressionAnnule.status}/${suppressionAnnule.json?.code || suppressionAnnule.json?.error || ''}`
  );

  const uidSucces = 'client-remplacement-succeeded';
  const tokenSucces = await creerSession(uidSucces);
  const commandeSucces = await ecrireCommande(uidSucces);
  await payer(tokenSucces, commandeSucces);
  const avantSucces = (await db.collection('commandes').doc(commandeSucces).get()).data();
  const refusSuccesPaiement = await payer(tokenSucces, commandeSucces, 'lecture-succeeded');
  const apresSucces = (await db.collection('commandes').doc(commandeSucces).get()).data();
  noter(
    'remplacement refuse si PaymentIntent succeeded',
    refusSuccesPaiement.status === 409
      && refusSuccesPaiement.json?.error === 'COMMANDE_DEJA_PAYEE'
      && apresSucces.paymentCreationAttempt.attemptId === avantSucces.paymentCreationAttempt.attemptId
      && apresSucces.stripePaymentIntentId === avantSucces.stripePaymentIntentId,
    `${refusSuccesPaiement.status}/${refusSuccesPaiement.json?.error || ''}`
  );

  const uidProcessingRetry = 'client-remplacement-processing';
  const tokenProcessingRetry = await creerSession(uidProcessingRetry);
  const commandeProcessingRetry = await ecrireCommande(uidProcessingRetry);
  await payer(tokenProcessingRetry, commandeProcessingRetry);
  const avantProcessing = (await db.collection('commandes').doc(commandeProcessingRetry).get()).data();
  const refusProcessingRetry = await payer(tokenProcessingRetry, commandeProcessingRetry, 'lecture-processing');
  const apresProcessing = (await db.collection('commandes').doc(commandeProcessingRetry).get()).data();
  noter(
    'remplacement refuse si PaymentIntent processing',
    refusProcessingRetry.status === 409
      && refusProcessingRetry.json?.error === 'PAIEMENT_EN_COURS'
      && apresProcessing.paymentCreationAttempt.attemptId === avantProcessing.paymentCreationAttempt.attemptId
      && apresProcessing.stripePaymentIntentId === avantProcessing.stripePaymentIntentId,
    `${refusProcessingRetry.status}/${refusProcessingRetry.json?.error || ''}`
  );

  const uidIndispoRetry = 'client-annulation-indisponible';
  const tokenIndispoRetry = await creerSession(uidIndispoRetry);
  const commandeIndispoRetry = await ecrireCommande(uidIndispoRetry);
  await payer(tokenIndispoRetry, commandeIndispoRetry);
  const avantIndispo = (await db.collection('commandes').doc(commandeIndispoRetry).get()).data();
  const refusIndispoRetry = await payer(tokenIndispoRetry, commandeIndispoRetry, 'lecture-indisponible');
  const apresIndispo = (await db.collection('commandes').doc(commandeIndispoRetry).get()).data();
  noter(
    'reprise refusee si annulation Stripe non confirmee',
    refusIndispoRetry.status >= 409
      && apresIndispo.paymentCreationAttempt.attemptId === avantIndispo.paymentCreationAttempt.attemptId
      && apresIndispo.stripePaymentIntentId === avantIndispo.stripePaymentIntentId
      && apresIndispo.paymentCreationAttempt.status === avantIndispo.paymentCreationAttempt.status,
    `${refusIndispoRetry.status}/${refusIndispoRetry.json?.error || ''}`
  );

  const uidRecover = 'client-recuperation';
  const tokenRecover = await creerSession(uidRecover);
  const commandeRecover = await ecrireCommande(uidRecover);
  await payer(tokenRecover, commandeRecover);
  const tentativeRecover = (await db.collection('commandes').doc(commandeRecover).get())
    .data().paymentCreationAttempt;
  await db.collection('commandes').doc(commandeRecover).update({
    'paymentCreationAttempt.status': 'uncertain',
  });
  const recuperation = await recupererPaiement(tokenRecover, commandeRecover);
  const apresRecuperation = (await db.collection('commandes').doc(commandeRecover).get()).data();
  noter(
    'recuperation d une tentative incertaine conserve le PaymentIntent initial',
    recuperation.status === 200
      && recuperation.json?.paymentIntentId === tentativeRecover.paymentIntentId
      && apresRecuperation.stripePaymentIntentId === tentativeRecover.paymentIntentId
      && apresRecuperation.paymentCreationAttempt.attemptId === tentativeRecover.attemptId,
    `${recuperation.status}/${recuperation.json?.error || recuperation.json?.paymentIntentId || ''}`
  );

  const uidRecoverAnnule = 'client-recuperation-annulee';
  const tokenRecoverAnnule = await creerSession(uidRecoverAnnule);
  const commandeRecoverAnnule = await ecrireCommande(uidRecoverAnnule);
  await payer(tokenRecoverAnnule, commandeRecoverAnnule);
  const tentativeRecoverAnnule = (await db.collection('commandes').doc(commandeRecoverAnnule).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeRecoverAnnule, { uid: uidRecoverAnnule, commandeId: commandeRecoverAnnule }),
    'evt_recover_annule',
    'lecture-annulee'
  );
  const avantRecoverAnnule = (await db.collection('commandes').doc(commandeRecoverAnnule).get()).data();
  const refusRecoverAnnule = await recupererPaiement(tokenRecoverAnnule, commandeRecoverAnnule, 'lecture-annulee');
  const apresRecoverAnnule = (await db.collection('commandes').doc(commandeRecoverAnnule).get()).data();
  noter(
    'recuperation refuse de remplacer un PaymentIntent annule',
    refusRecoverAnnule.status === 409
      && refusRecoverAnnule.json?.error === 'STATUT_TENTATIVE_NON_RECUPERABLE'
      && apresRecoverAnnule.stripePaymentIntentId === avantRecoverAnnule.stripePaymentIntentId
      && apresRecoverAnnule.paymentCreationAttempt.attemptId === avantRecoverAnnule.paymentCreationAttempt.attemptId,
    `${refusRecoverAnnule.status}/${refusRecoverAnnule.json?.error || ''}`
  );

  const casIncoherence = [
    ['uid incorrect', 'lecture-uid-incorrect'],
    ['commande incorrecte', 'lecture-commande-incorrecte'],
    ['attemptId incorrect', 'lecture-attempt-incorrect'],
    ['montant incorrect', 'lecture-montant-incorrect'],
    ['devise incorrecte', 'lecture-devise-usd'],
  ];
  for (const [nom, scenario] of casIncoherence) {
    const uidCas = `client-${scenario}`;
    const tokenCas = await creerSession(uidCas);
    const commandeCas = await ecrireCommande(uidCas);
    await payer(tokenCas, commandeCas);
    const avantCas = (await db.collection('commandes').doc(commandeCas).get()).data();
    const refusCas = await payer(tokenCas, commandeCas, scenario);
    const apresCas = (await db.collection('commandes').doc(commandeCas).get()).data();
    noter(
      `reprise refusee si ${nom}`,
      refusCas.status === 409
        && apresCas.paymentCreationAttempt.attemptId === avantCas.paymentCreationAttempt.attemptId
        && apresCas.stripePaymentIntentId === avantCas.stripePaymentIntentId
        && apresCas.paymentCreationAttempt.status === avantCas.paymentCreationAttempt.status,
      `${refusCas.status}/${refusCas.json?.error || ''}`
    );
  }

  const uidPiDifferent = 'client-pi-different';
  const tokenPiDifferent = await creerSession(uidPiDifferent);
  const commandePiDifferent = await ecrireCommande(uidPiDifferent);
  await payer(tokenPiDifferent, commandePiDifferent);
  await db.collection('commandes').doc(commandePiDifferent).update({
    'paymentCreationAttempt.paymentIntentId': 'pi_autre',
  });
  const avantPiDifferent = (await db.collection('commandes').doc(commandePiDifferent).get()).data();
  const refusPiDifferent = await payer(tokenPiDifferent, commandePiDifferent, 'lecture-annulee');
  const apresPiDifferent = (await db.collection('commandes').doc(commandePiDifferent).get()).data();
  noter(
    'reprise refusee si PaymentIntent different de la tentative',
    refusPiDifferent.status === 409
      && apresPiDifferent.paymentCreationAttempt.attemptId === avantPiDifferent.paymentCreationAttempt.attemptId
      && apresPiDifferent.stripePaymentIntentId === avantPiDifferent.stripePaymentIntentId
      && apresPiDifferent.paymentCreationAttempt.paymentIntentId === 'pi_autre',
    `${refusPiDifferent.status}/${refusPiDifferent.json?.error || ''}`
  );

  await db.collection('promo_codes').doc('REPRISE10').set({
    isActive: true,
    status: 'active',
    reduction: 10,
  });
  await db.collection('flash_sale_campaigns').doc('campagne-reprise-http').set({
    campaignId: 'campagne-reprise-http',
    flashId: 'flash-campagne-reprise-http',
    status: 'active',
    published: true,
    dureeHeures: 2,
    endTimestamp: Date.now() + 60 * 60 * 1000,
    produitsDetail: [{
      productId: '101',
      nom: 'DUBAI OUD ROYAL',
      contenance: '30ml',
      prixNormal: 59.99,
      prixFlash: 49.99,
      quotaInitial: 3,
      quantiteReservee: 0,
      quantiteConsommee: 0,
      flashId: 'ligne-campagne-reprise-http-101-30ml',
    }],
    createdAt: new Date(),
    createdBy: 'test-reprise',
    updatedAt: new Date(),
    closedAt: null,
    closedBy: null,
  });
  const uidFlash = 'client-reprise-flash';
  const tokenFlash = await creerSession(uidFlash);
  sequence += 1;
  const commandeFlash = `cmd-annulation-${sequence}`;
  await db.collection('commandes').doc(commandeFlash).set({
    userId: uidFlash,
    statut: 'en_attente',
    temp: false,
    articles: [{
      productId: '101',
      contenance: '30ml',
      quantite: 1,
      estVenteFlash: true,
      campaignId: 'campagne-reprise-http',
      prixFlash: 49.99,
    }],
    total: 49.99,
  });
  const paiementFlash = await payer(tokenFlash, commandeFlash, null, 'REPRISE10');
  const tentativeFlash = (await db.collection('commandes').doc(commandeFlash).get())
    .data().paymentCreationAttempt;
  await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeFlash, { uid: uidFlash, commandeId: commandeFlash }),
    'evt_flash_annule',
    'lecture-annulee'
  );
  const repriseFlash = await payer(tokenFlash, commandeFlash, 'lecture-annulee', 'REPRISE10');
  const apresRepriseFlash = (await db.collection('commandes').doc(commandeFlash).get()).data();
  const reservationNouvelle = (await db.collection('flash_sale_reservations')
    .doc(apresRepriseFlash.paymentCreationAttempt.attemptId).get()).data();
  const promoApresReprise = (await db.collection('promo_codes').doc('REPRISE10').get()).data();
  const ancienWebhookFlash = await envoyerWebhook(
    'payment_intent.canceled',
    intentDe(tentativeFlash, { uid: uidFlash, commandeId: commandeFlash }),
    'evt_flash_ancien',
    'lecture-annulee'
  );
  const reservationApresAncien = (await db.collection('flash_sale_reservations')
    .doc(apresRepriseFlash.paymentCreationAttempt.attemptId).get()).data();
  const promoApresAncien = (await db.collection('promo_codes').doc('REPRISE10').get()).data();
  const commandeApresAncien = (await db.collection('commandes').doc(commandeFlash).get()).data();
  noter(
    'ancien webhook ne touche pas la nouvelle reservation promo et flash',
    paiementFlash.status === 200
      && repriseFlash.status === 200
      && ancienWebhookFlash.status === 200
      && reservationNouvelle?.status === 'reserved'
      && reservationApresAncien?.status === 'reserved'
      && reservationApresAncien?.attemptId === apresRepriseFlash.paymentCreationAttempt.attemptId
      && promoApresReprise?.status === 'reserved'
      && promoApresAncien?.status === 'reserved'
      && promoApresAncien?.reservedAttemptId === apresRepriseFlash.paymentCreationAttempt.attemptId
      && commandeApresAncien.paymentCreationAttempt.attemptId === apresRepriseFlash.paymentCreationAttempt.attemptId
      && commandeApresAncien.stripePaymentIntentId === apresRepriseFlash.stripePaymentIntentId,
    `${paiementFlash.status}/${repriseFlash.status}/${repriseFlash.json?.error || ''}/${ancienWebhookFlash.status}`
  );

  const uidCreated = 'client-created-annule';
  const tokenCreated = await creerSession(uidCreated);
  await db.collection('emailContactVerifications').doc(uidCreated).set({ code: '123456' });
  const commandeCreated = await ecrireCommande(uidCreated);
  await payer(tokenCreated, commandeCreated);
  const avantCreated = (await db.collection('commandes').doc(commandeCreated).get()).data();
  await db.collection('factures').doc('facture-created-annule').set({
    commandeId: commandeCreated,
    uid: uidCreated,
    numero: 'F-CREATED-1',
  });
  const suppressionCreated = await supprimerCompte(tokenCreated, 'lecture-annulee');
  const apresCreated = await db.collection('commandes').doc(commandeCreated).get();
  const profilCreated = await db.collection('users').doc(uidCreated).get();
  const verificationCreated = await db.collection('emailContactVerifications').doc(uidCreated).get();
  const factureCreated = await db.collection('factures').doc('facture-created-annule').get();
  noter(
    'suppression autorisee si tentative created et Stripe canceled',
    suppressionCreated.status === 200
      && avantCreated.paymentCreationAttempt.status === 'created'
      && apresCreated.exists
      && apresCreated.data().statut === 'en_attente'
      && apresCreated.data().stripePaymentIntentId === avantCreated.stripePaymentIntentId
      && apresCreated.data().paymentCreationAttempt.status === 'canceled'
      && apresCreated.data().paymentCreationAttempt.attemptId === avantCreated.paymentCreationAttempt.attemptId
      && !profilCreated.exists
      && !verificationCreated.exists
      && factureCreated.exists
      && await compteAuthExiste(uidCreated) === false,
    `${suppressionCreated.status}/${suppressionCreated.json?.code || ''}/${apresCreated.data()?.paymentCreationAttempt?.status}`
  );

  const uidCreatedSucces = 'client-created-succeeded';
  const tokenCreatedSucces = await creerSession(uidCreatedSucces);
  const commandeCreatedSucces = await ecrireCommande(uidCreatedSucces);
  await payer(tokenCreatedSucces, commandeCreatedSucces);
  const avantCreatedSucces = (await db.collection('commandes').doc(commandeCreatedSucces).get()).data();
  const refusCreatedSucces = await supprimerCompte(tokenCreatedSucces, 'lecture-succeeded');
  const apresCreatedSucces = (await db.collection('commandes').doc(commandeCreatedSucces).get()).data();
  noter(
    'suppression refusee si tentative created et Stripe succeeded',
    refusCreatedSucces.status === 409
      && refusCreatedSucces.json?.code === 'PAYMENT_SUCCEEDED_ORDER_PENDING'
      && apresCreatedSucces.paymentCreationAttempt.status === 'created'
      && apresCreatedSucces.stripePaymentIntentId === avantCreatedSucces.stripePaymentIntentId
      && await compteAuthExiste(uidCreatedSucces) === true
      && (await db.collection('users').doc(uidCreatedSucces).get()).exists,
    `${refusCreatedSucces.status}/${refusCreatedSucces.json?.code || ''}`
  );

  const uidCreatedProcessing = 'client-created-processing';
  const tokenCreatedProcessing = await creerSession(uidCreatedProcessing);
  const commandeCreatedProcessing = await ecrireCommande(uidCreatedProcessing);
  await payer(tokenCreatedProcessing, commandeCreatedProcessing);
  const avantCreatedProcessing = (await db.collection('commandes').doc(commandeCreatedProcessing).get()).data();
  const refusCreatedProcessing = await supprimerCompte(tokenCreatedProcessing, 'lecture-processing');
  const apresCreatedProcessing = (await db.collection('commandes').doc(commandeCreatedProcessing).get()).data();
  noter(
    'suppression refusee si tentative created et Stripe processing',
    refusCreatedProcessing.status === 409
      && refusCreatedProcessing.json?.code === 'PAYMENT_IN_PROGRESS'
      && apresCreatedProcessing.paymentCreationAttempt.status === 'created'
      && apresCreatedProcessing.paymentCreationAttempt.attemptId === avantCreatedProcessing.paymentCreationAttempt.attemptId
      && await compteAuthExiste(uidCreatedProcessing) === true,
    `${refusCreatedProcessing.status}/${refusCreatedProcessing.json?.code || ''}`
  );

  const uidIndispoCreated = 'client-created-indispo';
  const tokenIndispoCreated = await creerSession(uidIndispoCreated);
  const commandeIndispoCreated = await ecrireCommande(uidIndispoCreated);
  await payer(tokenIndispoCreated, commandeIndispoCreated);
  await db.collection('factures').doc('facture-created-indispo').set({
    commandeId: commandeIndispoCreated,
    uid: uidIndispoCreated,
  });
  const avantIndispoCreated = (await db.collection('commandes').doc(commandeIndispoCreated).get()).data();
  const refusIndispoCreated = await supprimerCompte(tokenIndispoCreated, 'lecture-indisponible');
  const apresIndispoCreated = (await db.collection('commandes').doc(commandeIndispoCreated).get()).data();
  noter(
    'suppression refusee si Stripe indisponible et donnees intactes',
    refusIndispoCreated.status === 503
      && apresIndispoCreated.paymentCreationAttempt.status === avantIndispoCreated.paymentCreationAttempt.status
      && apresIndispoCreated.stripePaymentIntentId === avantIndispoCreated.stripePaymentIntentId
      && (await db.collection('users').doc(uidIndispoCreated).get()).exists
      && (await db.collection('commandes').doc(commandeIndispoCreated).get()).exists
      && (await db.collection('factures').doc('facture-created-indispo').get()).exists
      && await compteAuthExiste(uidIndispoCreated) === true,
    `${refusIndispoCreated.status}/${refusIndispoCreated.json?.code || ''}`
  );

  for (const [nom, scenario] of [
    ['metadata uid', 'lecture-uid-incorrect'],
    ['metadata commande', 'lecture-commande-incorrecte'],
    ['metadata attemptId', 'lecture-attempt-incorrect'],
  ]) {
    const uidMeta = `client-delete-${scenario}`;
    const tokenMeta = await creerSession(uidMeta);
    const commandeMeta = await ecrireCommande(uidMeta);
    await payer(tokenMeta, commandeMeta);
    const avantMeta = (await db.collection('commandes').doc(commandeMeta).get()).data();
    const refusMeta = await supprimerCompte(tokenMeta, scenario);
    const apresMeta = (await db.collection('commandes').doc(commandeMeta).get()).data();
    noter(
      `suppression refusee si ${nom}`,
      refusMeta.status === 409
        && refusMeta.json?.code === 'PAYMENT_CANCELLATION_UNCONFIRMED'
        && apresMeta.paymentCreationAttempt.status === 'created'
        && apresMeta.paymentCreationAttempt.attemptId === avantMeta.paymentCreationAttempt.attemptId
        && apresMeta.stripePaymentIntentId === avantMeta.stripePaymentIntentId
        && await compteAuthExiste(uidMeta) === true,
      `${refusMeta.status}/${refusMeta.json?.code || ''}`
    );
  }

  for (const [nom, scenario] of [
    ['montant', 'lecture-montant-incorrect'],
    ['devise', 'lecture-devise-usd'],
  ]) {
    const uidMontantDelete = `client-delete-${scenario}`;
    const tokenMontantDelete = await creerSession(uidMontantDelete);
    const commandeMontantDelete = await ecrireCommande(uidMontantDelete);
    await payer(tokenMontantDelete, commandeMontantDelete);
    const avantMontantDelete = (await db.collection('commandes').doc(commandeMontantDelete).get()).data();
    const refusMontantDelete = await supprimerCompte(tokenMontantDelete, scenario);
    const apresMontantDelete = (await db.collection('commandes').doc(commandeMontantDelete).get()).data();
    noter(
      `suppression refusee si ${nom} incoherent`,
      refusMontantDelete.status === 409
        && refusMontantDelete.json?.code === 'PAYMENT_CANCELLATION_UNCONFIRMED'
        && apresMontantDelete.paymentCreationAttempt.status === avantMontantDelete.paymentCreationAttempt.status
        && apresMontantDelete.stripePaymentIntentId === avantMontantDelete.stripePaymentIntentId,
      `${refusMontantDelete.status}/${refusMontantDelete.json?.code || ''}`
    );
  }

  const uidPromoCreated = 'client-promo-created';
  const tokenPromoCreated = await creerSession(uidPromoCreated);
  const commandePromoCreated = await ecrireCommande(uidPromoCreated);
  await payer(tokenPromoCreated, commandePromoCreated);
  const tentativePromoCreated = (await db.collection('commandes').doc(commandePromoCreated).get())
    .data().paymentCreationAttempt;
  await db.collection('commandes').doc(commandePromoCreated).update({ codePromo: 'BLOQUE10' });
  await db.collection('promo_codes').doc('BLOQUE10').set({
    status: 'reserved',
    reservedByUid: uidPromoCreated,
    reservedCommandeId: commandePromoCreated,
    reservedAttemptId: tentativePromoCreated.attemptId,
  });
  const refusPromoCreated = await supprimerCompte(tokenPromoCreated, 'lecture-annulee');
  const promoCreatedApres = (await db.collection('promo_codes').doc('BLOQUE10').get()).data();
  const commandePromoApres = (await db.collection('commandes').doc(commandePromoCreated).get()).data();
  noter(
    'suppression refusee si reservation promo active et tentative created',
    refusPromoCreated.status === 409
      && refusPromoCreated.json?.code === 'PAYMENT_RESERVATION_ACTIVE'
      && promoCreatedApres.status === 'reserved'
      && promoCreatedApres.reservedAttemptId === tentativePromoCreated.attemptId
      && commandePromoApres.paymentCreationAttempt.status === 'created'
      && await compteAuthExiste(uidPromoCreated) === true,
    `${refusPromoCreated.status}/${refusPromoCreated.json?.code || ''}`
  );

  const uidFlashCreated = 'client-flash-created';
  const tokenFlashCreated = await creerSession(uidFlashCreated);
  sequence += 1;
  const commandeFlashCreated = `cmd-annulation-${sequence}`;
  await db.collection('commandes').doc(commandeFlashCreated).set({
    userId: uidFlashCreated,
    statut: 'en_attente',
    temp: false,
    articles: [{
      productId: '101',
      contenance: '30ml',
      quantite: 1,
      estVenteFlash: true,
      campaignId: 'campagne-reprise-http',
      prixFlash: 49.99,
    }],
    total: 49.99,
  });
  const paiementFlashCreated = await payer(tokenFlashCreated, commandeFlashCreated);
  const tentativeFlashCreated = (await db.collection('commandes').doc(commandeFlashCreated).get())
    .data().paymentCreationAttempt;
  const reservationFlashCreated = await db.collection('flash_sale_reservations')
    .doc(tentativeFlashCreated.attemptId).get();
  const refusFlashCreated = await supprimerCompte(tokenFlashCreated, 'lecture-annulee');
  const reservationFlashApres = await db.collection('flash_sale_reservations')
    .doc(tentativeFlashCreated.attemptId).get();
  const commandeFlashApres = (await db.collection('commandes').doc(commandeFlashCreated).get()).data();
  noter(
    'suppression refusee si reservation flash active et tentative created',
    paiementFlashCreated.status === 200
      && reservationFlashCreated.exists
      && reservationFlashCreated.data().status === 'reserved'
      && refusFlashCreated.status === 409
      && refusFlashCreated.json?.code === 'PAYMENT_RESERVATION_ACTIVE'
      && reservationFlashApres.data().status === 'reserved'
      && reservationFlashApres.data().attemptId === tentativeFlashCreated.attemptId
      && commandeFlashApres.paymentCreationAttempt.status === 'created'
      && await compteAuthExiste(uidFlashCreated) === true,
    `${paiementFlashCreated.status}/${refusFlashCreated.status}/${refusFlashCreated.json?.code || ''}`
  );

  const echecs = resultats.filter((item) => !item.ok).length;
  console.log(`\n${resultats.length - echecs} reussis, ${echecs} echec(s).`);
  if (echecs > 0) process.exitCode = 1;
} catch (error) {
  if (!resultats.some((item) => item.nom === error.message && !item.ok)) {
    console.error(error);
  }
  const extrait = journal.join('').replace(/sk_[A-Za-z0-9_]+/g, 'sk_[masque]');
  if (extrait.trim()) console.error(extrait.slice(-2500));
  console.error(`\n${resultats.filter((item) => item.ok).length} reussis, echec rencontre.`);
  process.exitCode = 1;
} finally {
  await arreterServeur(enfant);
}
