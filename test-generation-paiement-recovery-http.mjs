import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes } from 'node:crypto';

process.env.METADATA_SERVER_DETECTION = 'none';
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const dossier = path.dirname(fileURLToPath(import.meta.url));
const PORT_SUITE = '10005';
const urlSuite = `http://127.0.0.1:${PORT_SUITE}`;
const stripeFactice = 'sk_test_missodora_generation_recovery_not_real';
const secretWebhook = 'whsec_test_missodora_generation_recovery';

function arret(message) {
  throw new Error(message);
}

const projets = [
  process.env.GCLOUD_PROJECT,
  process.env.GOOGLE_CLOUD_PROJECT,
  process.env.FIREBASE_PROJECT_ID,
].filter(Boolean);

if (process.env.MISSODORA_ENV !== 'test') arret('MISSODORA_ENV doit valoir test.');
if (!projets.length || projets.some((id) => id !== 'demo-no-project')) {
  arret('Projet Firebase non autorise : demo-no-project uniquement.');
}
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8180') {
  arret('Firestore Emulator inattendu.');
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9199') {
  arret('Auth Emulator inattendu.');
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  arret('GOOGLE_APPLICATION_CREDENTIALS doit être absent.');
}

const suffixe = `${Date.now()}-${randomBytes(8).toString('hex')}`;
const uid = `missodora-recovery-${suffixe}`;
const emailA = `generation-a-${suffixe}@test.local`;
const emailB = `generation-b-${suffixe}@test.local`;
const clientOrderKey = `recovery-${suffixe}`;

const resultats = [];
let enfant = null;
let db = null;
let auth = null;
let journal = [];
let session = null;
let commandeId = null;
let guestOrderId = null;
let generationA = null;
let generationB = null;
let utilisateurAuthCree = false;
let documentUserCree = false;
let sessionCreee = false;
let commandeCreee = false;
let executionCommencee = false;

const hash = (valeur) =>
  createHash('sha256').update(String(valeur)).digest('hex');

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? 'OK  ' : 'ECHEC'} ${nom}${detail ? ` — ${detail}` : ''}`);
  if (!ok) arret(nom);
}

async function lireTexte(url) {
  const response = await fetch(url);
  return { status: response.status, texte: await response.text() };
}

async function verifierEmulateurs() {
  const firestore = await lireTexte('http://127.0.0.1:8180/');
  const authReponse = await lireTexte('http://127.0.0.1:9199/');
  if (firestore.status !== 200 || !firestore.texte.includes('Ok')) {
    arret('Le port 8180 ne répond pas comme Firestore Emulator.');
  }
  if (authReponse.status !== 200 || !authReponse.texte.includes('authEmulator')) {
    arret('Le port 9199 ne répond pas comme Auth Emulator.');
  }
}

async function portOccupe() {
  return new Promise((resolve, reject) => {
    const serveur = net.createServer();
    serveur.once('error', (error) => {
      if (error.code === 'EADDRINUSE') return resolve(true);
      reject(error);
    });
    serveur.listen(Number(PORT_SUITE), '127.0.0.1', () => {
      serveur.close((error) => error ? reject(error) : resolve(false));
    });
  });
}

async function refuserPortOccupe() {
  if (await portOccupe()) arret(`Le port ${PORT_SUITE} est déjà occupé. Aucun processus ne sera arrêté.`);
}

async function jetonPour(email) {
  const customToken = await auth.createCustomToken(uid);
  const response = await fetch(
    'http://127.0.0.1:9199/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-no-project',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    },
  );
  const corps = await response.json();
  if (!response.ok || !corps.idToken) {
    arret(`Échange du jeton Firebase refusé pour ${email}.`);
  }
  return corps.idToken;
}

async function attendreSecondeApresCreation(creationMillis) {
  const creationSeconde = Math.floor(Number(creationMillis) / 1000);
  while (Math.floor(Date.now() / 1000) <= creationSeconde) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
async function envoyerWebhook(event) {
  const payload = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', secretWebhook)
    .update(`${timestamp}.${payload}`)
    .digest('hex');
  const response = await fetch(`${urlSuite}/webhook/stripe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': `t=${timestamp},v1=${signature}`,
    },
    body: payload,
  });
  return { status: response.status, texte: await response.text() };
}

