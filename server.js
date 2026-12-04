
const express = require('express');
const cors = require('cors');
const Stripe = require('stripe');
const dotenv = require('dotenv');
const fs = require('fs');
const crypto = require('crypto');

const {
  getFirestore,
  FieldValue
} = require('firebase-admin/firestore');

const {
  getApps,
  initializeApp,
  cert
} = require('firebase-admin/app');

const { getAuth } = require('firebase-admin/auth');
const { creerServiceFactures } = require('./factures');

// =====================================================
// âš¡ CONFIGURATION ENVIRONNEMENT
// =====================================================

dotenv.config({ override: false });

// =====================================================
// ðŸ” INITIALISATION UNIQUE FIREBASE ADMIN
// =====================================================

const isIsolatedTest = process.env.MISSODORA_ENV === 'test';

if (isIsolatedTest) {
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const expectedProject = 'demo-no-project';

  if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080') {
    throw new Error('ISOLATION REFUSÃ‰E : Firestore Emulator incorrect.');
  }

  if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9099') {
    throw new Error('ISOLATION REFUSÃ‰E : Authentication Emulator incorrect.');
  }

  const configuredProjects = [
    process.env.GCLOUD_PROJECT,
    process.env.GOOGLE_CLOUD_PROJECT,
    process.env.FIREBASE_PROJECT_ID
  ].filter(Boolean);

  if (configuredProjects.some(id => id !== expectedProject)) {
    throw new Error('ISOLATION REFUSÃ‰E : identifiant de projet incompatible.');
  }

  if (!process.env.STRIPE_SECRET_KEY ||
      !process.env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    throw new Error('ISOLATION REFUSÃ‰E : Stripe doit Ãªtre en mode TEST.');
  }

  console.log('MODE TEST ISOLÃ‰ : demo-no-project');
  console.log('ClÃ© Firebase de production : non utilisÃ©e');
}

let db = null;
let adminAuth = null;
let firebaseReady = false;
let firebaseKeyPath = null;

try {
  if (isIsolatedTest) {
    if (getApps().length === 0) {
      initializeApp({
        projectId: 'demo-no-project'
      });
    }
    firebaseReady = true;
  } else {
    firebaseKeyPath =
      process.env.GOOGLE_APPLICATION_CREDENTIALS ||
      '/etc/secrets/missodora-c1ced-firebase-adminsdk-fbsvc-6713db9fbe.json';

    if (!fs.existsSync(firebaseKeyPath)) {
      console.error('âŒ Fichier Firebase Admin introuvable');
    } else {
      const serviceAccount = JSON.parse(
        fs.readFileSync(firebaseKeyPath, 'utf8')
      );

      if (getApps().length === 0) {
        initializeApp({
          credential: cert(serviceAccount)
        });
      }

      firebaseReady = true;
    }
  }

  if (firebaseReady) {
    db = getFirestore();
    adminAuth = getAuth();

    console.log('âœ… Firebase Admin connectÃ© avec succÃ¨s');
    console.log('âœ… Firestore disponible');
    console.log('âœ… Firebase Authentication Admin prÃªt');
  }
} catch (error) {
  console.error('âŒ Erreur initialisation Firebase Admin:', error.message);

  if (isIsolatedTest) {
    throw error;
  }
}
const serviceFactures = creerServiceFactures({
  db,
  FieldValue,
  firebaseKeyPath,
  isIsolatedTest
});

const brevoConfigured = !isIsolatedTest && !!process.env.BREVO_API_KEY;

console.log(
  brevoConfigured
    ? 'âœ… Service e-mail Brevo configurÃ©'
    : 'âŒ ClÃ© API Brevo indisponible'
);

function toISO(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'object' && typeof value.seconds === 'number') {
    return new Date(value.seconds * 1000).toISOString();
  }
  return null;
}

// =====================================================
// ðŸ‘¤ INFORMATIONS CLIENT D'UNE COMMANDE
// PrioritÃ© au snapshot conservÃ© dans la commande.
// Firebase Auth sert uniquement de secours historique.
// =====================================================

async function getCommandeClientInfo(data) {
  const snapshot = data.clientSnapshot || {};

  const prenom = snapshot.prenom || '';
  const nom = snapshot.nom || '';

  let email = snapshot.email || null;
  let displayName =
    snapshot.displayName ||
    `${prenom} ${nom}`.trim() ||
    null;

  let disabled = null;

  // Secours pour les anciennes commandes sans snapshot
  if (adminAuth && data.userId && (!email || !displayName)) {
    try {
      const firebaseUser = await adminAuth.getUser(data.userId);

      email = email || firebaseUser.email || null;
      displayName = displayName || firebaseUser.displayName || null;
      disabled = firebaseUser.disabled;
    } catch (_) {
      // Le compte peut avoir Ã©tÃ© supprimÃ©.
      // Les informations du snapshot restent utilisables.
    }
  }

  return {
    email,
    displayName,
    disabled,
    prenom: snapshot.prenom || null,
    nom: snapshot.nom || null,
    telephone: snapshot.telephone || null
  };
}

const PORT = process.env.PORT || 10000;

// =====================================================
// âš ï¸ GESTION DES ERREURS
// =====================================================

process.on('uncaughtException', (error) => {
  console.error('âŒ Uncaught Exception:', error);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('âŒ Unhandled Rejection:', promise, reason);
});

// =====================================================
// ðŸ’³ STRIPE
// =====================================================

console.log(
  'STRIPE_SECRET_KEY:',
  process.env.STRIPE_SECRET_KEY ? 'âœ“ PrÃ©sente' : 'âœ— Manquante'
);

let stripe;

if (
  !process.env.STRIPE_SECRET_KEY ||
  !process.env.STRIPE_SECRET_KEY.startsWith('sk_')
) {
  console.error('âŒ STRIPE_SECRET_KEY manquante ou incorrecte');
  console.log('âš ï¸ Serveur dÃ©marrÃ© sans Stripe');
} else {
  stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  console.log('âœ… Stripe configurÃ©');
}

// =====================================================
// ðŸš€ EXPRESS
// =====================================================

const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST'],
  credentials: true
}));


 // =====================================================
 // STRIPE WEBHOOK â€” CONFIRMATION DES PAIEMENTS
 // Cette route doit Ãªtre AVANT express.json()
 // =====================================================


