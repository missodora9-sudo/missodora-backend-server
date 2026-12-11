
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
const { creerStorageAdapterGCS } = require('./storageAdapterGCS');
const { creerStorageAdapterMemoire } = require('./storageAdapterMemoire');

// =====================================================
// ⚡ CONFIGURATION ENVIRONNEMENT
// =====================================================

dotenv.config({ override: false });

// =====================================================
// 🔐 INITIALISATION UNIQUE FIREBASE ADMIN
// =====================================================

const isIsolatedTest = process.env.MISSODORA_ENV === 'test';

if (isIsolatedTest) {
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const expectedProject = 'demo-no-project';

  if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080') {
    throw new Error('ISOLATION REFUSÉE : Firestore Emulator incorrect.');
  }

  if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9099') {
    throw new Error('ISOLATION REFUSÉE : Authentication Emulator incorrect.');
  }

  const configuredProjects = [
    process.env.GCLOUD_PROJECT,
    process.env.GOOGLE_CLOUD_PROJECT,
    process.env.FIREBASE_PROJECT_ID
  ].filter(Boolean);

  if (configuredProjects.some(id => id !== expectedProject)) {
    throw new Error('ISOLATION REFUSÉE : identifiant de projet incompatible.');
  }

  if (!process.env.STRIPE_SECRET_KEY ||
      !process.env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    throw new Error('ISOLATION REFUSÉE : Stripe doit être en mode TEST.');
  }

  console.log('MODE TEST ISOLÉ : demo-no-project');
  console.log('Clé Firebase de production : non utilisée');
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
      console.error('❌ Fichier Firebase Admin introuvable');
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

    console.log('✅ Firebase Admin connecté avec succès');
    console.log('✅ Firestore disponible');
    console.log('✅ Firebase Authentication Admin prêt');
  }
} catch (error) {
  console.error('❌ Erreur initialisation Firebase Admin:', error.message);

  if (isIsolatedTest) {
    throw error;
  }
}
let storageAdapter;

if (isIsolatedTest) {
  storageAdapter = creerStorageAdapterMemoire().adapter;
} else {
  if (!firebaseReady) {
    throw new Error(
      'DEMARRAGE_REFUSE : Firebase Admin non initialise.'
    );
  }

  if (
    !process.env.GCS_BUCKET_NAME ||
    !process.env.GCS_BUCKET_NAME.trim()
  ) {
    throw new Error(
      'DEMARRAGE_REFUSE : GCS_BUCKET_NAME manquant.'
    );
  }

  storageAdapter = creerStorageAdapterGCS({
    bucketName: process.env.GCS_BUCKET_NAME,
    keyFilename: firebaseKeyPath,
    isIsolatedTest: false
  });
}

const serviceFactures = creerServiceFactures({
  db,
  FieldValue,
  firebaseKeyPath,
  isIsolatedTest,
  storageAdapter
});
const brevoConfigured = !isIsolatedTest && !!process.env.BREVO_API_KEY;

console.log(
  brevoConfigured
    ? '✅ Service e-mail Brevo configuré'
    : '❌ Clé API Brevo indisponible'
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
// 👤 INFORMATIONS CLIENT D'UNE COMMANDE
// Priorité au snapshot conservé dans la commande.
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
      // Le compte peut avoir été supprimé.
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
// ⚠️ GESTION DES ERREURS
// =====================================================

process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught Exception:', error);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled Rejection:', promise, reason);
});

// =====================================================
// 💳 STRIPE
// =====================================================

console.log(
  'STRIPE_SECRET_KEY:',
  process.env.STRIPE_SECRET_KEY ? '✓ Présente' : '✗ Manquante'
);

let stripe;

if (
  !process.env.STRIPE_SECRET_KEY ||
  !process.env.STRIPE_SECRET_KEY.startsWith('sk_')
) {
  console.error('❌ STRIPE_SECRET_KEY manquante ou incorrecte');
  console.log('⚠️ Serveur démarré sans Stripe');
} else {
  stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  console.log('✅ Stripe configuré');
}

// =====================================================
// 🚀 EXPRESS
// =====================================================

const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST'],
  credentials: true
}));


 // =====================================================
 // STRIPE WEBHOOK — CONFIRMATION DES PAIEMENTS
 // Cette route doit être AVANT express.json()
 // =====================================================