async function appel(methode, chemin, { token, body, sessionAuth, scenario } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionAuth) {
    headers['X-Guest-Session-Id'] = sessionAuth.guestSessionId;
    headers['X-Guest-Session-Secret'] = sessionAuth.guestSessionSecret;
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
  return { status: response.status, json, texte };
}

function enfantVivant() {
  return Boolean(enfant && enfant.pid && enfant.exitCode === null && enfant.signalCode === null);
}

async function attendreSante() {
  const debut = Date.now();
  while (Date.now() - debut < 20000) {
    if (!enfantVivant()) {
      arret(`Serveur enfant arrêté prématurément : ${journal.join('').slice(-1000)}`);
    }
    try {
      const response = await fetch(`${urlSuite}/health`);
      const json = await response.json();
      if (
        response.ok &&
        enfantVivant() &&
        journal.join('').includes(`Server running on port ${PORT_SUITE}`) &&
        Number(json.port) === Number(PORT_SUITE)
      ) return json;
    } catch {
      // Le serveur local n'est pas encore prêt.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  arret(`Serveur local inaccessible : ${journal.join('').slice(-1000)}`);
}

async function demarrerServeur() {
  await refuserPortOccupe();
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

  enfant = spawn(process.execPath, ['server.js'], {
    cwd: dossier,
    env: envServeur,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!enfant.pid) arret('Impossible de démarrer le serveur enfant.');
  enfant.stdout.on('data', (m) => journal.push(String(m)));
  enfant.stderr.on('data', (m) => journal.push(String(m)));
}

async function arreterServeur() {
  if (!enfant) return;
  if (enfant.exitCode === null && enfant.signalCode === null) {
    await new Promise((resolve, reject) => {
      const minuteur = setTimeout(
        () => reject(new Error('Délai dépassé à l’arrêt du serveur enfant.')),
        10000,
      );
      enfant.once('exit', () => {
        clearTimeout(minuteur);
        resolve();
      });
      if (enfant.exitCode !== null || enfant.signalCode !== null) {
        clearTimeout(minuteur);
        resolve();
        return;
      }
      enfant.kill();
    });
  }
  enfant = null;
}

async function attendreCreationDistincte(creationPrecedente) {
  const debut = Date.now();
  while (Date.now() - debut < 7000) {
    const utilisateur = await auth.getUser(uid);
    const creation = Date.parse(utilisateur.metadata.creationTime);
    if (Number.isFinite(creation) && creation !== creationPrecedente) return creation;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  arret('La date de création Auth ne s’est pas distinguée après recréation du même UID.');
}

async function lireActive() {
  const snap = await db.collection('generations_actives').doc(uid).get();
  return snap.exists ? snap.data() : null;
}

async function lireCommande() {
  if (!commandeId) return null;
  const snap = await db.collection('commandes').doc(commandeId).get();
  return snap.exists ? snap.data() : null;
}

function projectionPaiement(commande) {
  const tentative = commande?.paymentCreationAttempt || null;
  return JSON.stringify({
    userId: commande?.userId ?? null,
    generationCompte: commande?.generationCompte ?? null,
    statut: commande?.statut ?? null,
    stripePaymentIntentId: commande?.stripePaymentIntentId ?? null,
    paymentIntentId: commande?.paymentIntentId ?? null,
    amountCents: commande?.amountCents ?? null,
    paymentStatus: commande?.paymentStatus ?? null,
    statutPaiement: commande?.statutPaiement ?? null,
    tentative: tentative ? {
      attemptId: tentative.attemptId ?? null,
      idempotencyKey: tentative.idempotencyKey ?? null,
      amountCents: tentative.amountCents ?? null,
      status: tentative.status ?? null,
      stripePaymentIntentId: tentative.stripePaymentIntentId ?? null,
    } : null,
  });
}

async function supprimerSiProprietaire(collection, id, predicate) {
  if (!id) return;
  const ref = db.collection(collection).doc(id);
  const snap = await ref.get();
  if (snap.exists && predicate(snap.data())) await ref.delete();
}

async function nettoyerDonneesTest() {
  if (!db || !auth) return;

  // Le document de session est unique à ce test : ses deux sous-collections
  // peuvent être parcourues sans toucher aux autres sessions.
  if (session?.guestSessionId) {
    const sessionRef = db.collection('sessions_invitees').doc(session.guestSessionId);
    const commandesInvitees = await sessionRef.collection('commandes').get();
    for (const doc of commandesInvitees.docs) {
      const data = doc.data();
      const idCommande = data.commandeId;
      const idInvite = data.guestOrderId || doc.id;

      if (idCommande) {
        await supprimerSiProprietaire('commandes', idCommande, (d) =>
          d.guestSessionId === session.guestSessionId && d.userId === uid,
        );
      }
      const empreinte = hash(idInvite);
      await supprimerSiProprietaire('attributions_commandes_invitees', empreinte, (d) =>
        d.guestSessionId === session.guestSessionId,
      );
      await supprimerSiProprietaire('commandes_sessions_invitees', empreinte, (d) =>
        d.guestSessionId === session.guestSessionId,
      );
      await doc.ref.delete();
    }

    const cles = await sessionRef.collection('cles').get();
    for (const doc of cles.docs) await doc.ref.delete();

    const sessionSnap = await sessionRef.get();
    if (
      sessionSnap.exists &&
      sessionSnap.data().secretHash === hash(session.guestSessionSecret)
    ) await sessionRef.delete();
  }

  if (commandeId) {
    await supprimerSiProprietaire('commandes', commandeId, (d) =>
      d.userId === uid &&
      (!session?.guestSessionId || d.guestSessionId === session.guestSessionId),
    );
  }

  for (const generation of [generationA, generationB].filter(Boolean)) {
    await supprimerSiProprietaire('generations_identites', generation, (d) =>
      d.uid === uid,
    );
  }

  if (generationA || generationB) {
    await supprimerSiProprietaire('generations_actives', uid, (d) =>
      d.uid === uid &&
      [generationA, generationB].includes(d.generation),
    );
  }

  if (documentUserCree) {
    await supprimerSiProprietaire('users', uid, (d) =>
      d.email === emailA || d.email === emailB,
    );
  }

  if (utilisateurAuthCree) {
    try {
      const utilisateur = await auth.getUser(uid);
      if ([emailA, emailB].includes(utilisateur.email)) await auth.deleteUser(uid);
    } catch (error) {
      if (error.code !== 'auth/user-not-found') throw error;
    }
  }

  // Important : aucun document de limites_sessions_invitees n'est supprimé.
}

try {
  await verifierEmulateurs();
  await refuserPortOccupe();

  const { initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getAuth } = await import('firebase-admin/auth');
  initializeApp({ projectId: 'demo-no-project' });
  db = getFirestore();
  auth = getAuth();

  // Refus de réutiliser un UID ou un profil qui ne serait pas créé par ce test.
  try {
    await auth.getUser(uid);
    arret('Collision UID inattendue : arrêt sans réutilisation.');
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
  }
  const userInitial = await db.collection('users').doc(uid).get();
  if (userInitial.exists) arret('Collision de document utilisateur inattendue.');

  await auth.createUser({ uid, email: emailA });
  utilisateurAuthCree = true;
  const creationAuthA = Date.parse((await auth.getUser(uid)).metadata.creationTime);

  await attendreSecondeApresCreation(creationAuthA);
  let tokenA = await jetonPour(emailA);
  await demarrerServeur();
  const sante = await attendreSante();
  noter('Serveur local isolé sur le port 10005', sante?.status === 'OK');

  const initA = await appel('POST', '/account/generation', {
    token: tokenA,
    body: {},
  });
  noter('Initialisation génération A acceptée', initA.status >= 200 && initA.status < 300, `HTTP ${initA.status} — ${JSON.stringify(initA.json || initA.texte || {})}`);

  const activeA = await lireActive();
  generationA = activeA?.generation || initA.json?.generation || null;
  noter(
    'Génération A active et claimEcrit',
    Boolean(activeA && activeA.uid === uid && activeA.etat === 'active' &&
      activeA.claimEcrit === true && /^[a-f0-9]{64}$/.test(generationA || '') &&
      /^[a-f0-9]{64}$/.test(activeA.incarnation || '')),
  );

  tokenA = await jetonPour(emailA);
  const claimsA = (await auth.getUser(uid)).customClaims || {};
  noter(
    'Claims Auth A alignés sur la génération active',
    Object.values(claimsA).includes(generationA) &&
      Object.values(claimsA).includes(activeA.incarnation),
  );

  await db.collection('users').doc(uid).set({
    email: emailA,
    verifiedContactEmail: emailA,
    emailContactVerified: true,
    prenom: 'Camille',
    nom: 'Martin',
    telephone: '0600000001',
  });
  documentUserCree = true;

  const sessionReponse = await appel('POST', '/invite/sessions', { body: {} });
  noter('Création session invitée', sessionReponse.status === 201);
  session = {
    guestSessionId: sessionReponse.json?.guestSessionId,
    guestSessionSecret: sessionReponse.json?.guestSessionSecret,
  };
  noter('Identifiants de session reçus', Boolean(session.guestSessionId && session.guestSessionSecret));
  sessionCreee = true;

  const articleValide = {
    productId: '101',
    contenance: '100ml',
    quantite: 1,
  };
  const creationInvitee = await appel('POST', '/invite/commandes', {
    sessionAuth: session,
    body: { clientOrderKey, articles: [articleValide] },
  });
  noter(
    'Création commande invitée',
    creationInvitee.status === 201 && Boolean(creationInvitee.json?.guestOrderId),
    `HTTP ${creationInvitee.status}`,
  );
  guestOrderId = creationInvitee.json.guestOrderId;
  noter('Montant calculé côté serveur', creationInvitee.json.montantIndicatifCents === 14999);

  const migration = await appel('POST', '/commandes/migration-session', {
    token: tokenA,
    body: {
      guestSessionId: session.guestSessionId,
      guestSessionSecret: session.guestSessionSecret,
    },
  });
  commandeId = migration.json?.commandes?.[0]?.commandeId || null;
  noter(
    'Migration de la commande vers A',
    migration.status === 201 && Boolean(commandeId),
    `HTTP ${migration.status}`,
  );
  commandeCreee = Boolean(commandeId);

  const commandeMigree = await lireCommande();
  noter(
    'Commande liée à A et à sa génération',
    Boolean(commandeMigree && commandeMigree.userId === uid &&
      commandeMigree.generationCompte === generationA &&
      commandeMigree.statut === 'en_attente'),
  );

  await db.collection('commandes').doc(commandeId).update({
    adresseLivraison: {
      adresse: '12 rue des Lilas',
      ville: 'Saint-Priest',
      codePostal: '69800',
    },
    clientSnapshot: {
      prenom: 'Camille',
      nom: 'Martin',
      email: emailA,
      telephone: '0600000001',
    },
    provenance: 'MissOdora',
  });

  const paiementA = await appel('POST', '/create-payment-intent', {
    token: tokenA,
    body: { commandeId, expectedAmount: 14999 },
  });
  noter(
    'Création PaymentIntent par A',
    paiementA.status === 200 && Boolean(paiementA.json?.clientSecret),
    `HTTP ${paiementA.status}`,
  );

  const commandeAvantRecreation = await lireCommande();
  const tentativeA = commandeAvantRecreation?.paymentCreationAttempt;
  const paymentIntentA =
    commandeAvantRecreation?.stripePaymentIntentId ||
    commandeAvantRecreation?.paymentIntentId ||
    paiementA.json?.paymentIntentId ||
    paiementA.json?.id;

  noter(
    'Tentative et PaymentIntent A persistés',
    Boolean(tentativeA?.attemptId && paymentIntentA),
  );
  noter(
    'Tentative A liée à sa génération et son incarnation',
    tentativeA?.generation === generationA && tentativeA?.incarnation === activeA.incarnation,
  );
  noter(
    'PaymentIntent simulé uniquement',
    String(paymentIntentA).startsWith('pi_sim_') &&
      !journal.join('').includes('api.stripe.com'),
  );

  const secretA = paiementA.json.clientSecret;
  const etatPaiementAvant = projectionPaiement(commandeAvantRecreation);
  const incarnationA = activeA.incarnation;

  await auth.deleteUser(uid);
  utilisateurAuthCree = true;
  await auth.createUser({ uid, email: emailB });
  await attendreCreationDistincte(creationAuthA);
  const creationAuthB = Date.parse((await auth.getUser(uid)).metadata.creationTime);
  await attendreSecondeApresCreation(creationAuthB);

  let tokenB = await jetonPour(emailB);
  const initB = await appel('POST', '/account/generation', {
    token: tokenB,
    body: {},
  });
  noter('Initialisation génération B après recréation du même UID',
    initB.status >= 200 && initB.status < 300, `HTTP ${initB.status}`);

  const activeB = await lireActive();
  generationB = activeB?.generation || initB.json?.generation || null;
  noter(
    'Nouvelle génération et incarnation B distinctes',
    Boolean(activeB && activeB.uid === uid && activeB.etat === 'active' &&
      activeB.claimEcrit === true &&
      /^[a-f0-9]{64}$/.test(generationB || '') &&
      /^[a-f0-9]{64}$/.test(activeB.incarnation || '') &&
      generationB !== generationA &&
      activeB.incarnation !== incarnationA),
  );

  tokenB = await jetonPour(emailB);
  const claimsB = (await auth.getUser(uid)).customClaims || {};
  noter(
    'Claims Auth B alignés sur la nouvelle génération',
    Object.values(claimsB).includes(generationB) &&
      Object.values(claimsB).includes(activeB.incarnation),
  );

  const creationB = await appel('POST', '/create-payment-intent', {
    token: tokenB,
    body: { commandeId, expectedAmount: 14999 },
  });
  noter(
    'B ne peut pas créer ou réutiliser un paiement sur la commande de A',
    creationB.status === 409 && !creationB.json?.clientSecret,
    `HTTP ${creationB.status}`,
  );

  const recuperationB = await appel('POST', '/recover-payment-intent', {
    token: tokenB,
    body: { commandeId },
  });

  const secretExpose = Boolean(
    recuperationB.json?.clientSecret ||
    recuperationB.json?.paymentIntent?.client_secret ||
    (secretA && recuperationB.texte.includes(secretA)),
  );

  noter(
    'B est refusé pour la récupération de la tentative de A',
    [403, 409].includes(recuperationB.status) && !secretExpose,
    `HTTP ${recuperationB.status}; secretExpose=${secretExpose}`,
  );

  const commandeApresRecuperation = await lireCommande();
  noter(
    'État durable du paiement inchangé après tentative de B',
    projectionPaiement(commandeApresRecuperation) === etatPaiementAvant,
  );

  const webhookTardif = await envoyerWebhook({
    id: `evt_test_generation_${suffixe}`,
    object: 'event',
    api_version: '2024-06-20',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    pending_webhooks: 1,
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: paymentIntentA,
        object: 'payment_intent',
        amount: 14999,
        amount_received: 14999,
        currency: 'eur',
        status: 'succeeded',
        metadata: {
          uid,
          commandeId,
          attemptId: tentativeA.attemptId,
          generation: generationA,
          incarnation: incarnationA,
        },
      },
    },
  });
  noter(
    'Webhook tardif A accepté après activation de B',
    webhookTardif.status === 200,
    `HTTP ${webhookTardif.status}`,
  );
  const commandeApresWebhook = await lireCommande();
  noter(
    'Webhook tardif rattache le paiement à la tentative historique A',
    Boolean(
      commandeApresWebhook?.statut === 'payée'
      && commandeApresWebhook?.stripePaymentIntentId === paymentIntentA
      && commandeApresWebhook?.paymentCreationAttempt?.generation === generationA
      && commandeApresWebhook?.paymentCreationAttempt?.incarnation === incarnationA
    ),
  );

  noter(
    'Aucun appel Stripe réel détecté',
    !journal.join('').includes('api.stripe.com'),
  );

} catch (error) {
  console.error(`ÉCHEC DU SCÉNARIO : ${error?.stack || error}`);
  process.exitCode = 1;
} finally {
  try {
    await arreterServeur();
  } catch (error) {
    console.error(`NETTOYAGE SERVEUR : ${error.message}`);
    process.exitCode = 1;
  }

  try {
    await nettoyerDonneesTest();
    console.log('Nettoyage ciblé terminé. Aucun document de limites_sessions_invitees supprimé.');
  } catch (error) {
    console.error(`NETTOYAGE FIREBASE : ${error?.stack || error}`);
    process.exitCode = 1;
  }

  console.log(`UID de test : ${uid}`);
  console.log(`Commande de test : ${commandeId || 'non créée'}`);
  console.log(`Session de test : ${session?.guestSessionId || 'non créée'}`);
  console.log(`Résultats enregistrés : ${resultats.length}`);
}