app.post('/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !db || !process.env.STRIPE_WEBHOOK_SECRET) {
    console.error('[STRIPE WEBHOOK] Configuration manquante');
    return res.status(503).send('Webhook non configurÃ©');
  }

  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    console.error('[STRIPE WEBHOOK] Signature invalide:', error.message);
    return res.status(400).send('Signature Stripe invalide');
  }

  if (event.type !== 'payment_intent.succeeded') {
    return res.status(200).json({ received: true, ignored: true });
  }

  const paymentIntent = event.data.object;

  try {
    const uid = String(paymentIntent.metadata?.uid || '');
    const commandeId = String(paymentIntent.metadata?.commandeId || '');
    const attemptId = String(paymentIntent.metadata?.attemptId || '');

    if (!uid || !commandeId) {
      console.error('[STRIPE WEBHOOK] MÃ©tadonnÃ©es manquantes');
      return res.status(400).send('MÃ©tadonnÃ©es manquantes');
    }

    const commandeRef = db.collection('commandes').doc(commandeId);
    const eventRef = db.collection('stripe_webhook_events').doc(event.id);

    await db.runTransaction(async (transaction) => {
      const eventSnap = await transaction.get(eventRef);

      if (eventSnap.exists) return;

      const commandeSnap = await transaction.get(commandeRef);

      if (!commandeSnap.exists) {
        transaction.create(eventRef, {
          status: 'rejected',
          reason: 'Commande introuvable',
          createdAt: new Date()
        });
        return;
      }

      const commande = commandeSnap.data();

      if (String(commande.userId || '') !== uid) {
        transaction.create(eventRef, {
          status: 'rejected',
          reason: 'PropriÃ©taire incorrect',
          commandeId,
          createdAt: new Date()
        });
        return;
      }

      const tentative = commande.paymentCreationAttempt || null;

      // Nouvelle mÃ©thode : vÃ©rification de la tentative
      if (attemptId) {
        if (
          !tentative ||
          String(tentative.attemptId || '') !== attemptId
        ) {
          transaction.create(eventRef, {
            status: 'rejected',
            reason: 'Tentative de paiement incorrecte',
            commandeId,
            attemptId,
            createdAt: new Date()
          });
          return;
        }

        if (
  !['creating', 'uncertain', 'created', 'succeeded'].includes(
    String(tentative.status || '')
  )
) {
  transaction.create(eventRef, {
    status: 'rejected',
    reason: 'Statut de tentative non autorisÃ©',
    commandeId,
    attemptId,
    tentativeStatus: tentative.status || null,
    createdAt: new Date()
  });
  return;
}

        if (
          tentative.paymentIntentId &&
          tentative.paymentIntentId !== paymentIntent.id
        ) {
          transaction.create(eventRef, {
            status: 'rejected',
            reason: 'PaymentIntent diffÃ©rent de celui de la tentative',
            commandeId,
            attemptId,
            createdAt: new Date()
          });
          return;
        }
      } else {
        // CompatibilitÃ© avec les anciens paiements
        if (
          String(commande.stripePaymentIntentId || '') !== paymentIntent.id
        ) {
          transaction.create(eventRef, {
            status: 'rejected',
            reason: 'PaymentIntent incorrect',
            commandeId,
            createdAt: new Date()
          });
          return;
        }
      }

      const montantAttendu = Number(
        attemptId ? tentative.amountCents : commande.montantRecalcule
      );

      const montantRecu = Number(paymentIntent.amount_received);

      if (
        !Number.isSafeInteger(montantAttendu) ||
        montantAttendu <= 0 ||
        montantRecu !== montantAttendu ||
        paymentIntent.currency !== 'eur'
      ) {
        transaction.create(eventRef, {
          status: 'rejected',
          reason: 'Montant ou devise incorrect',
          commandeId,
          montantAttendu,
          montantRecu,
          deviseRecue: paymentIntent.currency,
          createdAt: new Date()
        });
        return;
      }

if (commande.statut === 'payÃ©e') {
  const memePaymentIntent =
    String(commande.stripePaymentIntentId || '') === paymentIntent.id;

  // Nettoyage uniquement si c'est bien le mÃªme paiement.
  if (memePaymentIntent && attemptId) {
    transaction.update(commandeRef, {
      stripePaymentStatus: 'succeeded',
      paymentCreationAttempt: {
        ...tentative,
        status: 'succeeded',
        paymentIntentId: paymentIntent.id,
        succeededAt: new Date()
      },
      paymentCreationLock: FieldValue.delete(),
      updatedAt: new Date()
    });
  }

  transaction.create(eventRef, {
    status: memePaymentIntent ? 'already_paid' : 'rejected',
    reason: memePaymentIntent
      ? 'Paiement dÃ©jÃ  enregistrÃ©'
      : 'Commande dÃ©jÃ  payÃ©e par un autre PaymentIntent',
    commandeId,
    paymentIntentId: paymentIntent.id,
    createdAt: new Date()
  });

  return;
}

      if (!estStatutPayable(commande.statut)) {
        transaction.create(eventRef, {
          status: 'rejected',
          reason: 'Commande non payable',
          commandeId,
          statut: commande.statut || null,
          createdAt: new Date()
        });
        return;
      }

      const miseAJour = {
        statut: 'payÃ©e',
        datePaiement: new Date(),
        stripePaymentIntentId: paymentIntent.id,
        stripePaymentStatus: 'succeeded',
        updatedAt: new Date(),
        paymentCreationLock: FieldValue.delete()
      };

      if (attemptId) {
        miseAJour.paymentCreationAttempt = {
          ...tentative,
          status: 'succeeded',
          paymentIntentId: paymentIntent.id,
          succeededAt: new Date()
        };
      }

      transaction.update(commandeRef, miseAJour);

      transaction.create(eventRef, {
        status: 'processed',
        type: event.type,
        commandeId,
        uid,
        attemptId: attemptId || null,
        paymentIntentId: paymentIntent.id,
        montantRecu,
        createdAt: new Date()
      });
    });

    // Génération de la facture officielle après confirmation du paiement.
    // Une erreur Drive ne doit jamais annuler ni faire échouer le paiement Stripe.
    try {
      const commandeFactureSnap = await commandeRef.get();
      if (commandeFactureSnap.exists) {
        const commandeFacture = commandeFactureSnap.data();
        const detailFacture = commandeFacture.detailFacturation;

        if (
          commandeFacture.statut === 'payée' &&
          commandeFacture.stripePaymentIntentId === paymentIntent.id &&
          String(commandeFacture.userId || '') === uid &&
          Array.isArray(detailFacture) && detailFacture.length > 0
        ) {
          await serviceFactures.assurerFacture({
            commandeId,
            uid,
            commande: commandeFacture,
            detail: detailFacture,
            reduction: Number(commandeFacture.reductionAppliquee || 0),
            montantCents: montantRecu
          });
          console.log('[FACTURE] Facture créée ou déjà archivée pour', commandeId);
        } else {
          console.error('[FACTURE] Données insuffisantes ou commande non confirmée pour', commandeId);
        }
      }
    } catch (erreurFacture) {
      console.error('[FACTURE] Échec de génération/archivage pour', commandeId, erreurFacture);
    }

    return res.status(200).json({ received: true });

  } catch (error) {
    console.error('[STRIPE WEBHOOK] Erreur:', error);
    return res.status(500).send('Erreur traitement webhook');
  }
});


// Middleware JSON pour toutes les autres routes
app.use(express.json());


	
 // =====================================================
 // ðŸ” PROTECTION DES ROUTES ADMINISTRATEUR
 // =====================================================

const requireAdmin = async (req, res, next) => {
  try {
    if (!adminAuth) {
      return res.status(503).json({
        error: 'Firebase Authentication indisponible'
      });
    }

    const authorization = req.headers.authorization || '';
    const token = authorization.replace(/^Bearer\s+/i, '');

    if (!token || token === authorization) {
      return res.status(401).json({
        error: 'Authentification requise'
      });
    }

    const decodedToken = await adminAuth.verifyIdToken(token, true);

    if (decodedToken.admin !== true) {
      return res.status(403).json({
        error: 'AccÃ¨s administrateur refusÃ©'
      });
    }

    req.adminUid = decodedToken.uid;
    next();

  } catch (error) {
    console.error('Erreur authentification admin:', error.message);

    return res.status(401).json({
      error: 'Jeton invalide ou expirÃ©'
    });
  }
};


// =====================================================
// ðŸ” PROTECTION DES ROUTES CLIENTS CONNECTÃ‰S
// =====================================================

const requireUser = async (req, res, next) => {
  try {
    if (!adminAuth) {
      return res.status(503).json({
        error: 'Firebase Authentication indisponible'
      });
    }

    const authorization = req.headers.authorization || '';
    const token = authorization.replace(/^Bearer\s+/i, '');

    if (!token || token === authorization) {
      return res.status(401).json({
        error: 'Authentification requise'
      });
    }

    const decodedToken = await adminAuth.verifyIdToken(token, true);

    req.uid = decodedToken.uid;

    // Date de la derniÃ¨re authentification rÃ©elle du client
    req.authTime = Number(decodedToken.auth_time || 0);

    // Fournisseur utilisÃ© pour l'authentification
    req.authProvider =
      decodedToken.firebase?.sign_in_provider || null;

    next();

  } catch (error) {
    console.error('Erreur authentification client:', error.message);

    return res.status(401).json({
      error: 'Authentification invalide'
    });
  }
};


// =====================================================
// ðŸ“§ VÃ‰RIFICATION DE L'ADRESSE E-MAIL DE CONTACT
// =====================================================