app.post('/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !db || !process.env.STRIPE_WEBHOOK_SECRET) {
    console.error('[STRIPE WEBHOOK] Configuration manquante');
    return res.status(503).send('Webhook non configuré');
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

  if (
  !['payment_intent.succeeded', 'payment_intent.canceled'].includes(event.type)
) {
  return res.status(200).json({ received: true, ignored: true });
}

  const paymentIntent = event.data.object;

  try {
    const uid = String(paymentIntent.metadata?.uid || '');
    const commandeId = String(paymentIntent.metadata?.commandeId || '');
    const attemptId = String(paymentIntent.metadata?.attemptId || '');

    if (!uid || !commandeId) {
      console.error('[STRIPE WEBHOOK] Métadonnées manquantes');
      return res.status(400).send('Métadonnées manquantes');
    }

    const commandeRef = db.collection('commandes').doc(commandeId);
    const eventRef = db.collection('stripe_webhook_events').doc(event.id);
	    // =====================================================
    // ANNULATION DÉFINITIVE D'UN PAYMENTINTENT
    // =====================================================
    if (event.type === 'payment_intent.canceled') {
      const resultatAnnulation = await db.runTransaction(async (transaction) => {
        const eventSnap = await transaction.get(eventRef);

        if (eventSnap.exists) {
          return { duplicate: true };
        }

        const commandeSnap = await transaction.get(commandeRef);

        if (!commandeSnap.exists) {
          transaction.create(eventRef, {
            status: 'rejected',
            reason: 'Commande introuvable lors de l’annulation',
            createdAt: new Date()
          });

          return { released: false };
        }

        const commande = commandeSnap.data();

        if (String(commande.userId || '') !== uid) {
          transaction.create(eventRef, {
            status: 'rejected',
            reason: 'Propriétaire incorrect lors de l’annulation',
            commandeId,
            createdAt: new Date()
          });

          return { released: false };
        }

        const tentative = commande.paymentCreationAttempt || null;

// Ne jamais libérer une réservation si le paiement est déjà confirmé.
if (
  commande.statut === 'payée' ||
  String(tentative?.status || '') === 'succeeded'
) {
  transaction.create(eventRef, {
    status: 'rejected',
    reason: 'Annulation refusée : paiement déjà confirmé',
    commandeId,
    attemptId,
    paymentIntentId: paymentIntent.id,
    createdAt: new Date()
  });

  return { released: false, alreadyPaid: true };
}

        if (
  !attemptId ||
  !tentative ||
  String(tentative.attemptId || '') !== attemptId ||
  (
    tentative.paymentIntentId &&
    String(tentative.paymentIntentId) !== paymentIntent.id
  )
)
		{
          transaction.create(eventRef, {
            status: 'rejected',
            reason: 'Tentative incorrecte lors de l’annulation',
            commandeId,
            attemptId,
            createdAt: new Date()
          });

          return { released: false };
        }

        const codePromo = String(
          commande.codePromo || tentative.codePromo || ''
        ).trim().toUpperCase();

        const promoRef = codePromo
          ? db.collection('promo_codes').doc(codePromo)
          : null;

        const promoSnap = promoRef
          ? await transaction.get(promoRef)
          : null;

        const promo = promoSnap?.exists
          ? promoSnap.data()
          : null;

        const reservationCorrespond = Boolean(
          promo &&
          promo.status === 'reserved' &&
          String(promo.reservedByUid || '') === uid &&
          String(promo.reservedCommandeId || '') === commandeId &&
          String(promo.reservedAttemptId || '') === attemptId &&
          (
            !promo.reservedPaymentIntentId ||
            String(promo.reservedPaymentIntentId) === paymentIntent.id
          )
        );

        if (reservationCorrespond) {
          transaction.update(promoRef, {
            status: 'active',
            isActive: true,

            reservedByUid: null,
            reservedCommandeId: null,
            reservedAttemptId: null,
            reservedPaymentIntentId: null,
            reservedAt: null,

            updatedAt: new Date()
          });
        }

        transaction.update(commandeRef, {
          paymentCreationAttempt: {
            ...tentative,
            status: 'canceled',
            paymentIntentId: paymentIntent.id,
            canceledAt: new Date()
          },
          paymentCreationLock: FieldValue.delete(),
          updatedAt: new Date()
        });

        transaction.create(eventRef, {
          status: 'processed',
          type: event.type,
          commandeId,
          uid,
          attemptId,
          paymentIntentId: paymentIntent.id,
          promoReservationReleased: reservationCorrespond,
          createdAt: new Date()
        });

        return { released: reservationCorrespond };
      });

      console.log(
        '[STRIPE WEBHOOK] Annulation traitée :',
        commandeId,
        resultatAnnulation
      );

      return res.status(200).json({
        received: true,
        canceled: true
      });
    }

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
          reason: 'Propriétaire incorrect',
          commandeId,
          createdAt: new Date()
        });
        return;
      }

      const tentative = commande.paymentCreationAttempt || null;

      // Nouvelle méthode : vérification de la tentative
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
    reason: 'Statut de tentative non autorisé',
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
            reason: 'PaymentIntent différent de celui de la tentative',
            commandeId,
            attemptId,
            createdAt: new Date()
          });
          return;
        }
      } else {
        // Compatibilité avec les anciens paiements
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

	  // Vérification de la réservation du code promo dans cette transaction.
const codePromoCommande = String(
  tentative?.codePromo || commande.codePromo || ''
).trim().toUpperCase();

const promoRef = codePromoCommande
  ? db.collection('promo_codes').doc(codePromoCommande)
  : null;

const promoSnap = promoRef
  ? await transaction.get(promoRef)
  : null;

const promo = promoSnap?.exists
  ? promoSnap.data()
  : null;

const promoReservationCorrespond = Boolean(
  attemptId &&
  promo &&
  promo.status === 'reserved' &&
  String(promo.reservedByUid || '') === uid &&
  String(promo.reservedCommandeId || '') === commandeId &&
  String(promo.reservedAttemptId || '') === attemptId &&
  (
    !promo.reservedPaymentIntentId ||
    String(promo.reservedPaymentIntentId) === paymentIntent.id
  )
);
      // Consommation définitive du code promo après confirmation Stripe.
      // Le code n'est marqué utilisé que si sa réservation correspond
      // exactement à cette commande et à cette tentative.
      const marquerPromoCommeUtilise = () => {
        if (
  !codePromoCommande ||
  !promoReservationCorrespond ||
  !promoRef
) {
          return false;
        }

        transaction.update(promoRef, {
          status: 'used',
          isActive: false,

          usedByUid: uid,
          usedCommandeId: commandeId,
          usedPaymentIntentId: paymentIntent.id,
          usedAt: new Date(),

          reservedByUid: null,
          reservedCommandeId: null,
          reservedAttemptId: null,
          reservedPaymentIntentId: null,
          reservedAt: null,

          updatedAt: new Date()
        });

        return true;
      };

if (commande.statut === 'payée') {
  const memePaymentIntent =
    String(commande.stripePaymentIntentId || '') === paymentIntent.id;

  // Nettoyage uniquement si c'est bien le même paiement.

    if (memePaymentIntent) {
    marquerPromoCommeUtilise();
  }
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
      ? 'Paiement déjà enregistré'
      : 'Commande déjà payée par un autre PaymentIntent',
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
        statut: 'payée',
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
	        marquerPromoCommeUtilise();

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
    // Une erreur de génération ou d'archivage GCS ne doit jamais annuler ni faire échouer le paiement Stripe.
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
            montantCents: Number(paymentIntent.amount_received)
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
 // 🔐 PROTECTION DES ROUTES ADMINISTRATEUR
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
        error: 'Accès administrateur refusé'
      });
    }

    req.adminUid = decodedToken.uid;
    next();

  } catch (error) {
    console.error('Erreur authentification admin:', error.message);

    return res.status(401).json({
      error: 'Jeton invalide ou expiré'
    });
  }
};


// =====================================================
// 🔐 PROTECTION DES ROUTES CLIENTS CONNECTÉS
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

    // Date de la dernière authentification réelle du client
    req.authTime = Number(decodedToken.auth_time || 0);

    // Fournisseur utilisé pour l'authentification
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
// 📧 VÉRIFICATION DE L'ADRESSE E-MAIL DE CONTACT
// =====================================================

