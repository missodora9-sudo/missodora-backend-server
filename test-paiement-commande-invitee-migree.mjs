// Test HTTP du cycle de paiement d'une commande invitÃƒÆ’Ã‚Â©e migrÃƒÆ’Ã‚Â©e.
// Emulateurs locaux demo-no-project et simulateur Stripe uniquement.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import Stripe from 'stripe';

process.env.METADATA_SERVER_DETECTION = 'none';
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const dossier = path.dirname(fileURLToPath(import.meta.url));
const secretWebhook = 'whsec_test_missodora_paiement_migre';
const stripeFactice = 'sk_test_missodora_paiement_migre_not_a_real_key';
const stripeOutil = new Stripe(stripeFactice);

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
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  arret('GOOGLE_APPLICATION_CREDENTIALS est present.');
}

const PORT_SUITE = '10003';
const port = PORT_SUITE;
const urlSuite = `http://127.0.0.1:${port}`;

const resultats = [];
let enfant = null;
let db = null;
let auth = null;
let journal = [];

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? 'OK  ' : 'ECHEC'} ${nom}${detail ? ` ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â ${detail}` : ''}`);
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
async function appel(methode, chemin, { token, body, session, scenario } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (session) {
    headers['X-Guest-Session-Id'] = session.guestSessionId;
    headers['X-Guest-Session-Secret'] = session.guestSessionSecret;
  }
  if (scenario) headers['x-missodora-stripe-scenario'] = scenario;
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

async function telechargerFacture(token, commandeId) {
  const response = await fetch(`${urlSuite}/factures/${encodeURIComponent(commandeId)}/telecharger`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    contentType: String(response.headers.get('content-type') || ''),
    buffer,
  };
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
      const json = await response.json();
      const journalCourant = journal.join('');
      if (
        response.ok &&
        enfantSuiteVivant() &&
        journalCourant.includes(`Server running on port ${port}`) &&
        Number(json.port) === Number(port)
      ) {
        return json;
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
    METADATA_SERVER_DETECTION: 'none',
    MISSODORA_ENV: 'test',
    MISSODORA_STRIPE_SIMULE: 'emulator',
    GCLOUD_PROJECT: 'demo-no-project',
    GOOGLE_CLOUD_PROJECT: 'demo-no-project',
    FIREBASE_PROJECT_ID: 'demo-no-project',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8180',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9199',
    STRIPE_SECRET_KEY: stripeFactice,
    STRIPE_WEBHOOK_SECRET: secretWebhook,
    PORT: PORT_SUITE,
    MISSODORA_LIMITE_INVITE_CREATION_MAX: '200',
    MISSODORA_LIMITE_INVITE_REQUETES_MAX: '2000',
    MISSODORA_LIMITE_INVITE_SECRET_MAX: '80',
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

function textePdf(buffer) {
  const brut = buffer.toString('latin1');
  const morceaux = [];
  const motif = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match = motif.exec(brut);
  while (match) {
    const donnees = Buffer.from(match[1], 'latin1');
    let contenu = '';
    try {
      contenu = zlib.inflateSync(donnees).toString('latin1');
    } catch {
      contenu = donnees.toString('latin1');
    }
    const hex = [...contenu.matchAll(/<([0-9A-Fa-f]+)>/g)]
      .filter((item) => item[1].length % 2 === 0)
      .map((item) => Buffer.from(item[1], 'hex').toString('latin1'));
    morceaux.push(contenu, hex.join(''));
    match = motif.exec(brut);
  }
  return morceaux.join('\n');
}

function intentDe(tentative, { uid, commandeId, recu }) {
  return {
    id: `pi_sim_${tentative.attemptId}`,
    object: 'payment_intent',
    amount: tentative.amountCents,
    amount_received: recu,
    currency: 'eur',
    status: 'succeeded',
    metadata: {
      uid,
      commandeId,
      attemptId: tentative.attemptId,
      generation: tentative.generation,
      incarnation: tentative.incarnation,
    },
  };
}

async function envoyerWebhook(paymentIntent, eventId) {
  const evenement = {
    id: eventId,
    object: 'event',
    type: 'payment_intent.succeeded',
    data: { object: paymentIntent },
  };
  const payload = JSON.stringify(evenement);
  const signature = stripeOutil.webhooks.generateTestHeaderString({
    payload,
    secret: secretWebhook,
  });
  stripeOutil.webhooks.constructEvent(payload, signature, secretWebhook);
  const response = await fetch(`${urlSuite}/webhook/stripe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': signature,
      'x-missodora-stripe-scenario': 'lecture-succeeded',
    },
    body: payload,
  });
  const texte = await response.text();
  let json = null;
  try {
    json = texte ? JSON.parse(texte) : null;
  } catch {
    json = { raw: texte };
  }
  return { status: response.status, json, texte };
}