// ENVOYER UN CODE Ã€ L'ADRESSE DU PROFIL
app.get('/factures/:commandeId/telecharger', requireUser, async (req, res) => {
  try {
    if (!db || !serviceFactures) {
      return res.status(503).json({ error: 'Service de facturation indisponible' });
    }

    const commandeId = String(req.params.commandeId || '').trim();
    if (!commandeId) return res.status(400).json({ error: 'Identifiant de commande manquant' });

    const commandeRef = db.collection('commandes').doc(commandeId);
    const commandeSnap = await commandeRef.get();
    if (!commandeSnap.exists) return res.status(404).json({ error: 'Commande introuvable' });

    const commande = commandeSnap.data();
    if (String(commande.userId || '') !== req.uid) {
      return res.status(404).json({ error: 'Commande introuvable' });
    }
    if (commande.statut !== 'payée' || !commande.stripePaymentIntentId) {
      return res.status(409).json({ error: 'Commande non payée' });
    }

    const detail = commande.detailFacturation;
    const montantCents = Number(commande.montantRecalcule);
    if (!Array.isArray(detail) || detail.length === 0 || !Number.isSafeInteger(montantCents) || montantCents <= 0) {
      return res.status(409).json({ error: 'Données de facture indisponibles' });
    }

    await serviceFactures.assurerFacture({
      commandeId,
      uid: req.uid,
      commande,
      detail,
      reduction: Number(commande.reductionAppliquee || 0),
      montantCents
    });

    const envoyee = await serviceFactures.telechargerFacture(commandeId, req.uid, res);
    if (!envoyee && !res.headersSent) {
      return res.status(404).json({ error: 'Facture introuvable' });
    }
  } catch (error) {
    console.error('[FACTURE] Erreur téléchargement/régénération:', error);
    if (!res.headersSent) {
      if (String(error.message || '').includes('FACTURE_EN_COURS')) {
        return res.status(409).json({ error: 'FACTURE_EN_COURS' });
      }
      return res.status(500).json({ error: 'Impossible de récupérer la facture' });
    }
  }
});

app.post('/account/delete', requireUser, async (req, res) => {
  try {
    if (!db || !adminAuth) {
      return res.status(503).json({
        error: 'Service de suppression indisponible'
      });
    }

    // Une authentification rÃ©cente est obligatoire.
    const now = Math.floor(Date.now() / 1000);
    const authAge = now - Number(req.authTime || 0);

    if (!req.authTime || authAge < 0 || authAge > 300) {
      return res.status(401).json({
        error: 'Reconnectez-vous avant de supprimer votre compte.',
        code: 'REAUTH_REQUIRED'
      });
    }

    const authUser = await adminAuth.getUser(req.uid);

    // Protection du compte administrateur MissOdora.
    if (
  req.uid === 'RjXNXKxqjUfOdzeR5rD1pvFYLkL2' ||
  authUser.customClaims?.admin === true
) {
  return res.status(403).json({
    error: 'Le compte administrateur ne peut pas Ãªtre supprimÃ©.',
    code: 'ADMIN_ACCOUNT_PROTECTED'
  });
}

    // VÃ©rification des commandes : aucune commande payable ne doit rester.
    const ordersSnapshot = await db.collection('commandes')
      .where('userId', '==', req.uid)
      .get();

    for (const orderDoc of ordersSnapshot.docs) {
      const commande = orderDoc.data();
       
	   const statutCommande = String(commande.statut || '').trim().toLowerCase();

if (estStatutPayable(commande.statut) || statutCommande === 'en attente de paiement') {
        return res.status(409).json({
          error: 'Une commande est encore en attente. Veuillez la rÃ©gler ou contacter MissOdora.',
          code: 'ACCOUNT_HAS_PENDING_ORDERS'
        });
      }

      // VÃ©rification directe auprÃ¨s de Stripe des paiements incertains.
      if (commande.stripePaymentIntentId) {
        if (typeof stripe === 'undefined' || !stripe) {
          return res.status(503).json({
            error: 'VÃ©rification du paiement impossible. RÃ©essayez ultÃ©rieurement.',
            code: 'STRIPE_UNAVAILABLE'
          });
        }

        let paymentIntent;

        try {
          paymentIntent = await stripe.paymentIntents.retrieve(
            commande.stripePaymentIntentId
          );
        } catch (stripeError) {
          console.error(
            '[ACCOUNT DELETE] VÃ©rification Stripe impossible:',
            stripeError.message
          );

          return res.status(503).json({
            error: 'Impossible de vÃ©rifier un paiement associÃ© Ã  une commande.',
            code: 'PAYMENT_VERIFICATION_FAILED'
          });
        }

        if (!['succeeded', 'canceled'].includes(paymentIntent.status)) {
        return res.status(409).json({
         error: 'Un paiement est encore en cours ou nÃ©cessite une action. La suppression est temporairement bloquÃ©e.',
         code: 'PAYMENT_IN_PROGRESS'
      });
       }
      }
    }

    const userRef = db.collection('users').doc(req.uid);
    const verificationRef = db.collection('emailContactVerifications').doc(req.uid);

    const [profileSnapshot, verificationSnapshot] = await Promise.all([
      userRef.get(),
      verificationRef.get()
    ]);

    // Suppression des donnÃ©es de profil uniquement.
    // Les commandes et leurs factures ne sont jamais supprimÃ©es.
    const deleteBatch = db.batch();

    if (profileSnapshot.exists) {
      deleteBatch.delete(userRef);
    }

    if (verificationSnapshot.exists) {
      deleteBatch.delete(verificationRef);
    }

    await deleteBatch.commit();

    // Suppression du compte Firebase Auth.
    try {
      await adminAuth.deleteUser(req.uid);
    } catch (authError) {
      // Restauration du profil si Firebase Auth refuse la suppression.
      const restoreBatch = db.batch();

      if (profileSnapshot.exists) {
        restoreBatch.set(userRef, profileSnapshot.data());
      }

      if (verificationSnapshot.exists) {
        restoreBatch.set(verificationRef, verificationSnapshot.data());
      }

      try {
        await restoreBatch.commit();
      } catch (restoreError) {
        console.error(
          '[ACCOUNT DELETE] ERREUR CRITIQUE : restauration du profil impossible',
          restoreError
        );
      }

      throw authError;
    }

    console.log('[ACCOUNT DELETE] Compte supprimÃ© :', req.uid);

    return res.json({
      success: true,
      message: 'Votre compte a Ã©tÃ© supprimÃ©. Vos commandes payÃ©es et leurs factures sont conservÃ©es.'
    });

  } catch (error) {
    console.error('[ACCOUNT DELETE] Erreur:', error);

    return res.status(500).json({
      error: 'Une erreur est survenue pendant la suppression du compte.',
      code: 'ACCOUNT_DELETE_FAILED'
    });
  }
});

app.post('/profile/email-verification/request', requireUser, async (req, res) => {
  try {
    if (!db || !brevoConfigured) {
      return res.status(503).json({
        error: 'Service e-mail temporairement indisponible'
      });
    }

    const userRef = db.collection('users').doc(req.uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.status(404).json({
        error: 'Profil utilisateur introuvable'
      });
    }

    const userData = userDoc.data();
    const email = String(userData.email || '').trim().toLowerCase();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        error: 'Adresse e-mail de contact invalide'
      });
    }

    if (
      userData.emailContactVerified === true &&
      String(userData.verifiedContactEmail || '').toLowerCase() === email
    ) {
      return res.json({
        success: true,
        alreadyVerified: true,
        emailSentTo: email
      });
    }

    const verificationRef = db
      .collection('emailContactVerifications')
      .doc(req.uid);

    
const rateLimitRef = db
  .collection('emailVerificationRateLimits')
  .doc(req.uid);

const maintenant = Date.now();
const UNE_MINUTE = 60 * 1000;
const UNE_HEURE = 60 * UNE_MINUTE;
const UN_JOUR = 24 * UNE_HEURE;

const resultatLimite = await db.runTransaction(async (transaction) => {
  const rateLimitDoc = await transaction.get(rateLimitRef);
  const rateLimitData = rateLimitDoc.exists
    ? rateLimitDoc.data()
    : {};

  const demandesRecentes = (
    Array.isArray(rateLimitData.requestTimestamps)
      ? rateLimitData.requestTimestamps
      : []
  )
    .map((date) => {
      if (date && typeof date.toMillis === 'function') {
        return date.toMillis();
      }
      if (date instanceof Date) {
        return date.getTime();
      }
      return new Date(date).getTime();
    })
    .filter((date) =>
      Number.isFinite(date) &&
      date > maintenant - UN_JOUR &&
      date <= maintenant
    )
    .sort((a, b) => a - b);

  const dernierEnvoi = demandesRecentes.length
    ? demandesRecentes[demandesRecentes.length - 1]
    : 0;

  if (dernierEnvoi && maintenant - dernierEnvoi < UNE_MINUTE) {
    return {
      bloque: true,
      raison: 'minute',
      attente: Math.ceil(
        (dernierEnvoi + UNE_MINUTE - maintenant) / 1000
      )
    };
  }

  const demandesHeure = demandesRecentes.filter(
    (date) => date > maintenant - UNE_HEURE
  );

  if (demandesHeure.length >= 5) {
    return {
      bloque: true,
      raison: 'heure',
      attente: Math.ceil(
        (demandesHeure[0] + UNE_HEURE - maintenant) / 1000
      )
    };
  }

  if (demandesRecentes.length >= 10) {
    return {
      bloque: true,
      raison: 'jour',
      attente: Math.ceil(
        (demandesRecentes[0] + UN_JOUR - maintenant) / 1000
      )
    };
  }

  demandesRecentes.push(maintenant);

  transaction.set(rateLimitRef, {
    requestTimestamps: demandesRecentes.map(
      (date) => new Date(date)
    ),
    updatedAt: new Date(maintenant)
  });

  return { bloque: false };
});