// ENVOYER UN CODE À L'ADRESSE DU PROFIL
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

    // Une authentification récente est obligatoire.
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
    error: 'Le compte administrateur ne peut pas être supprimé.',
    code: 'ADMIN_ACCOUNT_PROTECTED'
  });
}

    // Vérification des commandes : aucune commande payable ne doit rester.
    const ordersSnapshot = await db.collection('commandes')
      .where('userId', '==', req.uid)
      .get();

    for (const orderDoc of ordersSnapshot.docs) {
      const commande = orderDoc.data();

	   const statutCommande = String(commande.statut || '').trim().toLowerCase();

if (estStatutPayable(commande.statut) || statutCommande === 'en attente de paiement') {
        return res.status(409).json({
          error: 'Une commande est encore en attente. Veuillez la régler ou contacter MissOdora.',
          code: 'ACCOUNT_HAS_PENDING_ORDERS'
        });
      }

      // Vérification directe auprès de Stripe des paiements incertains.
      if (commande.stripePaymentIntentId) {
        if (typeof stripe === 'undefined' || !stripe) {
          return res.status(503).json({
            error: 'Vérification du paiement impossible. Réessayez ultérieurement.',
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
            '[ACCOUNT DELETE] Vérification Stripe impossible:',
            stripeError.message
          );

          return res.status(503).json({
            error: 'Impossible de vérifier un paiement associé à une commande.',
            code: 'PAYMENT_VERIFICATION_FAILED'
          });
        }

        if (!['succeeded', 'canceled'].includes(paymentIntent.status)) {
        return res.status(409).json({
         error: 'Un paiement est encore en cours ou nécessite une action. La suppression est temporairement bloquée.',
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

    // Suppression des données de profil uniquement.
    // Les commandes et leurs factures ne sont jamais supprimées.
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

    console.log('[ACCOUNT DELETE] Compte supprimé :', req.uid);

    return res.json({
      success: true,
      message: 'Votre compte a été supprimé. Vos commandes payées et leurs factures sont conservées.'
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
    error: 'Trop de demandes de vérification. Veuillez patienter avant de réessayer.',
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
        subject: 'Votre code de vérification MissOdora',
        textContent:
          `Bonjour,\n\n` +
          `Votre code de vérification MissOdora est : ${code}\n\n` +
          `Ce code est valable pendant 10 minutes.\n\n` +
          `Si vous n'avez pas demandé cette vérification, ignorez cet e-mail.\n\n` +
          `L'équipe MissOdora`,
        htmlContent: `
          <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#222">
            <h2 style="color:#b08d45">MissOdora</h2>
            <p>Bonjour,</p>
            <p>Voici votre code de vérification :</p>
            <div style="font-size:32px;font-weight:bold;letter-spacing:8px;padding:18px;background:#f7f3eb;text-align:center">
              ${code}
            </div>
            <p>Ce code est valable pendant <strong>10 minutes</strong>.</p>
            <p>Si vous n'avez pas demandé cette vérification, ignorez cet e-mail.</p>
            <p>L'équipe MissOdora</p>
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

    throw new Error('Échec de l’envoi via Brevo');
  }

}
  catch (mailError) {
  await verificationRef.delete();

  console.error('Erreur envoi e-mail Brevo:', mailError.message);

  return res.status(502).json({
    error: 'Impossible d’envoyer le code. Vérifiez votre adresse e-mail ou réessayez plus tard.'
  });
}




    console.log('📧 Code de vérification envoyé à :', email);

    return res.json({
      success: true,
      emailSentTo: email
    });

  } catch (error) {
    console.error('Erreur demande vérification e-mail:', error);

    return res.status(500).json({
      error: 'Erreur lors de la demande de vérification'
    });
  }
});


// CONFIRMER LE CODE REÇU
app.post('/profile/email-verification/confirm', requireUser, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({
        error: 'Base de données indisponible'
      });
    }

    const code = String(req.body.code || '').trim();

    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({
        error: 'Veuillez saisir un code à 6 chiffres.'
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
        error: 'Aucune demande de vérification en cours. Demandez un nouveau code.'
      });
    }

    const userData = userDoc.data();
    const verificationData = verificationDoc.data();

    const currentEmail = String(userData.email || '').trim().toLowerCase();

    // Le code ne doit plus fonctionner si l'adresse du profil a changé.
    if (!currentEmail || currentEmail !== verificationData.email) {
      await verificationRef.delete();

      return res.status(400).json({
        error: 'Votre adresse e-mail a changé. Demandez un nouveau code.'
      });
    }

    if (verificationData.expiresAt.toMillis() < Date.now()) {
      await verificationRef.delete();

      return res.status(400).json({
        error: 'Le code a expiré. Demandez un nouveau code.'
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

    console.log('✅ Adresse de contact vérifiée pour :', req.uid);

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
// 🎁 CODES PROMOTIONNELS
// =====================================================


app.post('/verify-promo', async (req, res) => {
  const { code } = req.body;

  if (!code || typeof code !== 'string') {
    return res.status(400).json({
      valid: false,
      reduction: 0,
      message: 'Code promo manquant'
    });
  }

  if (!db) {
    return res.status(503).json({
      valid: false,
      reduction: 0,
      message: 'Service de vérification indisponible'
    });
  }

  const upperCode = code.trim().toUpperCase();

  if (!upperCode) {
    return res.status(400).json({
      valid: false,
      reduction: 0,
      message: 'Code promo manquant'
    });
  }

  try {
    const promoRef = db.collection('promo_codes').doc(upperCode);
    const promoSnap = await promoRef.get();

    if (!promoSnap.exists) {
      return res.json({
        valid: false,
        reduction: 0,
        message: 'Code promo invalide'
      });
    }

    const promo = promoSnap.data();

    if (
      promo.isActive !== true ||
      promo.status === 'used' ||
      promo.status === 'reserved' ||
      promo.usedAt ||
      promo.usedByUid ||
      promo.reservedByUid
    ) {
      return res.json({
        valid: false,
        reduction: 0,
        message: 'Ce code promo n’est plus disponible'
      });
    }

    if (promo.expiresAt) {
      const expDate = promo.expiresAt.toDate
        ? promo.expiresAt.toDate()
        : new Date(promo.expiresAt);

      if (
        Number.isNaN(expDate.getTime()) ||
        expDate.getTime() < Date.now()
      ) {
        return res.json({
          valid: false,
          reduction: 0,
          message: 'Code promo expiré'
        });
      }
    }

    const reduction = Number(promo.reduction);

    if (
      !Number.isFinite(reduction) ||
      reduction <= 0 ||
      reduction >= 100
    ) {
      return res.json({
        valid: false,
        reduction: 0,
        message: 'Réduction du code promo invalide'
      });
    }

    return res.json({
      valid: true,
      reduction,
      message: `Code promo valide : ${reduction}% de réduction !`
    });

  } catch (error) {
    console.error('[PROMO] Erreur vérification Firestore:', error);

    return res.status(500).json({
      valid: false,
      reduction: 0,
      message: 'Impossible de vérifier ce code promo'
    });
  }
});

// =====================================================
// 💳 CRÉATION PAYMENT INTENT
// =====================================================


// =====================================================
// 💳 CRÉATION PAYMENT INTENT — CLIENT VÉRIFIÉ OBLIGATOIRE
// =====================================================

// Index produitsData pour le recalcul serveur (source de vérité des prix)
const { produitsParMarque } = require('./data/produitsData');
const { prixParContenance } = require('./data/prixParContenance.cjs');
const ALL_PRODUCTS = Object.values(produitsParMarque).flat();
const PRODUCT_BY_ID = new Map(ALL_PRODUCTS.map((p) => [String(p.id), p]));

// Statuts autorisés pour le paiement
const STATUTS_PAYABLES = [
  'en_attente',
  'pending',
  'en attente',
  'en attente de paiement',
  'non payé'

];

// Statuts autorisés pour une commande après paiement
const STATUTS_COMMANDE = [
  'payée',
  'expédiée',
  'livrée',
  'annulée'
];

function estStatutPayable(statut) {
  return STATUTS_PAYABLES.includes(
    String(statut || '').trim().toLowerCase()
  );
}

// Recalcul serveur du montant d'une commande.
// Retourne { montantCents, detail } ou lève une erreur avec { status, code, message }.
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
    if (!article || typeof article !== 'object' || Array.isArray(article)) {
      const e = new Error('Article invalide');
      e.status = 400;
      e.code = 'ARTICLE_INVALIDE';
      throw e;
    }

    const productIdBrut = String(article.productId || article.id || '').trim();
    const productId = productIdBrut.replace(/-\d+ml$/i, '');

    const quantiteBrute = article.quantite ?? article.quantity ?? 1;

const quantite =
  typeof quantiteBrute === 'number' ||
  (typeof quantiteBrute === 'string' && quantiteBrute.trim() !== '')
    ? Number(quantiteBrute)
    : NaN;

    if (!Number.isSafeInteger(quantite) || quantite < 1) {
      const e = new Error('Quantité invalide');
      e.status = 400;
      e.code = 'QUANTITE_INVALIDE';
      throw e;
    }

    const contenance =
  typeof article.contenance === 'string'
    ? article.contenance.trim()
    : '';

if (!contenance) {
  const e = new Error(`Contenance absente pour le produit ${productId}`);
  e.status = 400;
  e.code = 'CONTENANCE_MANQUANTE';
  throw e;
}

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

        // Prix de référence : exclusivement depuis la grille tarifaire serveur
const grilleProduit = prixParContenance?.[prod.nom];

if (
  !grilleProduit ||
  !Object.prototype.hasOwnProperty.call(grilleProduit, contenance)
) {
  const e = new Error(`Contenance non tarifée pour ${productId} (${contenance})`);
  e.status = 400;
  e.code = 'CONTENANCE_NON_TARIFEE';
  throw e;
}

const prixNormal = Number(grilleProduit[contenance]);

if (!Number.isFinite(prixNormal) || prixNormal <= 0) {
  const e = new Error(`Prix invalide pour ${productId} (${contenance})`);
  e.status = 500;
  e.code = 'PRIX_INVALIDE';
  throw e;
}

    // Prix appliqué : flash si éligible, sinon normal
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

if (!Number.isSafeInteger(sousTotalCents) || sousTotalCents <= 0) {
  const e = new Error('Sous-total invalide');
  e.status = 400;
  e.code = 'MONTANT_ARTICLE_INVALIDE';
  throw e;
}

totalCents += sousTotalCents;

if (!Number.isSafeInteger(totalCents)) {
  const e = new Error('Total de commande invalide');
  e.status = 400;
  e.code = 'MONTANT_COMMANDE_INVALIDE';
  throw e;
}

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

  // Appliquer la réduction promo (si la commande en a une)
  const reduction = Number(commande.reductionAppliquee || 0);
  if (Number.isFinite(reduction) && reduction > 0 && reduction < 100) {
    totalCents = Math.round(totalCents * (1 - reduction / 100));
  }
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    const e = new Error('Montant final invalide');
    e.status = 400;
    e.code = 'MONTANT_COMMANDE_INVALIDE';
    throw e;
  }

  return { montantCents: totalCents, detail, reduction };
}

app.post('/create-payment-intent', requireUser, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(503).json({
        error: 'Stripe non configuré sur le serveur'
      });
    }

    if (!db) {
      return res.status(503).json({
        error: 'Base de données indisponible'
      });
    }

    // Vérifier le profil du client connecté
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

    // Vérification obligatoire de l'adresse de contact MissOdora
    const emailVerified =
      userData.emailContactVerified === true &&
      email !== '' &&
      email === verifiedEmail;

    if (!emailVerified) {
      return res.status(403).json({
        error: 'EMAIL_NOT_VERIFIED',
        message: 'Veuillez vérifier votre adresse e-mail de contact avant de procéder au paiement.'
      });
    }

    const { commandeId, expectedAmount, codePromo } = req.body;
	console.log('📥 /create-payment-intent reçu:', {
  uid: req.uid,
  commandeId,
  expectedAmount,
  codePromo,
});

const codePromoNormalise =
  typeof codePromo === 'string' ? codePromo.trim().toUpperCase() : '';

let reductionPromo = 0;
let promoData = null;

if (codePromoNormalise) {
  const promoRef = db.collection('promo_codes').doc(codePromoNormalise);
  const promoSnap = await promoRef.get();

  if (!promoSnap.exists) {
    return res.status(400).json({
      error: 'CODE_PROMO_INVALIDE',
      message: 'Ce code promo est invalide.'
    });
  }

  promoData = promoSnap.data();

  if (
    promoData.isActive !== true ||
    promoData.status === 'used' ||
    promoData.usedAt ||
    promoData.usedByUid
  ) {
    return res.status(400).json({
      error: 'CODE_PROMO_INDISPONIBLE',
      message: 'Ce code promo n’est plus disponible.'
    });
  }

  if (promoData.expiresAt) {
    const dateExpiration = promoData.expiresAt.toDate
      ? promoData.expiresAt.toDate()
      : new Date(promoData.expiresAt);

    if (
      Number.isNaN(dateExpiration.getTime()) ||
      dateExpiration.getTime() < Date.now()
    ) {
      return res.status(400).json({
        error: 'CODE_PROMO_EXPIRE',
        message: 'Ce code promo est expiré.'
      });
    }
  }

  reductionPromo = Number(promoData.reduction);

  if (
    !Number.isFinite(reductionPromo) ||
    reductionPromo <= 0 ||
    reductionPromo >= 100
  ) {
    return res.status(400).json({
      error: 'REDUCTION_PROMO_INVALIDE',
      message: 'La réduction de ce code promo est invalide.'
    });
  }
}
  console.log('🎁 Promo backend:', {
  codePromoNormalise: codePromoNormalise || null,
  reductionPromo,
});


if (!commandeId || typeof commandeId !== 'string' || !commandeId.trim()) {
  return res.status(400).json({
    error: 'COMMANDE_ID_REQUIRED',
    message: 'Identifiant de commande obligatoire.'
  });
}

// =====================================================
// MODE SÉCURISÉ : recalcul serveur obligatoire
// =====================================================

      if (commandeId) {
  // 1) Chercher par ID Firestore direct (commandes normales)
  let commandeRef = db.collection('commandes').doc(String(commandeId));
  let commandeSnap = await commandeRef.get();

  // 2) Si non trouvée, chercher par guestOrderId (commandes invité migrées)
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


      // La commande doit appartenir au client authentifié
      if (String(commande.userId || '') !== req.uid) {
        return res.status(403).json({
          error: 'COMMANDE_NON_AUTORISEE',
          message: 'Cette commande ne vous appartient pas.'
        });
      }

      // La commande doit être payante (statut en attente)
      if (!estStatutPayable(commande.statut)) {
        return res.status(409).json({
          error: 'COMMANDE_NON_PAYABLE',
          message: `Cette commande n'est pas dans un état payable (statut: ${commande.statut || 'inconnu'}).`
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

      // Comparer avec le montant attendu côté client (si fourni)
      const expected = Number(expectedAmount);
      if (Number.isFinite(expected) && expected > 0) {
        const ecart = Math.abs(recalcul.montantCents - expected);
        if (ecart > 1) {
          return res.status(409).json({
            error: 'MONTANT_MODIFIE',
            message: 'Le prix de votre commande a changé. Vérifiez le nouveau montant avant de payer.',
            montantRecalcule: recalcul.montantCents,
            montantAttendu: expected,
            detail: recalcul.detail,
            reduction: recalcul.reduction
          });
        }
      }


// =====================================================
// 🔐 VÉRIFIER ET RÉUTILISER LE PAYMENTINTENT EXISTANT
// =====================================================

if (commande.stripePaymentIntentId) {
  const ancienIntent = await stripe.paymentIntents.retrieve(
    commande.stripePaymentIntentId
  );

  // Vérifier l'identité de la commande et du client
  if (
    ancienIntent.metadata?.uid !== req.uid ||
    ancienIntent.metadata?.commandeId !== commandeRef.id ||
    ancienIntent.currency !== 'eur'
  ) {
    return res.status(409).json({
      error: 'PAYMENT_INTENT_INCOHERENT',
      message: 'Le paiement associé à cette commande doit être vérifié.'
    });
  }

  // Un paiement réussi ne doit jamais être remplacé
  // Vérifier le lien entre le PaymentIntent et la tentative Firestore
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
        message: 'Le paiement précédent doit être vérifié avant de recommencer.'
      });
    }
  } else if (tentativePaiement || commande.paymentCreationLock) {
    // Refuser un ancien PaymentIntent mélangé avec le nouveau système
    return res.status(409).json({
      error: 'PAYMENT_INTENT_TENTATIVE_INCOHERENTE',
      message: 'Le paiement précédent doit être vérifié avant de recommencer.'
    });
  }
  if (ancienIntent.status === 'succeeded') {
    return res.status(409).json({
      error: 'COMMANDE_DEJA_PAYEE',
      message: 'Cette commande a déjà été payée.',
      paymentIntentId: ancienIntent.id
    });
  }

  // Un paiement en cours ne doit jamais être remplacé
  if (ancienIntent.status === 'processing') {
    return res.status(409).json({
      error: 'PAIEMENT_EN_COURS',
      message: 'Votre paiement est en cours de traitement.'
    });
  }

  // Vérifier que le PaymentIntent correspond aussi au code promo demandé.
const ancienCodePromo = String(
  tentativePaiement?.codePromo ?? commande.codePromo ?? ''
).trim().toUpperCase();

const ancienneReduction = Number(
  tentativePaiement?.reductionAppliquee ??
  commande.reductionAppliquee ??
  0
);

const memeCodePromo =
  ancienCodePromo === codePromoNormalise &&
  ancienneReduction === reductionPromo;

const parametresPaiementIdentiques =
  ancienIntent.amount === recalcul.montantCents &&
  memeCodePromo;

// Un PaymentIntent annulé peut toujours être remplacé.
if (ancienIntent.status === 'canceled') {
  // On continue vers la création d'une nouvelle tentative.
} else if (!parametresPaiementIdentiques) {

  // Annulation uniquement si aucun moyen de paiement n'est associé
  // et que Stripe attend encore un moyen de paiement.
  if (
    ancienIntent.status === 'requires_payment_method' &&
    !ancienIntent.payment_method
  ) {
    console.log('Ancien PaymentIntent à remplacer :', {
      paymentIntentId: ancienIntent.id,
      ancienMontant: ancienIntent.amount,
      nouveauMontant: recalcul.montantCents,
      ancienCodePromo,
      nouveauCodePromo: codePromoNormalise
    });

    const intentAnnule = await stripe.paymentIntents.cancel(
  ancienIntent.id
);

if (intentAnnule.status !== 'canceled') {
  return res.status(409).json({
    error: 'ANNULATION_PAIEMENT_NON_CONFIRMEE',
    message: 'L’annulation du paiement précédent n’a pas été confirmée par Stripe.'
  });
}

console.log('Ancien PaymentIntent annulé et confirmé :', intentAnnule.id);

  } else {
    return res.status(409).json({
      error: 'PAYMENT_INTENT_MODIFIE',
      message: 'Le paiement précédent doit être vérifié avant de modifier le montant ou le code promotionnel.'
    });
  }

} else {

  // Même montant et même code promo : réutilisation autorisée.
  if (
    [
      'requires_payment_method',
      'requires_confirmation',
      'requires_action'
    ].includes(ancienIntent.status)
  ) {
    console.log('Réutilisation du PaymentIntent existant :', {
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

    return res.status(409).json({
    error: 'PAYMENT_INTENT_NON_REUTILISABLE',
    message: 'Le paiement précédent doit être vérifié avant de recommencer.'
  });
  }
}

const attemptId = crypto.randomUUID();
      const idempotencyKey = `missodora-${attemptId}`;

      console.log('🔐 Réservation du paiement:', {
        uid: req.uid,
        commandeId: commandeRef.id,
        attemptId,
        montantCents: recalcul.montantCents
      });

      // 1. Réserver la commande AVANT tout appel à Stripe.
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
            message: 'Cette commande ne peut plus être payée.'
          };
        }

        // Vérifier qu'aucun autre paiement n'a été réservé.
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
            message: 'Un paiement est déjà en cours de préparation.'
          };
        }

        const previousAttempt = current.paymentCreationAttempt || {};
        const previousStatus = String(previousAttempt.status || '');

        // Ne jamais relancer aveuglément une tentative incertaine.
        if (['creating', 'uncertain', 'succeeded'].includes(previousStatus)) {
          return {
            ok: false,
            status: 409,
            error: 'TENTATIVE_PAIEMENT_A_VERIFIER',
            message: 'Une tentative de paiement précédente doit être vérifiée.'
          };
        }

        // Une tentative créée ne peut être remplacée que si son ancien
        // PaymentIntent a été vérifié et annulé par le contrôle précédent.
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
            message: 'Le paiement précédent doit être vérifié.'
          };
        }

        // Vérifier que la commande n'a pas changé depuis le recalcul.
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
            message: 'La commande a changé. Veuillez actualiser avant de payer.'
          };
        }

        // Vérifier que le PaymentIntent n'a pas changé entre-temps.
        if (
          String(current.stripePaymentIntentId || '') !==
          String(commande.stripePaymentIntentId || '')
        ) {
          return {
            ok: false,
            status: 409,
            error: 'PAIEMENT_MODIFIE',
            message: 'Le paiement de cette commande a changé. Veuillez réessayer.'
          };
        }


        // Vérifier et réserver le code promo dans la même transaction
        // que la commande, afin d'empêcher toute utilisation concurrente.

        const ancienCodePromoTransaction = String(
          previousAttempt.codePromo ?? current.codePromo ?? ''
        ).trim().toUpperCase();

        const ancienPromoRef = ancienCodePromoTransaction
          ? db.collection('promo_codes').doc(ancienCodePromoTransaction)
          : null;

        const nouveauPromoRef = codePromoNormalise
          ? db.collection('promo_codes').doc(codePromoNormalise)
          : null;

        let anciennePromoSnap = null;
        let nouvellePromoSnap = null;

        // Toutes les lectures Firestore doivent précéder les écritures.
        if (
          ancienCodePromoTransaction &&
          ancienCodePromoTransaction === codePromoNormalise
        ) {
          nouvellePromoSnap = await transaction.get(nouveauPromoRef);
          anciennePromoSnap = nouvellePromoSnap;
        } else {
          if (ancienPromoRef) {
            anciennePromoSnap = await transaction.get(ancienPromoRef);
          }

          if (nouveauPromoRef) {
            nouvellePromoSnap = await transaction.get(nouveauPromoRef);
          }
        }

        // Vérifier le nouveau code demandé.
        if (codePromoNormalise) {
          if (!nouvellePromoSnap || !nouvellePromoSnap.exists) {
            return {
              ok: false,
              status: 400,
              error: 'CODE_PROMO_INVALIDE',
              message: 'Ce code promo est invalide.'
            };
          }

          const promoCourante = nouvellePromoSnap.data();

          if (
            promoCourante.isActive !== true ||
            promoCourante.status === 'used' ||
            promoCourante.status === 'disabled' ||
            promoCourante.usedAt ||
            promoCourante.usedByUid
          ) {
            return {
              ok: false,
              status: 409,
              error: 'CODE_PROMO_INDISPONIBLE',
              message: 'Ce code promo n’est plus disponible.'
            };
          }

          if (promoCourante.expiresAt) {
            const expirationPromo = promoCourante.expiresAt.toDate
              ? promoCourante.expiresAt.toDate()
              : new Date(promoCourante.expiresAt);

            if (
              Number.isNaN(expirationPromo.getTime()) ||
              expirationPromo.getTime() < Date.now()
            ) {
              return {
                ok: false,
                status: 400,
                error: 'CODE_PROMO_EXPIRE',
                message: 'Ce code promo est expiré.'
              };
            }
          }

          if (Number(promoCourante.reduction) !== reductionPromo) {
            return {
              ok: false,
              status: 409,
              error: 'REDUCTION_PROMO_MODIFIEE',
              message: 'La réduction de ce code a changé. Veuillez réessayer.'
            };
          }

          const promoDejaReserve =
            promoCourante.status === 'reserved' ||
            !!promoCourante.reservedByUid ||
            !!promoCourante.reservedCommandeId ||
            !!promoCourante.reservedAttemptId ||
            !!promoCourante.reservedPaymentIntentId;

          const reservationPrecedenteCorrespond =
            previousStatus === 'created' &&
            String(promoCourante.reservedByUid || '') === req.uid &&
            String(promoCourante.reservedCommandeId || '') === commandeRef.id &&
            String(promoCourante.reservedAttemptId || '') ===
              String(previousAttempt.attemptId || '');

          if (promoDejaReserve && !reservationPrecedenteCorrespond) {
            return {
              ok: false,
              status: 409,
              error: 'CODE_PROMO_DEJA_RESERVE',
              message: 'Ce code promo est déjà réservé par un autre paiement.'
            };
          }
        }

        // Libérer l'ancien code uniquement si sa réservation appartient
        // bien à cette commande et à la tentative précédemment annulée.
        const anciennePromo = anciennePromoSnap?.exists
          ? anciennePromoSnap.data()
          : null;

        const ancienneReservationCorrespond =
          previousStatus === 'created' &&
          anciennePromo &&
          String(anciennePromo.reservedByUid || '') === req.uid &&
          String(anciennePromo.reservedCommandeId || '') === commandeRef.id &&
          String(anciennePromo.reservedAttemptId || '') ===
            String(previousAttempt.attemptId || '');

        if (
          ancienPromoRef &&
          ancienCodePromoTransaction !== codePromoNormalise &&
          ancienneReservationCorrespond
        ) {
          transaction.update(ancienPromoRef, {
            status: 'active',
            isActive: true,
            reservedByUid: null,
            reservedCommandeId: null,
            reservedAttemptId: null,
            reservedPaymentIntentId: null,
            reservedAt: null,
            updatedAt: new Date()
          });
        }

        // Réserver le nouveau code pour cette tentative.
        if (codePromoNormalise) {
          transaction.update(nouveauPromoRef, {
            status: 'reserved',
            reservedByUid: req.uid,
            reservedCommandeId: commandeRef.id,
            reservedAttemptId: attemptId,
            reservedPaymentIntentId: null,
            reservedAt: new Date(),
            updatedAt: new Date()
          });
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

      // 2. La réservation est enregistrée : on peut appeler Stripe.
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
        // En cas d'erreur, on considère le résultat comme incertain :
        // Stripe peut avoir reçu la demande malgré une réponse perdue.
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

      // 3. Enregistrer le PaymentIntent sans écraser un webhook
      // qui aurait déjà confirmé le paiement.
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

if (latest.statut === 'payée') {
  return { ok: false };
}


        if (attempt.status !== 'creating') {
          return { ok: false };
        }

        // Lier le code promo au PaymentIntent réellement créé par Stripe.
        // Toutes les lectures Firestore sont faites avant les écritures.
        let promoReservationOk = true;

        if (codePromoNormalise) {
          const promoRef = db
            .collection('promo_codes')
            .doc(codePromoNormalise);

          const promoSnap = await transaction.get(promoRef);

          if (!promoSnap.exists) {
            promoReservationOk = false;
          } else {
            const promo = promoSnap.data();

            const reservationCorrespond =
              promo.status === 'reserved' &&
              String(promo.reservedByUid || '') === req.uid &&
              String(promo.reservedCommandeId || '') === commandeRef.id &&
              String(promo.reservedAttemptId || '') === attemptId;

            if (reservationCorrespond) {
              transaction.update(promoRef, {
                reservedPaymentIntentId: paymentIntent.id,
                updatedAt: new Date()
              });
            } else {
              promoReservationOk = false;
            }
          }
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

        return {
          ok: true,
          alreadyPaid: false,
          promoReservationOk
        };
      });


      if (!finalisation.ok) {
        console.error(
          'PaymentIntent créé mais enregistrement Firestore non confirmé:',
          paymentIntent.id,
          attemptId
        );

        return res.status(409).json({
          error: 'PAYMENT_INTENT_CREATED_BUT_NOT_SAVED',
          message: 'Le paiement doit être vérifié avant toute nouvelle tentative.'
        });
      }


      // Une réservation promo non confirmée interdit de poursuivre le paiement.
      if (finalisation.promoReservationOk === false) {
        console.error(
          'Anomalie de réservation promo :',
          {
            commandeId: commandeRef.id,
            paymentIntentId: paymentIntent.id,
            attemptId,
            codePromo: codePromoNormalise
          }
        );

        try {
          const intentAnnule = await stripe.paymentIntents.cancel(
            paymentIntent.id
          );

          if (intentAnnule.status !== 'canceled') {
            console.error(
              'Annulation du PaymentIntent non confirmée :',
              intentAnnule.id,
              intentAnnule.status
            );

            return res.status(409).json({
              error: 'PROMO_RESERVATION_NON_CONFIRMEE',
              message: 'La réservation du code promo n’a pas été confirmée. Le paiement ne peut pas continuer.'
            });
          }

          console.log(
            'PaymentIntent annulé après anomalie de réservation promo :',
            intentAnnule.id
          );

        } catch (erreurAnnulation) {
          console.error(
            'Impossible de confirmer l’annulation après anomalie promo :',
            erreurAnnulation
          );

          return res.status(409).json({
            error: 'ANNULATION_PAYMENT_INTENT_NON_CONFIRMEE',
            message: 'Le paiement est bloqué et doit être vérifié avant toute nouvelle tentative.'
          });
        }

        return res.status(409).json({
          error: 'PROMO_RESERVATION_NON_CONFIRMEE',
          message: 'La réservation du code promo a échoué. Aucun paiement ne peut continuer.'
        });
      }


      console.log('✅ PaymentIntent enregistré:', {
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
    console.error('❌ Erreur création PaymentIntent:', error);

    return res.status(500).json({
      error: 'Impossible de créer le paiement'
    });
  }
});