const articleValide = {
  productId: '101',
  contenance: '100ml',
  quantite: 1,
};

const adresseLivraison = {
  adresse: '12 rue des Lilas',
  ville: 'Saint-Priest',
  codePostal: '69800',
};

const clientSnapshotA = {
  prenom: 'Camille',
  nom: 'Martin',
  email: 'paiement-migre-a@test.local',
  telephone: '0600000001',
};

async function lireCommande(commandeId) {
  const snap = await db.collection('commandes').doc(commandeId).get();
  return snap.exists ? snap.data() : null;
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
  const sante = await attendreSante();
  noter(
    'serveur enfant local sur 10003',
    sante?.status === 'OK' && Number(sante.port) === 10003,
    `environment=${sante?.environment || ''}`,
  );
  noter(
    'journal sans appel Stripe reel',
    !journal.join('').includes('api.stripe.com'),
  );

  const sessionReponse = await appel('POST', '/invite/sessions', { body: {} });
  noter('A creation session 201', sessionReponse.status === 201);
  const session = {
    guestSessionId: sessionReponse.json?.guestSessionId,
    guestSessionSecret: sessionReponse.json?.guestSessionSecret,
  };
  noter(
    'A session fournit id et secret en memoire',
    Boolean(session.guestSessionId && session.guestSessionSecret),
  );

  const creation = await appel('POST', '/invite/commandes', {
    session,
    body: { clientOrderKey: 'paiement-migre-1', articles: [articleValide] },
  });
  noter(
    'A creation commande invitee 201',
    creation.status === 201 && Boolean(creation.json?.guestOrderId),
    `status=${creation.status}`,
  );
  noter(
    'A montant serveur 14999',
    creation.json?.montantIndicatifCents === 14999,
    `montant=${creation.json?.montantIndicatifCents}`,
  );

  const uidA = 'paiement-migre-a';
  const uidB = 'paiement-migre-b';
  try {
    await auth.getUser(uidA);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    await auth.createUser({ uid: uidA, email: 'paiement-migre-a@test.local' });
  }

  await db.collection('users').doc(uidA).set({
    email: 'paiement-migre-a@test.local',
    verifiedContactEmail: 'paiement-migre-a@test.local',
    emailContactVerified: true,
    prenom: 'Camille',
    nom: 'Martin',
    telephone: '0600000001',
  });
  await db.collection('users').doc(uidB).set({
    email: 'paiement-migre-b@test.local',
    verifiedContactEmail: 'paiement-migre-b@test.local',
    emailContactVerified: true,
    prenom: 'Louis',
    nom: 'Bernard',
    telephone: '0600000002',
  });
  const tokenB = await jetonAvecGeneration(uidB, 'paiement-migre-b@test.local');

  await attendreCreationDistincte(uidA);
  const tokenAInitial = await jetonPour(uidA, 'paiement-migre-a@test.local');
  const initialisationGenerationA = await appel('POST', '/account/generation', {
    token: tokenAInitial,
    body: {},
  });
  const tokenA = await jetonPour(uidA, 'paiement-migre-a@test.local');
  const chargeA = decoderChargeUtile(tokenA);
  const generationASnap = await db.collection('generations_actives').doc(uidA).get();
  const generationA = generationASnap.data() || {};

  noter(
    'A generation initialisee avec claims renouveles',
    (initialisationGenerationA.status === 200 || initialisationGenerationA.status === 201)
      && generationASnap.exists
      && generationA.etat === 'active'
      && generationA.claimEcrit === true
      && Boolean(chargeA.missodoraGeneration)
      && Boolean(chargeA.missodoraIncarnation)
      && chargeA.missodoraGeneration === generationA.generation
      && chargeA.missodoraIncarnation === generationA.incarnation,
    `status=${initialisationGenerationA.status} code=${initialisationGenerationA.json?.code || initialisationGenerationA.json?.error || ''}`,
  );
  noter('B comptes A et B prepares avec profil de paiement', Boolean(tokenA && tokenB));

  const migration = await appel('POST', '/commandes/migration-session', {
    token: tokenA,
    body: {
      guestSessionId: session.guestSessionId,
      guestSessionSecret: session.guestSessionSecret,
    },
  });
  const commandeId = migration.json?.commandes?.[0]?.commandeId;
  noter(
    'B migration vers A 201',
    migration.status === 201 && Boolean(commandeId),
    `status=${migration.status}`,
  );
  let commande = await lireCommande(commandeId);
  noter('B userId correspond a A', commande?.userId === uidA, `userId=${commande?.userId || ''}`);
  noter('B statut initial payable', commande?.statut === 'en_attente');

  await db.collection('commandes').doc(commandeId).update({
    adresseLivraison,
    clientSnapshot: clientSnapshotA,
    provenance: 'MissOdora',
  });
  commande = await lireCommande(commandeId);
  noter(
    'C adresse et snapshot enregistres',
    commande?.adresseLivraison?.adresse === adresseLivraison.adresse
      && commande?.adresseLivraison?.ville === adresseLivraison.ville
      && commande?.adresseLivraison?.codePostal === adresseLivraison.codePostal
      && commande?.clientSnapshot?.prenom === clientSnapshotA.prenom
      && commande?.clientSnapshot?.nom === clientSnapshotA.nom
      && commande?.clientSnapshot?.email === clientSnapshotA.email
      && commande?.clientSnapshot?.telephone === clientSnapshotA.telephone
      && commande?.provenance === 'MissOdora',
  );
  noter('C userId toujours A apres coordonnees', commande?.userId === uidA);

  const paiementA = await appel('POST', '/create-payment-intent', {
    token: tokenA,
    body: { commandeId, expectedAmount: 14999 },
  });
  noter(
    'D paiement A 200',
    paiementA.status === 200 && Boolean(paiementA.json?.paymentIntentId),
    `status=${paiementA.status} error=${paiementA.json?.error || ''}`,
  );
  noter(
    'D montant recalcule 14999',
    paiementA.json?.montantRecalcule === 14999,
    `montant=${paiementA.json?.montantRecalcule}`,
  );
  commande = await lireCommande(commandeId);
  const tentativeA = commande?.paymentCreationAttempt || {};
  noter(
    'D amountCents coherent',
    tentativeA.amountCents === 14999 && tentativeA.amountCents === paiementA.json?.montantRecalcule,
  );
  noter(
    'D PaymentIntent simule',
    String(paiementA.json?.paymentIntentId || '').startsWith('pi_sim_')
      && paiementA.json?.paymentIntentId === `pi_sim_${tentativeA.attemptId}`
      && commande?.stripePaymentIntentId === paiementA.json?.paymentIntentId,
    `intent=${paiementA.json?.paymentIntentId || ''}`,
  );
  noter('D userId reste A', commande?.userId === uidA);
  const snapshotApresPaiementA = {
    userId: commande.userId,
    statut: commande.statut,
    stripePaymentIntentId: commande.stripePaymentIntentId,
    amountCents: tentativeA.amountCents,
    attemptId: tentativeA.attemptId,
  };

  const paiementB = await appel('POST', '/create-payment-intent', {
    token: tokenB,
    body: { commandeId, expectedAmount: 14999 },
  });
  noter(
    'E refus paiement B 403',
    paiementB.status === 403 && paiementB.json?.error === 'COMMANDE_NON_AUTORISEE',
    `status=${paiementB.status} error=${paiementB.json?.error || ''}`,
  );
  commande = await lireCommande(commandeId);
  noter(
    'E commande inchangee apres refus B',
    commande?.userId === snapshotApresPaiementA.userId
      && commande?.statut === snapshotApresPaiementA.statut
      && commande?.stripePaymentIntentId === snapshotApresPaiementA.stripePaymentIntentId
      && commande?.paymentCreationAttempt?.amountCents === snapshotApresPaiementA.amountCents
      && commande?.paymentCreationAttempt?.attemptId === snapshotApresPaiementA.attemptId,
  );

  const recoverA = await appel('POST', '/recover-payment-intent', {
    token: tokenA,
    body: { commandeId },
  });
  noter(
    'F recover A 200',
    recoverA.status === 200
      && recoverA.json?.paymentIntentId === snapshotApresPaiementA.stripePaymentIntentId
      && recoverA.json?.montantRecalcule === 14999
      && recoverA.json?.recovered === true,
    `status=${recoverA.status} error=${recoverA.json?.error || ''}`,
  );
  commande = await lireCommande(commandeId);
  noter(
    'F recover conserve montant et proprietaire',
    commande?.userId === uidA
      && commande?.stripePaymentIntentId === snapshotApresPaiementA.stripePaymentIntentId
      && commande?.paymentCreationAttempt?.amountCents === 14999
      && commande?.statut === 'en_attente',
  );

  const recoverB = await appel('POST', '/recover-payment-intent', {
    token: tokenB,
    body: { commandeId },
  });
  noter(
    'F refus recover B 403',
    recoverB.status === 403 && recoverB.json?.error === 'COMMANDE_NON_AUTORISEE',
    `status=${recoverB.status} error=${recoverB.json?.error || ''}`,
  );
  commande = await lireCommande(commandeId);
  noter(
    'F commande inchangee apres refus recover B',
    commande?.userId === uidA
      && commande?.stripePaymentIntentId === snapshotApresPaiementA.stripePaymentIntentId
      && commande?.paymentCreationAttempt?.attemptId === snapshotApresPaiementA.attemptId,
  );

  const intentSucces = intentDe(tentativeA, {
    uid: uidA,
    commandeId,
    recu: tentativeA.amountCents,
  });
  const eventId = `evt_paiement_migre_succes_${Date.now()}`;
  const webhook1 = await envoyerWebhook(intentSucces, eventId);
  noter(
    'G webhook signe accepte',
    webhook1.status === 200 && webhook1.json?.received === true,
    `status=${webhook1.status}`,
  );
  commande = await lireCommande(commandeId);
  noter('G statut paye', commande?.statut === 'pay\u00e9e', 'statut=' + (commande?.statut || ''));
  noter(
    'G montant recu coherent',
    commande?.montantRecalcule === 14999
      && commande?.paymentCreationAttempt?.amountCents === 14999
      && commande?.stripePaymentStatus === 'succeeded',
  );
  noter('G userId reste A', commande?.userId === uidA);
  const eventSnap1 = await db.collection('stripe_webhook_events').doc(eventId).get();
  noter(
    'G evenement webhook traite',
    eventSnap1.exists && eventSnap1.data()?.status === 'processed',
    `status=${eventSnap1.data()?.status || ''}`,
  );

  const facturesApresPremier = await db.collection('factures').where('orderId', '==', commandeId).get();
  const factureAvantRejeu = await db.collection('factures').doc(commandeId).get();
  noter(
    'G une facture creee apres webhook',
    factureAvantRejeu.exists
      && factureAvantRejeu.data()?.uid === uidA
      && factureAvantRejeu.data()?.status === 'ready'
      && facturesApresPremier.size === 1,
    `factures=${facturesApresPremier.size} status=${factureAvantRejeu.data()?.status || ''}`,
  );
  const numeroFacture = factureAvantRejeu.data()?.invoiceNumber;
  const statutApresPaiement = commande.statut;
  const montantApresPaiement = commande.montantRecalcule;

  const webhook2 = await envoyerWebhook(intentSucces, eventId);
  noter(
    'H rejeu webhook 200',
    webhook2.status === 200 && webhook2.json?.received === true,
    `status=${webhook2.status}`,
  );
  commande = await lireCommande(commandeId);
  const eventSnap2 = await db.collection('stripe_webhook_events').doc(eventId).get();
  const facturesApresRejeu = await db.collection('factures').where('orderId', '==', commandeId).get();
  const factureApresRejeu = await db.collection('factures').doc(commandeId).get();
  noter(
    'H aucun double traitement',
    commande?.statut === statutApresPaiement
      && commande?.montantRecalcule === montantApresPaiement
      && commande?.userId === uidA
      && eventSnap2.data()?.status === 'processed'
      && facturesApresRejeu.size === 1
      && factureApresRejeu.data()?.invoiceNumber === numeroFacture,
    `factures=${facturesApresRejeu.size}`,
  );

  const pdfA = await telechargerFacture(tokenA, commandeId);
  const pdfTexte = textePdf(pdfA.buffer);
  noter('I telechargement A 200', pdfA.status === 200, `status=${pdfA.status}`);
  noter(
    'I Content-Type PDF',
    pdfA.contentType.toLowerCase().includes('application/pdf'),
    `contentType=${pdfA.contentType}`,
  );
  noter(
    'I signature PDF et contenu non vide',
    pdfA.buffer.length > 0 && pdfA.buffer.subarray(0, 4).toString('latin1') === '%PDF',
    `taille=${pdfA.buffer.length}`,
  );
  noter(
    'I PDF correspond a la commande et au client A',
    pdfTexte.includes(String(numeroFacture || ''))
      && pdfTexte.includes(String(commandeId))
      && pdfTexte.includes('Camille')
      && pdfTexte.includes('Martin')
      && pdfTexte.includes('Lilas')
      && factureApresRejeu.data()?.uid === uidA
      && factureApresRejeu.data()?.orderId === commandeId,
  );

  const factureAvantRefusB = factureApresRejeu.data();
  const commandeAvantRefusB = await lireCommande(commandeId);
  const pdfB = await telechargerFacture(tokenB, commandeId);
  noter('I refus telechargement B 404', pdfB.status === 404, `status=${pdfB.status}`);
  const factureApresRefusB = await db.collection('factures').doc(commandeId).get();
  const commandeApresRefusB = await lireCommande(commandeId);
  noter(
    'I refus B ne modifie ni facture ni commande',
    factureApresRefusB.data()?.invoiceNumber === factureAvantRefusB.invoiceNumber
      && factureApresRefusB.data()?.uid === uidA
      && factureApresRefusB.data()?.status === factureAvantRefusB.status
      && commandeApresRefusB?.userId === commandeAvantRefusB.userId
      && commandeApresRefusB?.statut === commandeAvantRefusB.statut
      && commandeApresRefusB?.stripePaymentIntentId === commandeAvantRefusB.stripePaymentIntentId,
  );

  const commandesB = await db.collection('commandes').where('userId', '==', uidB).get();
  const attributions = await db.collection('attributions_commandes_invitees').get();
  const attributionCommande = attributions.docs
    .map((docSnap) => docSnap.data() || {})
    .filter((data) => data.commandeId === commandeId);
  noter('J proprietaire final A', commandeApresRefusB?.userId === uidA);
  noter('J statut paye', commandeApresRefusB?.statut === 'pay\u00e9e');
  noter(
    'J montant coherent',
    commandeApresRefusB?.montantRecalcule === 14999
      && commandeApresRefusB?.paymentCreationAttempt?.amountCents === 14999,
  );
  noter(
    'J PaymentIntent associe',
    commandeApresRefusB?.stripePaymentIntentId === snapshotApresPaiementA.stripePaymentIntentId,
  );
  noter(
    'J evenement traite une seule fois',
    eventSnap2.exists && eventSnap2.data()?.status === 'processed' && eventSnap2.data()?.commandeId === commandeId,
  );
  noter('J une seule facture', facturesApresRejeu.size === 1 && factureApresRefusB.exists);
  noter(
    'J aucune attribution a B',
    commandesB.size === 0
      && attributionCommande.length === 1
      && attributionCommande[0].uid === uidA,
    `commandesB=${commandesB.size} attributions=${attributionCommande.length}`,
  );

  await arreterServeur();
  noter('port 10003 libere', !(await portSuiteOccupe()));

  const reussis = resultats.filter((item) => item.ok).length;
  console.log(`RESULTAT ${reussis}/${resultats.length}`);
} catch (error) {
  console.error('ECHEC TEST', error.message);
  try {
    await arreterServeur();
  } catch (arretErreur) {
    console.error('ECHEC ARRET', arretErreur.message);
  }
  const reussis = resultats.filter((item) => item.ok).length;
  console.log(`RESULTAT ${reussis}/${resultats.length}`);
  process.exitCode = 1;
}