if (resultatLimite.bloque) {
  return res.status(429).json({
    error: 'Trop de demandes de vÃ©rification. Veuillez patienter avant de rÃ©essayer.',
    retryAfterSeconds: resultatLimite.attente
  });
}


    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto
      .createHash('sha256')
      .update(code)
      .digest('hex');

    const now = Date.now();

    await verificationRef.set({
      email,
      codeHash,
      expiresAt: new Date(now + 10 * 60 * 1000),
      lastSentAt: new Date(now),
      attempts: 0
    });

    
try {
  const brevoResponse = await fetch(
    'https://api.brevo.com/v3/smtp/email',
    {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': process.env.BREVO_API_KEY,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: {
          name: process.env.BREVO_SENDER_NAME || 'MissOdora',
          email: process.env.BREVO_SENDER_EMAIL || 'contact@missodora.com'
        },
        to: [
          { email }
        ],
        subject: 'Votre code de vÃ©rification MissOdora',
        textContent:
          `Bonjour,\n\n` +
          `Votre code de vÃ©rification MissOdora est : ${code}\n\n` +
          `Ce code est valable pendant 10 minutes.\n\n` +
          `Si vous n'avez pas demandÃ© cette vÃ©rification, ignorez cet e-mail.\n\n` +
          `L'Ã©quipe MissOdora`,
        htmlContent: `
          <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#222">
            <h2 style="color:#b08d45">MissOdora</h2>
            <p>Bonjour,</p>
            <p>Voici votre code de vÃ©rification :</p>
            <div style="font-size:32px;font-weight:bold;letter-spacing:8px;padding:18px;background:#f7f3eb;text-align:center">
              ${code}
            </div>
            <p>Ce code est valable pendant <strong>10 minutes</strong>.</p>
            <p>Si vous n'avez pas demandÃ© cette vÃ©rification, ignorez cet e-mail.</p>
            <p>L'Ã©quipe MissOdora</p>
          </div>
        `
      })
    }
  );

  if (!brevoResponse.ok) {
    const errorBody = await brevoResponse.text();

    console.error(
      'Erreur API Brevo:',
      brevoResponse.status,
      errorBody
    );

    throw new Error('Ã‰chec de lâ€™envoi via Brevo');
  }

} 
  catch (mailError) {
  await verificationRef.delete();

  console.error('Erreur envoi e-mail Brevo:', mailError.message);

  return res.status(502).json({
    error: 'Impossible dâ€™envoyer le code. VÃ©rifiez votre adresse e-mail ou rÃ©essayez plus tard.'
  });
}

	
	

    console.log('ðŸ“§ Code de vÃ©rification envoyÃ© Ã  :', email);

    return res.json({
      success: true,
      emailSentTo: email
    });

  } catch (error) {
    console.error('Erreur demande vÃ©rification e-mail:', error);

    return res.status(500).json({
      error: 'Erreur lors de la demande de vÃ©rification'
    });
  }
});


// CONFIRMER LE CODE REÃ‡U
app.post('/profile/email-verification/confirm', requireUser, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({
        error: 'Base de donnÃ©es indisponible'
      });
    }

    const code = String(req.body.code || '').trim();

    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({
        error: 'Veuillez saisir un code Ã  6 chiffres.'
      });
    }

    const userRef = db.collection('users').doc(req.uid);
    const verificationRef = db
      .collection('emailContactVerifications')
      .doc(req.uid);

    const [userDoc, verificationDoc] = await Promise.all([
      userRef.get(),
      verificationRef.get()
    ]);

    if (!userDoc.exists || !verificationDoc.exists) {
      return res.status(400).json({
        error: 'Aucune demande de vÃ©rification en cours. Demandez un nouveau code.'
      });
    }

    const userData = userDoc.data();
    const verificationData = verificationDoc.data();

    const currentEmail = String(userData.email || '').trim().toLowerCase();

    // Le code ne doit plus fonctionner si l'adresse du profil a changÃ©.
    if (!currentEmail || currentEmail !== verificationData.email) {
      await verificationRef.delete();

      return res.status(400).json({
        error: 'Votre adresse e-mail a changÃ©. Demandez un nouveau code.'
      });
    }

    if (verificationData.expiresAt.toMillis() < Date.now()) {
      await verificationRef.delete();

      return res.status(400).json({
        error: 'Le code a expirÃ©. Demandez un nouveau code.'
      });
    }

    if ((verificationData.attempts || 0) >= 5) {
      await verificationRef.delete();

      return res.status(429).json({
        error: 'Trop de tentatives. Demandez un nouveau code.'
      });
    }

    const submittedHash = crypto
      .createHash('sha256')
      .update(code)
      .digest('hex');

    const expectedHash = verificationData.codeHash;

    const submittedBuffer = Buffer.from(submittedHash, 'hex');
    const expectedBuffer = Buffer.from(expectedHash, 'hex');

    if (
      submittedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(submittedBuffer, expectedBuffer)
    ) {
      await verificationRef.update({
        attempts: (verificationData.attempts || 0) + 1
      });

      return res.status(400).json({
        error: 'Code incorrect.'
      });
    }

    await userRef.update({
      emailContactVerified: true,
      verifiedContactEmail: currentEmail,
      emailContactVerifiedAt: new Date()
    });

    await verificationRef.delete();

    console.log('âœ… Adresse de contact vÃ©rifiÃ©e pour :', req.uid);

    return res.json({
      success: true,
      verified: true,
      emailVerified: currentEmail
    });

  } catch (error) {
    console.error('Erreur confirmation e-mail:', error);

    return res.status(500).json({
      error: 'Impossible de confirmer le code.'
    });
  }
});


// =====================================================
// ðŸŽ CODES PROMOTIONNELS
// =====================================================

const promoCodes = {
  PROMO10: 10,
  PROMO20: 20,
  BLACKFRIDAY: 50,
  SOSO70: 70
};

app.post('/verify-promo', (req, res) => {
  console.log('ðŸ“¨ RequÃªte /verify-promo:', req.body);

  const { code } = req.body;

  if (!code || typeof code !== 'string') {
    return res.status(400).json({
      valid: false,
      message: 'Code promo manquant'
    });
  }

  const upperCode = code.toUpperCase().trim();
  const reduction = promoCodes[upperCode];

  if (reduction !== undefined) {
    return res.json({
      valid: true,
      reduction,
      message: `Code promo valide : ${reduction}% de rÃ©duction !`
    });
  }

  return res.json({
    valid: false,
    reduction: 0,
    message: 'Code promo invalide'
  });
});

// =====================================================
// ðŸ’³ CRÃ‰ATION PAYMENT INTENT
// =====================================================


// =====================================================
// ðŸ’³ CRÃ‰ATION PAYMENT INTENT â€” CLIENT VÃ‰RIFIÃ‰ OBLIGATOIRE
// =====================================================

// Index produitsData pour le recalcul serveur (source de vÃ©ritÃ© des prix)
const { produitsParMarque } = require('./data/produitsData');
const { prixParContenance } = require('./data/prixParContenance.cjs');
const ALL_PRODUCTS = Object.values(produitsParMarque).flat();
const PRODUCT_BY_ID = new Map(ALL_PRODUCTS.map((p) => [String(p.id), p]));

// Statuts autorisÃ©s pour le paiement
const STATUTS_PAYABLES = [
  'en_attente',
  'pending',
  'en attente',
  'en attente de paiement',
  'non payÃ©'
];

function estStatutPayable(statut) {
  return STATUTS_PAYABLES.includes(
    String(statut || '').trim().toLowerCase()
  );
}