// =====================================================
// 💳 TEST STRIPE
// =====================================================

app.get('/test-stripe', requireAdmin, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({
        status: 'ERROR',
        error: 'Stripe non configuré'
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
// 👑 ESPACE ADMINISTRATEUR
// =====================================================


// 📋 LISTE DES UTILISATEURS
app.get('/admin/users', requireAdmin, async (req, res) => {
  try {
    // Vérifier Firestore avant de récupérer les utilisateurs
    if (!db) {
      return res.status(503).json({
        error: 'Base de données Firestore indisponible'
      });
    }

    const pageToken = req.query.pageToken || undefined;

    const result = await adminAuth.listUsers(1000, pageToken);

    // Récupérer également les profils Firestore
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

          // Vérification de connexion Firebase
          emailVerified: user.emailVerified,

          // Vérification de l'adresse de contact par Brevo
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
      error: 'Impossible de récupérer les utilisateurs'
    });
  }
});


// 🔒 BLOQUER UN COMPTE CLIENT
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

    console.log('🔒 Compte client bloqué:', uid);

    return res.json({
      success: true,
      message: 'Compte bloqué avec succès',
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

// 🔓 DÉBLOQUER UN COMPTE CLIENT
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

    console.log('🔓 Compte client débloqué:', uid);

    return res.json({
      success: true,
      message: 'Compte débloqué avec succès',
      uid
    });

  } catch (error) {
    console.error('Erreur déblocage utilisateur:', error);

    return res.status(
      error.code === 'auth/user-not-found' ? 404 : 500
    ).json({
      error: 'Impossible de débloquer ce compte'
    });
  }
});