// Recalcul serveur du montant d'une commande.
// Retourne { montantCents, detail } ou lÃ¨ve une erreur avec { status, code, message }.
async function recalculerMontantCommande(commande) {
  const articles = Array.isArray(commande.articles) ? commande.articles : [];
  if (articles.length === 0) {
    const e = new Error('Commande sans article');
    e.status = 400; e.code = 'COMMANDE_VIDE';
    throw e;
  }

  // Charger la vente flash active (si elle existe)
  let flashSale = null;
  try {
    const flashSnap = await db.collection('flash_sales').doc('active_sale').get();
    if (flashSnap.exists) flashSale = flashSnap.data();
  } catch (_) {}

  const flashActive =
    flashSale &&
    Number.isFinite(flashSale.endTimestamp) &&
    flashSale.endTimestamp > Date.now() &&
    Number(flashSale.stockLeft || 0) > 0 &&
    Array.isArray(flashSale.produitsDetail);

  const flashParProductId = new Map();
  if (flashActive) {
    for (const p of flashSale.produitsDetail) {
      flashParProductId.set(String(p.productId), p);
    }
  }

  let totalCents = 0;
  const detail = [];

  for (const article of articles) {
    const productIdBrut = String(article.productId || article.id || '').trim();
    const productId = productIdBrut.replace(/-\d+ml$/i, '');
    const quantite = Math.max(1, Number(article.quantite || article.quantity || 1));
    const contenance = article.contenance || '100ml';

    if (!productId) {
      const e = new Error(`Article sans productId: ${JSON.stringify(article)}`);
      e.status = 400; e.code = 'ARTICLE_INVALIDE';
      throw e;
    }

    const prod = PRODUCT_BY_ID.get(productId);
    if (!prod) {
      const e = new Error(`Produit inconnu: ${productId}`);
      e.status = 400; e.code = 'PRODUIT_INCONNU';
      throw e;
    }

        // Prix de rÃ©fÃ©rence : d'abord par contenance (nom du produit), sinon prix catalogue
    const prixParCont = prixParContenance?.[prod.nom]?.[contenance];
    const prixCatalogue = Number(prod.prix);

    const prixNormal = Number.isFinite(Number(prixParCont)) && Number(prixParCont) > 0
      ? Number(prixParCont)
      : prixCatalogue;

    if (!Number.isFinite(prixNormal) || prixNormal <= 0) {
      const e = new Error(`Prix invalide pour ${productId} (${contenance})`);
      e.status = 500; e.code = 'PRIX_INVALIDE';
      throw e;
    }

    // Prix appliquÃ© : flash si Ã©ligible, sinon normal
    let prixUnitaire = prixNormal;
    let source = 'normal';

    const flash = flashParProductId.get(productId);
    if (article.estVenteFlash === true && flash) {
      const prixFlash = Number(flash.prixFlash);
      if (Number.isFinite(prixFlash) && prixFlash > 0 && prixFlash < prixNormal) {
        prixUnitaire = prixFlash;
        source = 'flash';
      }
    }

    const sousTotalCents = Math.round(prixUnitaire * quantite * 100);
    totalCents += sousTotalCents;

    detail.push({
      productId,
      nom: prod.nom,
      contenance,
      quantite,
      prixNormal,
      prixUnitaire,
      source,
      sousTotalCents,
    });
  }

  // Appliquer la rÃ©duction promo (si la commande en a une)
  const reduction = Number(commande.reductionAppliquee || 0);
  if (Number.isFinite(reduction) && reduction > 0 && reduction < 100) {
    totalCents = Math.round(totalCents * (1 - reduction / 100));
  }

  return { montantCents: totalCents, detail, reduction };
}

app.post('/create-payment-intent', requireUser, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(503).json({
        error: 'Stripe non configurÃ© sur le serveur'
      });
    }

    if (!db) {
      return res.status(503).json({
        error: 'Base de donnÃ©es indisponible'
      });
    }

    // VÃ©rifier le profil du client connectÃ©
    const userDoc = await db
      .collection('users')
      .doc(req.uid)
      .get();

    if (!userDoc.exists) {
      return res.status(403).json({
        error: 'Profil utilisateur introuvable. Veuillez vous reconnecter.'
      });
    }

    const userData = userDoc.data();

    const email = String(userData.email || '')
      .trim()
      .toLowerCase();

    const verifiedEmail = String(userData.verifiedContactEmail || '')
      .trim()
      .toLowerCase();

    // VÃ©rification obligatoire de l'adresse de contact MissOdora
    const emailVerified =
      userData.emailContactVerified === true &&
      email !== '' &&
      email === verifiedEmail;

    if (!emailVerified) {
      return res.status(403).json({
        error: 'EMAIL_NOT_VERIFIED',
        message: 'Veuillez vÃ©rifier votre adresse e-mail de contact avant de procÃ©der au paiement.'
      });
    }

    const { commandeId, expectedAmount, codePromo } = req.body;
	console.log('ðŸ“¥ /create-payment-intent reÃ§u:', {
  uid: req.uid,
  commandeId,
  expectedAmount,
  codePromo,
});

const codePromoNormalise =
  typeof codePromo === 'string' ? codePromo.trim().toUpperCase() : '';

const reductionPromo = codePromoNormalise
  ? promoCodes[codePromoNormalise]
  : 0;
  console.log('ðŸŽ Promo backend:', {
  codePromoNormalise: codePromoNormalise || null,
  reductionPromo,
});

if (codePromoNormalise && reductionPromo === undefined) {
  return res.status(400).json({
    error: 'PROMO_INVALIDE',
    message: 'Ce code promotionnel est invalide.'
  });
}

if (!commandeId || typeof commandeId !== 'string' || !commandeId.trim()) {
  return res.status(400).json({
    error: 'COMMANDE_ID_REQUIRED',
    message: 'Identifiant de commande obligatoire.'
  });
}

// =====================================================
// MODE SÃ‰CURISÃ‰ : recalcul serveur obligatoire
// =====================================================

      if (commandeId) {
  // 1) Chercher par ID Firestore direct (commandes normales)
  let commandeRef = db.collection('commandes').doc(String(commandeId));
  let commandeSnap = await commandeRef.get();

  // 2) Si non trouvÃ©e, chercher par guestOrderId (commandes invitÃ© migrÃ©es)
  if (!commandeSnap.exists) {
    const q = db.collection('commandes')
      .where('guestOrderId', '==', String(commandeId))
      .where('userId', '==', req.uid)
      .limit(1);

    const snapshot = await q.get();

    if (!snapshot.empty) {
      commandeSnap = snapshot.docs[0];
      commandeRef = commandeSnap.ref;
    }
  }

  if (!commandeSnap.exists) {
    return res.status(404).json({
      error: 'COMMANDE_INTROUVABLE',
      message: 'Cette commande est introuvable.'
    });
  }
      const commande = commandeSnap.data();

      // La commande doit appartenir au client authentifiÃ©
      if (String(commande.userId || '') !== req.uid) {
        return res.status(403).json({
          error: 'COMMANDE_NON_AUTORISEE',
          message: 'Cette commande ne vous appartient pas.'
        });
      }

      // La commande doit Ãªtre payante (statut en attente)
      if (!estStatutPayable(commande.statut)) {
        return res.status(409).json({
          error: 'COMMANDE_NON_PAYABLE',
          message: `Cette commande n'est pas dans un Ã©tat payable (statut: ${commande.statut || 'inconnu'}).`
        });
      }

 

      // Recalcul serveur
      let recalcul;
      try {
        recalcul = await recalculerMontantCommande({
  ...commande,
  codePromo: codePromoNormalise || null,
  reductionAppliquee: reductionPromo
});
      } catch (e) {
        return res.status(e.status || 400).json({
          error: e.code || 'RECALCUL_IMPOSSIBLE',
          message: e.message
        });
      }

      // Comparer avec le montant attendu cÃ´tÃ© client (si fourni)
      const expected = Number(expectedAmount);
      if (Number.isFinite(expected) && expected > 0) {
        const ecart = Math.abs(recalcul.montantCents - expected);
        if (ecart > 1) {
          return res.status(409).json({
            error: 'MONTANT_MODIFIE',
            message: 'Le prix de votre commande a changÃ©. VÃ©rifiez le nouveau montant avant de payer.',
            montantRecalcule: recalcul.montantCents,
            montantAttendu: expected,
            detail: recalcul.detail,
            reduction: recalcul.reduction
          });
        }
      }


// =====================================================
// ðŸ” VÃ‰RIFIER ET RÃ‰UTILISER LE PAYMENTINTENT EXISTANT
// =====================================================

if (commande.stripePaymentIntentId) {
  const ancienIntent = await stripe.paymentIntents.retrieve(
    commande.stripePaymentIntentId
  );

  // VÃ©rifier l'identitÃ© de la commande et du client
  if (
    ancienIntent.metadata?.uid !== req.uid ||
    ancienIntent.metadata?.commandeId !== commandeRef.id ||
    ancienIntent.currency !== 'eur'
  ) {
    return res.status(409).json({
      error: 'PAYMENT_INTENT_INCOHERENT',
      message: 'Le paiement associÃ© Ã  cette commande doit Ãªtre vÃ©rifiÃ©.'
    });
  }

  // Un paiement rÃ©ussi ne doit jamais Ãªtre remplacÃ©
  // VÃ©rifier le lien entre le PaymentIntent et la tentative Firestore
  const tentativePaiement = commande.paymentCreationAttempt || null;
  const attemptIdStripe = String(ancienIntent.metadata?.attemptId || '');
  const attemptIdFirestore = String(tentativePaiement?.attemptId || '');

  if (attemptIdStripe) {
    if (
      !tentativePaiement ||
      attemptIdFirestore !== attemptIdStripe ||
      String(tentativePaiement.paymentIntentId || '') !== ancienIntent.id ||
      String(tentativePaiement.status || '') !== 'created' ||
      Number(tentativePaiement.amountCents) !== ancienIntent.amount ||
      commande.paymentCreationLock
    ) {
      return res.status(409).json({
        error: 'PAYMENT_INTENT_TENTATIVE_INCOHERENTE',
        message: 'Le paiement prÃ©cÃ©dent doit Ãªtre vÃ©rifiÃ© avant de recommencer.'
      });
    }
  } else if (tentativePaiement || commande.paymentCreationLock) {
    // Refuser un ancien PaymentIntent mÃ©langÃ© avec le nouveau systÃ¨me
    return res.status(409).json({
      error: 'PAYMENT_INTENT_TENTATIVE_INCOHERENTE',
      message: 'Le paiement prÃ©cÃ©dent doit Ãªtre vÃ©rifiÃ© avant de recommencer.'
    });
  }
  if (ancienIntent.status === 'succeeded') {
    return res.status(409).json({
      error: 'COMMANDE_DEJA_PAYEE',
      message: 'Cette commande a dÃ©jÃ  Ã©tÃ© payÃ©e.',
      paymentIntentId: ancienIntent.id
    });
  }

  // Un paiement en cours ne doit jamais Ãªtre remplacÃ©
  if (ancienIntent.status === 'processing') {
    return res.status(409).json({
      error: 'PAIEMENT_EN_COURS',
      message: 'Votre paiement est en cours de traitement.'
    });
  }

  // Si le montant a changÃ©, vÃ©rifier si l'ancien paiement
  // peut Ãªtre annulÃ© sans risque.
  if (ancienIntent.amount !== recalcul.montantCents) {

    // Annulation automatique uniquement si :
    // - le paiement attend un moyen de paiement ;
    // - aucun moyen de paiement n'est associÃ©.
    if (
      ancienIntent.status === 'requires_payment_method' &&
      !ancienIntent.payment_method
    ) {
      console.log('â™»ï¸ Ancien PaymentIntent incomplet Ã  remplacer:', {
        paymentIntentId: ancienIntent.id,
        ancienMontant: ancienIntent.amount,
        nouveauMontant: recalcul.montantCents
      });

      await stripe.paymentIntents.cancel(ancienIntent.id);

      console.log('âœ… Ancien PaymentIntent annulÃ©:', ancienIntent.id);
    } else {
      return res.status(409).json({
        error: 'MONTANT_PAYMENT_INTENT_MODIFIE',
        message: 'Le paiement prÃ©cÃ©dent doit Ãªtre vÃ©rifiÃ© avant de modifier son montant.'
      });
    }
  } else {

    // MÃªme montant : rÃ©utiliser le paiement existant
    if (
      ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(
        ancienIntent.status
      )
    ) {
      console.log('â™»ï¸ RÃ©utilisation du PaymentIntent existant:', {
        commandeId: commandeRef.id,
        paymentIntentId: ancienIntent.id,
        status: ancienIntent.status
      });

      return res.json({
        clientSecret: ancienIntent.client_secret,
        paymentIntentId: ancienIntent.id,
        montantRecalcule: recalcul.montantCents
      });
    }

    // Un paiement annulÃ© peut Ãªtre remplacÃ©
    if (ancienIntent.status !== 'canceled') {
      return res.status(409).json({
        error: 'PAYMENT_INTENT_NON_REUTILISABLE',
        message: 'Le paiement prÃ©cÃ©dent doit Ãªtre vÃ©rifiÃ© avant de recommencer.'
      });
    }
  }
}

      
      const attemptId = crypto.randomUUID();
      const idempotencyKey = `missodora-${attemptId}`;

      console.log('ðŸ” RÃ©servation du paiement:', {
        uid: req.uid,
        commandeId: commandeRef.id,
        attemptId,
        montantCents: recalcul.montantCents
      });

      // 1. RÃ©server la commande AVANT tout appel Ã  Stripe.
      const reservation = await db.runTransaction(async (transaction) => {
        const currentSnap = await transaction.get(commandeRef);

        if (!currentSnap.exists) {
          return {
            ok: false,
            status: 404,
            error: 'COMMANDE_INTROUVABLE',
            message: 'Cette commande est introuvable.'
          };
        }

        const current = currentSnap.data();

        if (String(current.userId || '') !== req.uid) {
          return {
            ok: false,
            status: 403,
            error: 'COMMANDE_NON_AUTORISEE',
            message: 'Cette commande ne vous appartient pas.'
          };
        }

        if (!estStatutPayable(current.statut)) {
          return {
            ok: false,
            status: 409,
            error: 'COMMANDE_NON_PAYABLE',
            message: 'Cette commande ne peut plus Ãªtre payÃ©e.'
          };
        }

        // VÃ©rifier qu'aucun autre paiement n'a Ã©tÃ© rÃ©servÃ©.
        const lock = current.paymentCreationLock || {};
        const expiration = lock.expiresAt;

        let expirationMs = 0;

        if (expiration && typeof expiration.toMillis === 'function') {
          expirationMs = expiration.toMillis();
        } else if (expiration instanceof Date) {
          expirationMs = expiration.getTime();
        } else if (expiration) {
          expirationMs = new Date(expiration).getTime();
        }

        if (expirationMs > Date.now()) {
          return {
            ok: false,
            status: 409,
            error: 'PAIEMENT_DEJA_EN_PREPARATION',
            message: 'Un paiement est dÃ©jÃ  en cours de prÃ©paration.'
          };
        }

        const previousAttempt = current.paymentCreationAttempt || {};
        const previousStatus = String(previousAttempt.status || '');

        // Ne jamais relancer aveuglÃ©ment une tentative incertaine.
        if (['creating', 'uncertain', 'succeeded'].includes(previousStatus)) {
          return {
            ok: false,
            status: 409,
            error: 'TENTATIVE_PAIEMENT_A_VERIFIER',
            message: 'Une tentative de paiement prÃ©cÃ©dente doit Ãªtre vÃ©rifiÃ©e.'
          };
        }

        // Une tentative crÃ©Ã©e ne peut Ãªtre remplacÃ©e que si son ancien
        // PaymentIntent a Ã©tÃ© vÃ©rifiÃ© et annulÃ© par le contrÃ´le prÃ©cÃ©dent.
        if (
          previousStatus === 'created' &&
          (
            !current.stripePaymentIntentId ||
            String(current.stripePaymentIntentId) !==
              String(commande.stripePaymentIntentId || '')
          )
        ) {
          return {
            ok: false,
            status: 409,
            error: 'ANCIEN_PAIEMENT_A_VERIFIER',
            message: 'Le paiement prÃ©cÃ©dent doit Ãªtre vÃ©rifiÃ©.'
          };
        }

        // VÃ©rifier que la commande n'a pas changÃ© depuis le recalcul.
        const articlesIdentiques =
          JSON.stringify(current.articles || []) ===
          JSON.stringify(commande.articles || []);

        const totauxIdentiques =
          current.total === commande.total &&
          current.montantTotal === commande.montantTotal &&
          current.montant === commande.montant;

        if (
          !articlesIdentiques ||
          !totauxIdentiques ||
          current.statut !== commande.statut
        ) {
          return {
            ok: false,
            status: 409,
            error: 'COMMANDE_MODIFIEE',
            message: 'La commande a changÃ©. Veuillez actualiser avant de payer.'
          };
        }

        // VÃ©rifier que le PaymentIntent n'a pas changÃ© entre-temps.
        if (
          String(current.stripePaymentIntentId || '') !==
          String(commande.stripePaymentIntentId || '')
        ) {
          return {
            ok: false,
            status: 409,
            error: 'PAIEMENT_MODIFIE',
            message: 'Le paiement de cette commande a changÃ©. Veuillez rÃ©essayer.'
          };
        }

        const maintenant = new Date();

        transaction.update(commandeRef, {
          paymentCreationAttempt: {
            attemptId,
            idempotencyKey,
            amountCents: recalcul.montantCents,
            codePromo: codePromoNormalise || null,
            reductionAppliquee: reductionPromo,
            status: 'creating',
            createdAt: maintenant,
            updatedAt: maintenant
          },
          paymentCreationLock: {
            attemptId,
            createdAt: maintenant,
            expiresAt: new Date(Date.now() + 2 * 60 * 1000)
          },
          montantRecalcule: recalcul.montantCents,
          detailFacturation: recalcul.detail,
          codePromo: codePromoNormalise || null,
          reductionAppliquee: reductionPromo,
          updatedAt: maintenant
        });

        return { ok: true };
      });

      if (!reservation.ok) {
        return res.status(reservation.status).json({
          error: reservation.error,
          message: reservation.message
        });
      }

      // 2. La rÃ©servation est enregistrÃ©e : on peut appeler Stripe.
      let paymentIntent;

      try {
        paymentIntent = await stripe.paymentIntents.create({
          amount: recalcul.montantCents,
          currency: 'eur',
          automatic_payment_methods: { enabled: true },
          metadata: {
            uid: req.uid,
            commandeId: commandeRef.id,
            attemptId,
            integration_check: 'accept_a_payment'
          }
        }, {
          idempotencyKey
        });
      } catch (stripeError) {
        // En cas d'erreur, on considÃ¨re le rÃ©sultat comme incertain :
        // Stripe peut avoir reÃ§u la demande malgrÃ© une rÃ©ponse perdue.
        try {
          await db.runTransaction(async (transaction) => {
            const snap = await transaction.get(commandeRef);

            if (!snap.exists) return;

            const latest = snap.data();
            const attempt = latest.paymentCreationAttempt || {};

            if (
              attempt.attemptId !== attemptId ||
              attempt.status !== 'creating'
            ) {
              return;
            }

            transaction.update(commandeRef, {
              paymentCreationAttempt: {
                ...attempt,
                status: 'uncertain',
                updatedAt: new Date(),
                errorCode: String(
                  stripeError.code || 'STRIPE_REQUEST_UNCERTAIN'
                ).slice(0, 80)
              },
              paymentCreationLock: FieldValue.delete(),
              updatedAt: new Date()
            });
          });
        } catch (firestoreError) {
          console.error(
            'Impossible de marquer la tentative comme incertaine:',
            firestoreError.message
          );
        }

        throw stripeError;
      }

      // 3. Enregistrer le PaymentIntent sans Ã©craser un webhook
      // qui aurait dÃ©jÃ  confirmÃ© le paiement.
      const finalisation = await db.runTransaction(async (transaction) => {
        const snap = await transaction.get(commandeRef);

        if (!snap.exists) {
          return { ok: false };
        }

        const latest = snap.data();
        const attempt = latest.paymentCreationAttempt || {};

        if (attempt.attemptId !== attemptId) {
          return { ok: false };
        }

        if (
  attempt.status === 'succeeded' &&
  latest.stripePaymentIntentId === paymentIntent.id
) {
  return { ok: true, alreadyPaid: true };
}

if (latest.statut === 'payÃ©e') {
  return { ok: false };
}

        if (attempt.status !== 'creating') {
          return { ok: false };
        }

        transaction.update(commandeRef, {
          stripePaymentIntentId: paymentIntent.id,
          montantRecalcule: recalcul.montantCents,
          detailFacturation: recalcul.detail,
          codePromo: codePromoNormalise || null,
          reductionAppliquee: reductionPromo,
          paymentCreationAttempt: {
            ...attempt,
            status: 'created',
            paymentIntentId: paymentIntent.id,
            updatedAt: new Date()
          },
          paymentCreationLock: FieldValue.delete(),
          updatedAt: new Date()
        });

        return { ok: true, alreadyPaid: false };
      });

      if (!finalisation.ok) {
        console.error(
          'PaymentIntent crÃ©Ã© mais enregistrement Firestore non confirmÃ©:',
          paymentIntent.id,
          attemptId
        );

        return res.status(409).json({
          error: 'PAYMENT_INTENT_CREATED_BUT_NOT_SAVED',
          message: 'Le paiement doit Ãªtre vÃ©rifiÃ© avant toute nouvelle tentative.'
        });
      }

      console.log('âœ… PaymentIntent enregistrÃ©:', {
        commandeId: commandeRef.id,
        paymentIntentId: paymentIntent.id,
        attemptId,
        status: finalisation.alreadyPaid ? 'succeeded' : 'created'
      });

      return res.json({
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        montantRecalcule: recalcul.montantCents,
        alreadyPaid: Boolean(finalisation.alreadyPaid)
      });


      
    }


  } catch (error) {
    console.error('âŒ Erreur crÃ©ation PaymentIntent:', error);

    return res.status(500).json({
      error: 'Impossible de crÃ©er le paiement'
    });
  }
});