// =====================================================
// 📦 LISTE DE TOUTES LES COMMANDES (ADMIN)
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
    return res.status(500).json({ error: 'Impossible de récupérer les commandes' });
  }
});

// =====================================================
// 📦 DÉTAIL D'UNE COMMANDE (ADMIN)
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
    console.error('Erreur détail commande admin:', error);
    return res.status(500).json({ error: 'Impossible de charger la commande' });
  }
});

// =====================================================
// ❤️ SANTÉ DU SERVEUR
// =====================================================

app.put('/admin/orders/:id/status', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const commandeId = String(req.params.id || '').trim();
    const nouveauStatut = String(req.body?.statut || '').trim().toLowerCase();

    if (!commandeId) {
      return res.status(400).json({ error: 'ID commande requis' });
    }

    if (!STATUTS_COMMANDE.includes(nouveauStatut)) {
      return res.status(400).json({
        error: 'Statut invalide',
        statutsAutorises: STATUTS_COMMANDE
      });
    }

    const commandeRef = db.collection('commandes').doc(commandeId);
    const commandeSnap = await commandeRef.get();

    if (!commandeSnap.exists) {
      return res.status(404).json({ error: 'Commande introuvable' });
    }

    const commande = commandeSnap.data();
    const ancienStatut = String(commande.statut || '').trim().toLowerCase();

    if (ancienStatut === 'annulée') {
      return res.status(409).json({
        error: 'Une commande annulée ne peut plus changer de statut.'
      });
    }

    if (nouveauStatut === 'annulée' && ['expédiée', 'livrée'].includes(ancienStatut)) {
      return res.status(409).json({
        error: 'Une commande expédiée ou livrée ne peut pas être annulée.'
      });
    }

    await commandeRef.update({
      statut: nouveauStatut,
      statutModifiePar: req.adminUid,
      statutModifieLe: new Date(),
    });

    console.log(`[ADMIN] Commande ${commandeId} : ${ancienStatut} → ${nouveauStatut} (par ${req.adminUid})`);

    return res.json({
      success: true,
      commandeId,
      ancienStatut,
      nouveauStatut
    });
  } catch (error) {
    console.error('[ADMIN] Erreur changement statut commande:', error);
    return res.status(500).json({ error: 'Impossible de modifier le statut de la commande' });
  }
});

// =====================================================
// 🎁 GESTION DES CODES PROMO (ADMIN)
// =====================================================

app.get('/admin/promos', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const snapshot = await db.collection('promo_codes').orderBy('code', 'asc').get();
    const promos = snapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }));

    return res.json({ success: true, promos });
  } catch (error) {
    console.error('[ADMIN] Erreur liste promos:', error);
    return res.status(500).json({ error: 'Impossible de charger les codes promo' });
  }
});


app.post('/admin/promos', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const code = String(req.body?.code || '').trim().toUpperCase();
    const reduction = Number(req.body?.reduction);
    const expiresAt = req.body?.expiresAt
      ? new Date(req.body.expiresAt)
      : null;

    if (!code || code.length < 3 || code.length > 30) {
      return res.status(400).json({
        error: 'Code invalide (3 à 30 caractères)'
      });
    }

    if (!Number.isFinite(reduction) || reduction <= 0 || reduction >= 100) {
      return res.status(400).json({
        error: 'Réduction invalide (entre 1 et 99)'
      });
    }

    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      return res.status(400).json({
        error: 'Date d’expiration invalide'
      });
    }

    const docRef = db.collection('promo_codes').doc(code);

    const created = await db.runTransaction(async (transaction) => {
      const existing = await transaction.get(docRef);

      if (existing.exists) {
        return false;
      }

      transaction.create(docRef, {
        code,
        reduction,
        isActive: true,
        status: 'active',
        expiresAt,
        reservedByUid: null,
        reservedCommandeId: null,
        reservedAttemptId: null,
        reservedPaymentIntentId: null,
        reservedAt: null,
        usedByUid: null,
        usedCommandeId: null,
        usedPaymentIntentId: null,
        usedAt: null,
        createdAt: new Date(),
        createdBy: req.adminUid,
      });

      return true;
    });

    if (!created) {
      return res.status(409).json({
        error: 'Ce code existe déjà. Supprimez-le manuellement avant de le recréer.'
      });
    }

    console.log(`[ADMIN] Code promo créé : ${code} (${reduction}%)`);

    return res.status(201).json({
      success: true,
      code,
      reduction
    });

  } catch (error) {
    console.error('[ADMIN] Erreur création promo:', error);

    return res.status(500).json({
      error: 'Impossible de créer le code promo'
    });
  }
});