// =====================================================
// ðŸ’³ TEST STRIPE
// =====================================================

app.get('/test-stripe', requireAdmin, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({
        status: 'ERROR',
        error: 'Stripe non configurÃ©'
      });
    }

    const balance = await stripe.balance.retrieve();

    return res.json({
      status: 'SUCCESS',
      message: 'Connexion Stripe OK',
      balance
    });

  } catch (error) {
    return res.status(500).json({
      status: 'ERROR',
      error: error.message
    });
  }
});

// =====================================================
// ðŸ‘‘ ESPACE ADMINISTRATEUR
// =====================================================


// ðŸ“‹ LISTE DES UTILISATEURS
app.get('/admin/users', requireAdmin, async (req, res) => {
  try {
    // VÃ©rifier Firestore avant de rÃ©cupÃ©rer les utilisateurs
    if (!db) {
      return res.status(503).json({
        error: 'Base de donnÃ©es Firestore indisponible'
      });
    }

    const pageToken = req.query.pageToken || undefined;

    const result = await adminAuth.listUsers(1000, pageToken);

    // RÃ©cupÃ©rer Ã©galement les profils Firestore
    const users = await Promise.all(
      result.users.map(async (user) => {
        let profileData = {};

        try {
          const profileDoc = await db
            .collection('users')
            .doc(user.uid)
            .get();

          if (profileDoc.exists) {
            profileData = profileDoc.data();
          }
        } catch (profileError) {
          console.error(
            'Erreur lecture profil Firestore:',
            user.uid,
            profileError.message
          );
        }

       

        const contactEmail = String(
          profileData.email || ''
        ).trim().toLowerCase();

        const verifiedContactEmail = String(
          profileData.verifiedContactEmail || ''
        ).trim().toLowerCase();

        return {
          uid: user.uid,
          email: user.email || null,
          displayName: user.displayName || null,
          disabled: user.disabled,

          // VÃ©rification de connexion Firebase
          emailVerified: user.emailVerified,

          // VÃ©rification de l'adresse de contact par Brevo
          emailContactVerified:
            profileData.emailContactVerified === true &&
            contactEmail !== '' &&
            contactEmail === verifiedContactEmail,

          contactEmail: profileData.email || null,
          verifiedContactEmail:
            profileData.verifiedContactEmail || null,
          emailContactVerifiedAt:
            profileData.emailContactVerifiedAt || null,

          creationTime: user.metadata.creationTime,
          lastSignInTime: user.metadata.lastSignInTime,
          isAdmin: user.customClaims?.admin === true
        };
      })
    );

    return res.json({
      success: true,
      users,
      nextPageToken: result.pageToken || null
    });

  } catch (error) {
    console.error('Erreur liste utilisateurs:', error);

    return res.status(500).json({
      error: 'Impossible de rÃ©cupÃ©rer les utilisateurs'
    });
  }
});