// =====================================================
// 🔒 DÉSACTIVATION D'UN CODE PROMO (ADMIN)
// =====================================================

app.post('/admin/promos/:code/disable', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const code = String(req.params.code || '').trim().toUpperCase();

    if (!code) {
      return res.status(400).json({ error: 'Code requis' });
    }

    const docRef = db.collection('promo_codes').doc(code);

    const result = await db.runTransaction(async (transaction) => {
      const docSnap = await transaction.get(docRef);

      if (!docSnap.exists) {
        return 'not_found';
      }

      const promo = docSnap.data();

      const estReserve =
        promo.status === 'reserved' ||
        !!promo.reservedByUid ||
        !!promo.reservedCommandeId ||
        !!promo.reservedAttemptId ||
        !!promo.reservedPaymentIntentId;

      if (estReserve) {
        return 'reserved';
      }

      if (
        promo.status === 'used' ||
        promo.usedAt ||
        promo.usedByUid
      ) {
        return 'used';
      }

      transaction.update(docRef, {
        isActive: false,
        status: 'disabled',
        updatedAt: new Date(),
      });

      return 'disabled';
    });

    if (result === 'not_found') {
      return res.status(404).json({ error: 'Code promo introuvable' });
    }

    if (result === 'reserved') {
      return res.status(409).json({
        error: 'Ce code est réservé à un paiement en cours.'
      });
    }

    if (result === 'used') {
      return res.status(409).json({
        error: 'Ce code a déjà été utilisé.'
      });
    }

    console.log(`[ADMIN] Code promo désactivé : ${code}`);

    return res.json({
      success: true,
      code,
      disabled: true
    });

  } catch (error) {
    console.error('[ADMIN] Erreur désactivation promo:', error);

    return res.status(500).json({
      error: 'Impossible de désactiver le code promo'
    });
  }
});