// ðŸ”’ BLOQUER UN COMPTE CLIENT
app.post('/admin/users/:uid/block', requireAdmin, async (req, res) => {
  try {
    const uid = req.params.uid;

    if (!uid || uid === req.adminUid) {
      return res.status(400).json({
        error: 'Action impossible sur ce compte'
      });
    }

    const user = await adminAuth.getUser(uid);

    if (
  uid === 'RjXNXKxqjUfOdzeR5rD1pvFYLkL2' ||
  user.customClaims?.admin === true
) {
  return res.status(403).json({
    error: 'Action impossible sur un compte administrateur'
  });
}

    await adminAuth.updateUser(uid, {
      disabled: true
    });

    await adminAuth.revokeRefreshTokens(uid);

    console.log('ðŸ”’ Compte client bloquÃ©:', uid);

    return res.json({
      success: true,
      message: 'Compte bloquÃ© avec succÃ¨s',
      uid
    });

  } catch (error) {
    console.error('Erreur blocage utilisateur:', error);

    return res.status(
      error.code === 'auth/user-not-found' ? 404 : 500
    ).json({
      error: 'Impossible de bloquer ce compte'
    });
  }
});

// ðŸ”“ DÃ‰BLOQUER UN COMPTE CLIENT
app.post('/admin/users/:uid/unblock', requireAdmin, async (req, res) => {
  try {
    const uid = req.params.uid;

    if (!uid || uid === req.adminUid) {
      return res.status(400).json({
        error: 'Action impossible sur ce compte'
      });
    }

    const user = await adminAuth.getUser(uid);

    if (
  uid === 'RjXNXKxqjUfOdzeR5rD1pvFYLkL2' ||
  user.customClaims?.admin === true
) {
  return res.status(403).json({
    error: 'Action impossible sur un compte administrateur'
  });
}

    await adminAuth.updateUser(uid, {
      disabled: false
    });

    console.log('ðŸ”“ Compte client dÃ©bloquÃ©:', uid);

    return res.json({
      success: true,
      message: 'Compte dÃ©bloquÃ© avec succÃ¨s',
      uid
    });

  } catch (error) {
    console.error('Erreur dÃ©blocage utilisateur:', error);

    return res.status(
      error.code === 'auth/user-not-found' ? 404 : 500
    ).json({
      error: 'Impossible de dÃ©bloquer ce compte'
    });
  }
});

// =====================================================
// ðŸ“¦ LISTE DE TOUTES LES COMMANDES (ADMIN)
// =====================================================

app.get('/admin/orders', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(limitRaw, 1), 200)
      : 100;

    const statutFilter = String(req.query.statut || '').trim().toLowerCase();
    const searchFilter = String(req.query.search || '').trim().toLowerCase();

    let q = db.collection('commandes');
    if (statutFilter) {
      q = q.where('statut', '==', statutFilter);
    }
    q = q.orderBy('createdAt', 'desc').limit(Math.min(limit * 5, 500));

    const snapshot = await q.get();

    const clientsParCommande = new Map();

await Promise.all(
  snapshot.docs.map(async (docSnap) => {
    const data = docSnap.data();

    const client = await getCommandeClientInfo(data);

    clientsParCommande.set(docSnap.id, client);
  })
);

    const orders = snapshot.docs
      .map((docSnap) => {
        const data = docSnap.data();
        const client = clientsParCommande.get(docSnap.id) || {};
        return {
          id: docSnap.id,
          userId: data.userId || null,
          clientEmail: client.email || null,
          clientName: client.displayName || null,
          clientDisabled: client.disabled,
          statut: data.statut || 'inconnu',
          total: Number(data.total || 0),
          montantRecalcule: Number(data.montantRecalcule || 0),
          reductionAppliquee: Number(data.reductionAppliquee || 0),
          codePromo: data.codePromo || null,
          articlesCount: Array.isArray(data.articles) ? data.articles.length : 0,
          articles: Array.isArray(data.articles) ? data.articles : [],
          adresseLivraison: data.adresseLivraison || null,
          stripePaymentIntentId: data.stripePaymentIntentId || null,
          stripePaymentStatus: data.stripePaymentStatus || null,
          datePaiement: toISO(data.datePaiement),
          createdAt: toISO(data.createdAt),
          updatedAt: toISO(data.updatedAt)
        };
      })
      .filter((o) => {
        if (!searchFilter) return true;
        return (
          (o.clientEmail || '').toLowerCase().includes(searchFilter) ||
          (o.clientName || '').toLowerCase().includes(searchFilter) ||
          o.id.toLowerCase().includes(searchFilter) ||
          (o.userId || '').toLowerCase().includes(searchFilter)
        );
      })
      .slice(0, limit);

    return res.json({
      success: true,
      orders,
      count: orders.length
    });
  } catch (error) {
    console.error('Erreur liste commandes admin:', error);
    return res.status(500).json({ error: 'Impossible de rÃ©cupÃ©rer les commandes' });
  }
});

// =====================================================
// ðŸ“¦ DÃ‰TAIL D'UNE COMMANDE (ADMIN)
// =====================================================

app.get('/admin/orders/:id', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const orderId = String(req.params.id || '').trim();
    if (!orderId) {
      return res.status(400).json({ error: 'ID commande requis' });
    }

    const docSnap = await db.collection('commandes').doc(orderId).get();
    if (!docSnap.exists) {
      return res.status(404).json({ error: 'Commande introuvable' });
    }

    const data = docSnap.data();

    const client = await getCommandeClientInfo(data);

    return res.json({
      success: true,
      order: {
        id: docSnap.id,
        userId: data.userId || null,
        client,
        statut: data.statut || 'inconnu',
        total: Number(data.total || 0),
        montantRecalcule: Number(data.montantRecalcule || 0),
        reductionAppliquee: Number(data.reductionAppliquee || 0),
        codePromo: data.codePromo || null,
        articles: Array.isArray(data.articles) ? data.articles : [],
        adresseLivraison: data.adresseLivraison || null,
        stripePaymentIntentId: data.stripePaymentIntentId || null,
        stripePaymentStatus: data.stripePaymentStatus || null,
        datePaiement: toISO(data.datePaiement),
        createdAt: toISO(data.createdAt),
        updatedAt: toISO(data.updatedAt)
      }
    });
  } catch (error) {
    console.error('Erreur dÃ©tail commande admin:', error);
    return res.status(500).json({ error: 'Impossible de charger la commande' });
  }
});

// =====================================================
// â¤ï¸ SANTÃ‰ DU SERVEUR
// =====================================================

app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    stripe: !!stripe,
    firebaseAdmin: !!adminAuth,
    port: PORT,
    environment: isIsolatedTest ? 'TEST ISOLÃ‰' : 'PRODUCTION',
    routes: [
      '/health',
      '/test-stripe',
      '/create-payment-intent',
	  '/webhook/stripe',
      '/verify-promo',
      '/admin/users',
      '/admin/users/:uid/block',
      '/admin/users/:uid/unblock',
	  '/profile/email-verification/request',
      '/profile/email-verification/confirm',
    ]
  });
});

// =====================================================
// ðŸ  ACCUEIL SERVEUR
// =====================================================

app.get('/', (req, res) => {
  res.json({
    message: 'Serveur MissOdora - Render',
    environment: isIsolatedTest ? 'TEST ISOLÃ‰' : 'PRODUCTION',
    endpoints: [
      '/health',
      '/test-stripe',
      '/create-payment-intent',
	  '/webhook/stripe',
      '/verify-promo',
      '/admin/users',
      '/admin/users/:uid/block',
      '/admin/users/:uid/unblock',
	  '/profile/email-verification/request',
      '/profile/email-verification/confirm',
    ]
  });
});

// =====================================================
// ðŸš€ DÃ‰MARRAGE RENDER
// =====================================================

app.listen(PORT, '0.0.0.0', () => {
  console.log(`ðŸš€ Server running on port ${PORT}`);

  console.log(
    'ðŸ“ URL Render: https://missodora-backend-server.onrender.com'
  );

  console.log(
    'ðŸ“ Health Check: https://missodora-backend-server.onrender.com/health'
  );

  console.log('ðŸ“‹ Routes disponibles :');
  console.log('   POST /verify-promo');
  console.log('   POST /create-payment-intent');
  console.log('   GET  /health');
  console.log('   GET  /test-stripe');
  console.log('   GET  /');
  console.log('   GET  /admin/users');
  console.log('   POST /admin/users/:uid/block');
  console.log('   POST /admin/users/:uid/unblock');
});

console.log('âœ… Serveur Render dÃ©marrÃ© avec succÃ¨s');