// =====================================================
// 🗑️ SUPPRESSION MANUELLE D'UN CODE PROMO (ADMIN)
// =====================================================

app.delete('/admin/promos/:code', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const code = String(req.params.code || '').trim().toUpperCase();

    if (!code) {
      return res.status(400).json({ error: 'Code requis' });
    }

    const docRef = db.collection('promo_codes').doc(code);

    const result = await db.runTransaction(async (transaction) => {
      const docSnap = await transaction.get(docRef);

      if (!docSnap.exists) {
        return 'not_found';
      }

      const promo = docSnap.data();

      const estReserve =
        promo.status === 'reserved' ||
        !!promo.reservedByUid ||
        !!promo.reservedCommandeId ||
        !!promo.reservedAttemptId ||
        !!promo.reservedPaymentIntentId;

      if (estReserve) {
        return 'reserved';
      }

      transaction.delete(docRef);

      return 'deleted';
    });

    if (result === 'not_found') {
      return res.status(404).json({
        error: 'Code promo introuvable'
      });
    }

    if (result === 'reserved') {
      return res.status(409).json({
        error: 'Impossible de supprimer ce code : un paiement est encore en cours.'
      });
    }

    console.log(`[ADMIN] Code promo supprimé définitivement : ${code}`);

    return res.json({
      success: true,
      code,
      deleted: true
    });

  } catch (error) {
    console.error('[ADMIN] Erreur suppression promo:', error);

    return res.status(500).json({
      error: 'Impossible de supprimer le code promo'
    });
  }
});


// =====================================================
// ⚡ GESTION DES VENTES FLASH (ADMIN)
// =====================================================

app.get('/admin/flash-sale', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const docSnap = await db.collection('flash_sales').doc('active_sale').get();

    if (!docSnap.exists) {
      return res.json({ success: true, flashSale: null });
    }

    const data = docSnap.data();
    const endTimestamp = Number(data.endTimestamp || 0);
    const isActive = endTimestamp > Date.now();

    return res.json({
      success: true,
      flashSale: {
        ...data,
        isActive,
        timeLeft: isActive ? Math.floor((endTimestamp - Date.now()) / 1000) : 0,
      },
    });
  } catch (error) {
    console.error('[ADMIN] Erreur lecture vente flash:', error);
    return res.status(500).json({ error: 'Impossible de charger la vente flash' });
  }
});

app.post('/admin/flash-sale', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const produitsDetail = Array.isArray(req.body?.produitsDetail)
      ? req.body.produitsDetail
      : [];
    const dureeHeures = Number(req.body?.dureeHeures || 24);

    if (produitsDetail.length === 0) {
      return res.status(400).json({ error: 'Aucun produit sélectionné' });
    }

    if (!Number.isFinite(dureeHeures) || dureeHeures <= 0 || dureeHeures > 168) {
      return res.status(400).json({ error: 'Durée invalide (1 à 168 heures)' });
    }

    const endTimestamp = Date.now() + dureeHeures * 60 * 60 * 1000;

    await db.collection('flash_sales').doc('active_sale').set({
      produitsDetail,
      endTimestamp,
      stockLeft: produitsDetail.reduce((sum, p) => sum + Number(p.stockLeft || 0), 0),
      createdAt: new Date(),
      createdBy: req.adminUid,
    });

    console.log(`[ADMIN] Vente flash créée : ${produitsDetail.length} produit(s), ${dureeHeures}h`);
    return res.json({ success: true, endTimestamp, produitsDetail });
  } catch (error) {
    console.error('[ADMIN] Erreur création vente flash:', error);
    return res.status(500).json({ error: 'Impossible de créer la vente flash' });
  }
});

app.delete('/admin/flash-sale', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    await db.collection('flash_sales').doc('active_sale').delete();
    console.log('[ADMIN] Vente flash arrêtée');
    return res.json({ success: true });
  } catch (error) {
    console.error('[ADMIN] Erreur arrêt vente flash:', error);
    return res.status(500).json({ error: 'Impossible d\'arrêter la vente flash' });
  }
});


// =====================================================
// 📊 STATISTIQUES ADMIN
// =====================================================

app.get('/admin/stats', requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: 'Firestore indisponible' });
    }

    const commandesSnap = await db.collection('commandes').get();
    const usersSnap = await db.collection('users').get();

    let chiffreAffaires = 0;
    let commandesPayees = 0;
    let commandesExpediees = 0;
    let commandesLivrees = 0;
    let commandesAnnulees = 0;
    let commandesEnAttente = 0;

    commandesSnap.docs.forEach((doc) => {
      const data = doc.data();
      const statut = String(data.statut || '').trim().toLowerCase();
      const montant = Number(data.montantRecalcule || data.total || 0);

      if (statut === 'payée' || statut === 'payee') {
        commandesPayees += 1;
        chiffreAffaires += montant;
      } else if (statut === 'expédiée' || statut === 'expediee') {
        commandesExpediees += 1;
        chiffreAffaires += montant;
      } else if (statut === 'livrée' || statut === 'livree') {
        commandesLivrees += 1;
        chiffreAffaires += montant;
      } else if (statut === 'annulée' || statut === 'annulee') {
        commandesAnnulees += 1;
      } else {
        commandesEnAttente += 1;
      }
    });

    return res.json({
      success: true,
      stats: {
        chiffreAffaires: Math.round(chiffreAffaires * 100) / 100,
        commandesPayees,
        commandesExpediees,
        commandesLivrees,
        commandesAnnulees,
        commandesEnAttente,
        totalCommandes: commandesSnap.size,
        totalUtilisateurs: usersSnap.size,
      }
    });
  } catch (error) {
    console.error('[ADMIN] Erreur stats:', error);
    return res.status(500).json({ error: 'Impossible de charger les statistiques' });
  }
});

app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    stripe: !!stripe,
    firebaseAdmin: !!adminAuth,
    port: PORT,
    environment: isIsolatedTest ? 'TEST ISOLÉ' : 'PRODUCTION',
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
// 🏠 ACCUEIL SERVEUR
// =====================================================

app.get('/', (req, res) => {
  res.json({
    message: 'Serveur MissOdora - Render',
    environment: isIsolatedTest ? 'TEST ISOLÉ' : 'PRODUCTION',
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
// 🚀 DÉMARRAGE RENDER
// =====================================================

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Server running on port ${PORT}`);

  console.log(
    '📍 URL Render: https://missodora-backend-server.onrender.com'
  );

  console.log(
    '📍 Health Check: https://missodora-backend-server.onrender.com/health'
  );

  console.log('📋 Routes disponibles :');
  console.log('   POST /verify-promo');
  console.log('   POST /create-payment-intent');
  console.log('   GET  /health');
  console.log('   GET  /test-stripe');
  console.log('   GET  /');
  console.log('   GET  /admin/users');
  console.log('   POST /admin/users/:uid/block');
  console.log('   POST /admin/users/:uid/unblock');
});

console.log('✅ Serveur Render démarré avec succès');
