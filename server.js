const express = require("express");
const cors = require("cors");
const Stripe = require("stripe");
const dotenv = require("dotenv");
const fs = require("fs");
const crypto = require("crypto");

const {
  getFirestore,
  FieldValue,
  FieldPath,
} = require("firebase-admin/firestore");

const { getApps, getApp, initializeApp, cert } = require("firebase-admin/app");

const { getAuth } = require("firebase-admin/auth");
const { logAdminAction } = require("./adminAuditLog");
const {
  STATUTS_CHIFFRE_AFFAIRES,
  chiffreAffairesDepuisCumulCentimes,
} = require("./adminStats");

const { creerServiceFactures } = require("./factures");
const { creerStorageAdapterGCS } = require("./storageAdapterGCS");
const { creerStorageAdapterMemoire } = require("./storageAdapterMemoire");
const {
  estStaging,
  libelleEnvironnement,
  validerDemarrageStaging,
  verifierProjetAdminStaging,
  evaluerDiagnosticProxy,
} = require("./stagingGuards");

// =====================================================
// ⚡ CONFIGURATION ENVIRONNEMENT
// =====================================================

dotenv.config({ override: false });

// =====================================================
// 🔐 INITIALISATION UNIQUE FIREBASE ADMIN
// =====================================================

const isIsolatedTest = process.env.MISSODORA_ENV === "test";
const isStaging = estStaging(process.env);
let stagingValidation = null;

if (isIsolatedTest) {
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const expectedProject = "demo-no-project";

  if (process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8180") {
    throw new Error("ISOLATION REFUSÉE : Firestore Emulator incorrect.");
  }

  if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== "127.0.0.1:9199") {
    throw new Error("ISOLATION REFUSÉE : Authentication Emulator incorrect.");
  }

  const configuredProjects = [
    process.env.GCLOUD_PROJECT,
    process.env.GOOGLE_CLOUD_PROJECT,
    process.env.FIREBASE_PROJECT_ID,
  ].filter(Boolean);

  if (configuredProjects.some((id) => id !== expectedProject)) {
    throw new Error("ISOLATION REFUSÉE : identifiant de projet incompatible.");
  }

  if (
    !process.env.STRIPE_SECRET_KEY ||
    !process.env.STRIPE_SECRET_KEY.startsWith("sk_test_")
  ) {
    throw new Error("ISOLATION REFUSÉE : Stripe doit être en mode TEST.");
  }

  console.log("MODE TEST ISOLÉ : demo-no-project");
  console.log("Clé Firebase de production : non utilisée");
}

if (isStaging) {
  stagingValidation = validerDemarrageStaging(process.env);
  if (!stagingValidation.ok) {
    throw new Error(`DEMARRAGE_REFUSE_STAGING : ${stagingValidation.code}`);
  }
  console.log("MODE STAGING : garde-fous valides");
  console.log("Projet Firebase staging : fourni");
  console.log("Stripe staging : mode test");
  console.log("E-mail Brevo staging : desactive");
}

let db = null;
let adminAuth = null;
let firebaseReady = false;
let firebaseKeyPath = null;
let moduleSessionsInvitees = null;

try {
  if (isIsolatedTest) {
    if (getApps().length === 0) {
      initializeApp({
        projectId: "demo-no-project",
      });
    }
    firebaseReady = true;
  } else if (isStaging) {
    firebaseKeyPath = stagingValidation.cheminCertificat;
    const serviceAccount = stagingValidation.certificat;
    if (
      !serviceAccount ||
      String(serviceAccount.project_id || "") !== stagingValidation.projet
    ) {
      throw new Error(
        "DEMARRAGE_REFUSE_STAGING : FIREBASE_CERTIFICAT_MAUVAIS_PROJET",
      );
    }
    if (getApps().length === 0) {
      initializeApp({
        credential: cert(serviceAccount),
        projectId: stagingValidation.projet,
      });
    }
    const projetAdmin = String(getApp().options.projectId || "");
    const verifProjetAdmin = verifierProjetAdminStaging(
      stagingValidation.projet,
      projetAdmin,
    );
    if (!verifProjetAdmin.ok) {
      throw new Error(`DEMARRAGE_REFUSE_STAGING : ${verifProjetAdmin.code}`);
    }
    firebaseReady = true;
  } else {
    firebaseKeyPath =
      process.env.GOOGLE_APPLICATION_CREDENTIALS ||
      "/etc/secrets/missodora-c1ced-firebase-adminsdk-fbsvc-6713db9fbe.json";

    if (!fs.existsSync(firebaseKeyPath)) {
      console.error("❌ Fichier Firebase Admin introuvable");
    } else {
      const serviceAccount = JSON.parse(
        fs.readFileSync(firebaseKeyPath, "utf8"),
      );

      if (getApps().length === 0) {
        initializeApp({
          credential: cert(serviceAccount),
        });
      }

      firebaseReady = true;
    }
  }

  if (firebaseReady) {
    db = getFirestore();
    adminAuth = getAuth();

    console.log("✅ Firebase Admin connecté avec succès");
    console.log("✅ Firestore disponible");
    console.log("✅ Firebase Authentication Admin prêt");
  }
} catch (error) {
  console.error("❌ Erreur initialisation Firebase Admin:", error.message);

  if (isIsolatedTest || isStaging) {
    throw error;
  }
}
let storageAdapter;

if (isIsolatedTest) {
  storageAdapter = creerStorageAdapterMemoire().adapter;
} else if (isStaging) {
  if (!firebaseReady) {
    throw new Error(
      "DEMARRAGE_REFUSE_STAGING : Firebase Admin non initialise.",
    );
  }
  storageAdapter = creerStorageAdapterGCS({
    bucketName: stagingValidation.bucket,
    keyFilename: firebaseKeyPath,
    isIsolatedTest: false,
  });
} else {
  if (!firebaseReady) {
    throw new Error("DEMARRAGE_REFUSE : Firebase Admin non initialise.");
  }

  if (!process.env.GCS_BUCKET_NAME || !process.env.GCS_BUCKET_NAME.trim()) {
    throw new Error("DEMARRAGE_REFUSE : GCS_BUCKET_NAME manquant.");
  }

  storageAdapter = creerStorageAdapterGCS({
    bucketName: process.env.GCS_BUCKET_NAME,
    keyFilename: firebaseKeyPath,
    isIsolatedTest: false,
  });
}

const serviceFactures = creerServiceFactures({
  db,
  FieldValue,
  firebaseKeyPath,
  isIsolatedTest,
  storageAdapter,
});
const brevoConfigured =
  !isIsolatedTest && !isStaging && !!process.env.BREVO_API_KEY;

console.log(
  brevoConfigured
    ? "✅ Service e-mail Brevo configuré"
    : "❌ Clé API Brevo indisponible",
);

function toISO(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === "object" && typeof value.seconds === "number") {
    return new Date(value.seconds * 1000).toISOString();
  }
  return null;
}

function identifiantClientAdmin(valeur) {
  if (typeof valeur !== "string") return null;
  const uid = valeur.trim();
  if (!uid || uid.length > 128) return null;
  if (uid.includes("@") || /\s/.test(uid) || uid.startsWith("guest_"))
    return null;
  return uid;
}

function commandeDuClient(data, uid) {
  return Boolean(data) && String(data.userId || "") === uid;
}

const TAILLE_PAGE_COMMANDES_CLIENT = 100;

function formaterCommandeClient(docSnap, uid) {
  const data = docSnap.data();
  if (!commandeDuClient(data, uid)) return null;
  return {
    id: docSnap.id,
    userId: uid,
    statut: data.statut || "inconnu",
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
    updatedAt: toISO(data.updatedAt),
  };
}

function champDatePresent(data) {
  return (
    Boolean(data) && Object.prototype.hasOwnProperty.call(data, "createdAt")
  );
}

function decrireDateCurseur(valeur) {
  if (valeur === null) return { kind: "null" };
  if (valeur === undefined) return null;
  if (typeof valeur.toDate === "function") {
    const date = valeur.toDate();
    return Number.isNaN(date.getTime())
      ? { kind: "null" }
      : { kind: "time", value: date.toISOString() };
  }
  if (valeur instanceof Date) {
    return Number.isNaN(valeur.getTime())
      ? { kind: "null" }
      : { kind: "time", value: valeur.toISOString() };
  }
  if (
    typeof valeur === "object" &&
    typeof valeur.seconds === "number" &&
    Number.isFinite(valeur.seconds)
  ) {
    const date = new Date(valeur.seconds * 1000);
    return Number.isNaN(date.getTime())
      ? { kind: "null" }
      : { kind: "time", value: date.toISOString() };
  }
  if (typeof valeur === "string") return { kind: "string", value: valeur };
  if (typeof valeur === "number" && Number.isFinite(valeur))
    return { kind: "number", value: valeur };
  if (typeof valeur === "boolean") return { kind: "bool", value: valeur };
  return { kind: "opaque" };
}

function valeurCurseurDate(date) {
  if (!date) return undefined;
  if (date.kind === "null") return null;
  if (date.kind === "time") {
    const valeur = new Date(date.value);
    return Number.isNaN(valeur.getTime()) ? undefined : valeur;
  }
  if (date.kind === "string") return date.value;
  if (date.kind === "number") return date.value;
  if (date.kind === "bool") return date.value;
  return undefined;
}

function dateCurseurValide(date) {
  if (!date || typeof date !== "object") return false;
  if (date.kind === "null" || date.kind === "opaque") return true;
  if (date.kind === "time")
    return (
      typeof date.value === "string" &&
      !Number.isNaN(new Date(date.value).getTime())
    );
  if (date.kind === "string") return typeof date.value === "string";
  if (date.kind === "number") return Number.isFinite(date.value);
  if (date.kind === "bool") return typeof date.value === "boolean";
  return false;
}

function decoderCurseurCommandesClient(valeur) {
  if (valeur === undefined || valeur === null || valeur === "") {
    return { phase: "dated" };
  }
  try {
    const json = JSON.parse(
      Buffer.from(String(valeur), "base64url").toString("utf8"),
    );
    if (!json || (json.phase !== "dated" && json.phase !== "undated"))
      return null;
    if (typeof json.id !== "string" || json.id.trim() === "") return null;
    if (json.phase === "undated")
      return { phase: "undated", id: json.id.trim() };
    if (!dateCurseurValide(json.createdAt)) return null;
    const createdAt =
      json.createdAt.kind === "null" || json.createdAt.kind === "opaque"
        ? { kind: json.createdAt.kind }
        : { kind: json.createdAt.kind, value: json.createdAt.value };
    return { phase: "dated", id: json.id.trim(), createdAt };
  } catch {
    return null;
  }
}

function encoderCurseurCommandesClient(curseur) {
  return Buffer.from(JSON.stringify(curseur), "utf8").toString("base64url");
}

function requeteRefuseeFauteIndex(error) {
  const code = error && error.code;
  if (code === 9 || code === "failed-precondition") return true;
  return /requires an index|FAILED_PRECONDITION/i.test(
    String((error && error.message) || ""),
  );
}

function instantDate(valeur) {
  if (valeur instanceof Date) return valeur.getTime();
  if (valeur && typeof valeur.toDate === "function")
    return valeur.toDate().getTime();
  if (valeur && typeof valeur.seconds === "number")
    return valeur.seconds * 1000;
  return NaN;
}

function comparerDatesCommandes(a, b) {
  const va = a.get("createdAt");
  const vb = b.get("createdAt");
  const ra =
    va === null || va === undefined
      ? 0
      : typeof va === "boolean"
        ? 1
        : typeof va === "number"
          ? 2
          : va instanceof Date ||
              typeof va.toDate === "function" ||
              typeof va.seconds === "number"
            ? 3
            : typeof va === "string"
              ? 4
              : 5;
  const rb =
    vb === null || vb === undefined
      ? 0
      : typeof vb === "boolean"
        ? 1
        : typeof vb === "number"
          ? 2
          : vb instanceof Date ||
              typeof vb.toDate === "function" ||
              typeof vb.seconds === "number"
            ? 3
            : typeof vb === "string"
              ? 4
              : 5;
  if (ra !== rb) return rb - ra;
  if (ra === 3) {
    const delta = instantDate(vb) - instantDate(va);
    if (delta !== 0 && !Number.isNaN(delta)) return delta;
  } else if (ra === 4 && va !== vb) {
    return va < vb ? 1 : -1;
  } else if (ra === 2 && va !== vb) {
    return vb - va;
  } else if (ra === 1 && va !== vb) {
    return vb === true ? 1 : -1;
  }
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

// =====================================================
// 👤 INFORMATIONS CLIENT D'UNE COMMANDE
// Priorité au snapshot conservé dans la commande.
// Firebase Auth sert uniquement de secours historique.
// =====================================================

async function getCommandeClientInfo(data) {
  const snapshot = data.clientSnapshot || {};

  const prenom = snapshot.prenom || "";
  const nom = snapshot.nom || "";

  let email = snapshot.email || null;
  let displayName = snapshot.displayName || `${prenom} ${nom}`.trim() || null;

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
    telephone: snapshot.telephone || null,
  };
}

const PORT = process.env.PORT || 10000;

// =====================================================
// ⚠️ GESTION DES ERREURS
// =====================================================

process.on("uncaughtException", (error) => {
  console.error("❌ Uncaught Exception:", error);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error("❌ Unhandled Rejection:", promise, reason);
});

// =====================================================
// 💳 STRIPE
// =====================================================

console.log(
  "STRIPE_SECRET_KEY:",
  process.env.STRIPE_SECRET_KEY ? "✓ Présente" : "✗ Manquante",
);

let stripe;

if (isStaging) {
  stripe = Stripe(stagingValidation.stripeKey);
  console.log("✅ Stripe staging configuré en mode test");
} else if (
  !process.env.STRIPE_SECRET_KEY ||
  !process.env.STRIPE_SECRET_KEY.startsWith("sk_")
) {
  console.error("❌ STRIPE_SECRET_KEY manquante ou incorrecte");
  console.log("⚠️ Serveur démarré sans Stripe");
} else {
  stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  console.log("✅ Stripe configuré");
}

const secretWebhookStripe = isStaging
  ? stagingValidation.webhook
  : process.env.STRIPE_WEBHOOK_SECRET;

// Simulateur Stripe local, actif seulement dans le mode test isolé.
// Il ne remplace jamais un appel Stripe hors de cet environnement.
const stripeSimule =
  isIsolatedTest && process.env.MISSODORA_STRIPE_SIMULE === "emulator";
const intentsSimules = new Map();
const clesIdempotenceSimulees = new Map();

function erreurStripeSimulee(type, code, statusCode) {
  const error = new Error(code);
  error.type = type;
  error.code = code;
  error.statusCode = statusCode;
  error.raw = { statusCode };
  return error;
}

// Libération uniquement si Stripe a répondu complètement qu'aucun
// PaymentIntent n'a été créé :
// - type StripeInvalidRequestError
// - statut HTTP 400 à 499, sauf 408, 409 et 429
// - aucun objet payment_intent
// - code différent de idempotency_error
// Timeout, réseau, 5xx, idempotency_error, rate limit, type absent
// ou réponse incomplète : la réservation est conservée.
function creationStripeDefinitivementAbsente(erreurStripe) {
  if (!erreurStripe || typeof erreurStripe !== "object") return false;
  if (erreurStripe.payment_intent || erreurStripe.raw?.payment_intent)
    return false;
  const type = erreurStripe.type;
  const code = erreurStripe.code;
  const statusCode = Number.isInteger(erreurStripe.statusCode)
    ? erreurStripe.statusCode
    : erreurStripe.raw?.statusCode;
  if (type === "StripeIdempotencyError" || code === "idempotency_error")
    return false;
  if (
    type === "StripeConnectionError" ||
    type === "StripeAPIError" ||
    type === "StripeRateLimitError"
  ) {
    return false;
  }
  if (type !== "StripeInvalidRequestError") return false;
  if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode >= 500)
    return false;
  if (statusCode === 408 || statusCode === 409 || statusCode === 429)
    return false;
  return true;
}

function scenarioStripe(req) {
  if (!stripeSimule) return null;
  const valeur = String(
    req.headers["x-missodora-stripe-scenario"] || "created",
  );
  const autorises = new Set([
    "created",
    "invalid_request",
    "connection",
    "timeout",
    "reponse_perdue",
    "idempotency",
    "api_error",
    "pause-avant-finalisation",
    "lecture-annulee",
    "lecture-processing",
    "lecture-succeeded",
    "lecture-devise-usd",
    "lecture-uid-incorrect",
    "lecture-commande-incorrecte",
    "lecture-attempt-incorrect",
    "lecture-montant-incorrect",
    "lecture-indisponible",
    "lecture-timeout",
    "conflit-already-exists",
    "conflit-precondition",
  ]);
  return autorises.has(valeur) ? valeur : "created";
}

async function creerPaymentIntentStripe(params, idempotencyKey, scenario) {
  if (!stripeSimule) {
    return stripe.paymentIntents.create(params, { idempotencyKey });
  }

  if (scenario === "invalid_request") {
    throw erreurStripeSimulee(
      "StripeInvalidRequestError",
      "parameter_invalid_integer",
      400,
    );
  }
  if (scenario === "idempotency") {
    throw erreurStripeSimulee(
      "StripeIdempotencyError",
      "idempotency_error",
      400,
    );
  }
  if (scenario === "api_error") {
    throw erreurStripeSimulee("StripeAPIError", "api_error", 500);
  }

  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new Error("Clé idempotence simulée absente.");
  }

  const empreinte = JSON.stringify(params);
  const entreeExistante = clesIdempotenceSimulees.get(idempotencyKey);

  if (entreeExistante) {
    if (entreeExistante.empreinte !== empreinte) {
      throw erreurStripeSimulee(
        "StripeIdempotencyError",
        "idempotency_error",
        400,
      );
    }

    const intentExistant = intentsSimules.get(entreeExistante.intentId);
    if (!intentExistant) {
      throw erreurStripeSimulee(
        "StripeInvalidRequestError",
        "resource_missing",
        404,
      );
    }

    return intentExistant;
  }

  if (scenario === "connection" || scenario === "timeout") {
    throw erreurStripeSimulee("StripeConnectionError", "connection_error");
  }

  const id = `pi_sim_${params.metadata.attemptId}`;
  const intent = {
    id,
    amount: params.amount,
    currency: params.currency,
    status: "requires_payment_method",
    client_secret: `${id}_secret_sim`,
    metadata: { ...params.metadata },
    payment_method: null,
    amount_received: 0,
  };

  intentsSimules.set(id, intent);
  clesIdempotenceSimulees.set(idempotencyKey, {
    empreinte,
    intentId: id,
  });

  if (scenario === "reponse_perdue") {
    throw erreurStripeSimulee("StripeConnectionError", "connection_error");
  }

  return intent;
}
function vuePaymentIntentSimule(intent, scenario) {
  if (!scenario || scenario === "created") return intent;
  const copie = {
    ...intent,
    metadata: { ...(intent.metadata || {}) },
  };
  if (scenario === "lecture-annulee") copie.status = "canceled";
  else if (scenario === "lecture-processing") copie.status = "processing";
  else if (scenario === "lecture-succeeded") {
    copie.status = "succeeded";
    copie.amount_received = copie.amount;
  } else if (scenario === "lecture-devise-usd") copie.currency = "usd";
  else if (scenario === "lecture-uid-incorrect") copie.metadata.uid = "intrus";
  else if (scenario === "lecture-commande-incorrecte")
    copie.metadata.commandeId = "autre-commande";
  else if (scenario === "lecture-attempt-incorrect")
    copie.metadata.attemptId = "tentative-etrangere";
  else if (scenario === "lecture-montant-incorrect") copie.amount = 1;
  return copie;
}

async function lirePaymentIntentStripe(id, scenario) {
  if (!stripeSimule) {
    return stripe.paymentIntents.retrieve(id);
  }
  if (scenario === "lecture-indisponible") {
    throw erreurStripeSimulee("StripeConnectionError", "connection_error");
  }
  if (scenario === "lecture-timeout") {
    throw erreurStripeSimulee("StripeConnectionError", "timeout");
  }
  const intent = intentsSimules.get(id);
  if (!intent) {
    throw erreurStripeSimulee(
      "StripeInvalidRequestError",
      "resource_missing",
      404,
    );
  }
  return vuePaymentIntentSimule(intent, scenario);
}

function classerErreurLectureStripe(erreurStripe) {
  if (!erreurStripe || typeof erreurStripe !== "object") return "temporaire";
  const type = erreurStripe.type;
  const code = erreurStripe.code;
  const statusCode = Number.isInteger(erreurStripe.statusCode)
    ? erreurStripe.statusCode
    : erreurStripe.raw?.statusCode;
  if (
    type === "StripeConnectionError" ||
    type === "StripeAPIError" ||
    type === "StripeRateLimitError" ||
    code === "connection_error" ||
    code === "timeout" ||
    code === "api_error"
  ) {
    return "temporaire";
  }
  if (statusCode === 408 || statusCode === 409 || statusCode === 429)
    return "temporaire";
  if (!Number.isInteger(statusCode) || statusCode >= 500) return "temporaire";
  if (code === "resource_missing" || statusCode === 404) return "absent";
  return "definitif";
}

function verifierObjetPaymentIntent(
  intent,
  { paymentIntentId, uid, commandeId, attemptId, typeEvenement },
) {
  const statutAttendu =
    typeEvenement === "payment_intent.succeeded" ? "succeeded" : "canceled";
  const montant =
    typeEvenement === "payment_intent.succeeded"
      ? Number(intent?.amount_received)
      : Number(intent?.amount);
  if (!intent || intent.id !== paymentIntentId) {
    return { ok: false, reason: "PaymentIntent relu différent de l’événement" };
  }
  if (
    String(intent.metadata?.uid || "") !== uid ||
    String(intent.metadata?.commandeId || "") !== commandeId ||
    String(intent.metadata?.attemptId || "") !== attemptId
  ) {
    return { ok: false, reason: "Métadonnées du PaymentIntent incorrectes" };
  }
  if (intent.currency !== "eur") {
    return {
      ok: false,
      reason: "Montant ou devise du PaymentIntent incorrect",
    };
  }
  if (intent.status !== statutAttendu) {
    return { ok: false, reason: "Statut Stripe incompatible avec l’événement" };
  }
  if (!Number.isSafeInteger(montant) || montant <= 0) {
    return {
      ok: false,
      reason: "Montant ou devise du PaymentIntent incorrect",
    };
  }
  return { ok: true, montant };
}

async function verifierPaymentIntentEvenement({
  id,
  uid,
  commandeId,
  attemptId,
  typeEvenement,
  scenario,
}) {
  let intent;
  try {
    intent = await lirePaymentIntentStripe(id, scenario);
  } catch (error) {
    const classe = classerErreurLectureStripe(error);
    if (classe === "temporaire") return { etat: "temporaire" };
    return {
      etat: "rejete",
      reason:
        classe === "absent"
          ? "PaymentIntent introuvable"
          : "Lecture du PaymentIntent refusée",
    };
  }
  const verification = verifierObjetPaymentIntent(intent, {
    paymentIntentId: id,
    uid,
    commandeId,
    attemptId,
    typeEvenement,
  });
  if (!verification.ok) return { etat: "rejete", reason: verification.reason };
  return { etat: "confirme", intent, montant: verification.montant };
}

function revaliderFlashTransaction({
  tentative,
  reservation,
  campagne,
  documentCampaignId,
  intent,
  typeEvenement,
  uid,
  commandeId,
  attemptId,
  paymentIntentId,
}) {
  const verification = verifierObjetPaymentIntent(intent, {
    paymentIntentId,
    uid,
    commandeId,
    attemptId,
    typeEvenement,
  });
  if (!verification.ok) return verification.reason;
  if (!tentative || String(tentative.attemptId || "") !== attemptId) {
    return "Tentative incorrecte lors de la relecture";
  }
  if (Number(tentative.amountCents) !== verification.montant) {
    return "Montant de la tentative différent du PaymentIntent";
  }
  if (
    tentative.paymentIntentId &&
    String(tentative.paymentIntentId) !== paymentIntentId
  ) {
    return "PaymentIntent différent de celui de la tentative";
  }
  if (!reservation || String(reservation.attemptId || "") !== attemptId) {
    return "Réservation flash absente";
  }
  if (
    String(reservation.uid || "") !== uid ||
    String(reservation.commandeId || "") !== commandeId ||
    reservation.montantCents !== verification.montant ||
    reservation.currency !== "eur"
  ) {
    return "Réservation flash non correspondante";
  }
  if (
    reservation.paymentIntentId &&
    String(reservation.paymentIntentId) !== paymentIntentId
  ) {
    return "PaymentIntent différent de la réservation";
  }
  if (!Object.prototype.hasOwnProperty.call(reservation, "groupes")) {
    const identifiant = String(reservation.campaignId || "");
    if (
      !identifiant ||
      identifiant !== String(tentative.flashCampaignId || "") ||
      identifiant !== String(documentCampaignId || "") ||
      !campagne ||
      identifiant !== String(campagne.campaignId || "")
    ) {
      return "Identifiants de campagne incohérents";
    }
    return null;
  }

  let groupes;
  try {
    groupes = normaliserGroupesReservation(reservation);
  } catch (error) {
    const status = error && error.status;
    const code = error && error.code;
    if (
      Number.isInteger(status) &&
      status >= 400 &&
      status < 500 &&
      typeof code === "string" &&
      code.trim() !== ""
    ) {
      return "Identifiants de campagne incohérents";
    }
    throw error;
  }

  const identifiantsGroupes = groupes.map((groupe) => groupe.campaignId);
  const identifiantsTentative = identifiantsDeTentativeFlash(
    tentative,
    groupes.length,
  );
  if (!identifiantsTentative.ok) return identifiantsTentative.reason;
  if (
    !listesCampagnesIdentiques(
      identifiantsGroupes,
      identifiantsTentative.identifiants,
    )
  ) {
    return "Identifiants de campagne incohérents";
  }
  if (groupes.length === 1) {
    const identifiant = identifiantsGroupes[0];
    if (
      identifiant !== String(documentCampaignId || "") ||
      !campagne ||
      identifiant !== String(campagne.campaignId || "")
    ) {
      return "Identifiants de campagne incohérents";
    }
  }
  return null;
}

function identifiantsDeTentativeFlash(tentative, nombreGroupes) {
  if (nombreGroupes > 1 && tentative.flashCampaignId) {
    return { ok: false, reason: "Identifiants de campagne incohérents" };
  }
  if (
    Array.isArray(tentative.flashCampaignIds) &&
    tentative.flashCampaignIds.length > 0
  ) {
    const identifiants = [];
    const vus = new Set();
    for (const id of tentative.flashCampaignIds) {
      if (typeof id !== "string" || id.trim() === "") {
        return { ok: false, reason: "Identifiants de campagne incohérents" };
      }
      const propre = id.trim();
      if (vus.has(propre)) {
        return { ok: false, reason: "Identifiants de campagne incohérents" };
      }
      vus.add(propre);
      identifiants.push(propre);
    }
    return { ok: true, identifiants };
  }
  if (nombreGroupes === 1 && tentative.flashCampaignId) {
    return { ok: true, identifiants: [String(tentative.flashCampaignId)] };
  }
  return { ok: false, reason: "Identifiants de campagne incohérents" };
}

function listesCampagnesIdentiques(gauche, droite) {
  if (gauche.length !== droite.length) return false;
  const a = [...gauche].sort();
  const b = [...droite].sort();
  return a.every((valeur, index) => valeur === b[index]);
}

function tentativeExigeConsommationFlash(tentative, attemptId) {
  if (!attemptId || !tentative) return false;
  if (tentative.flashCampaignId) return true;
  return (
    Array.isArray(tentative.flashCampaignIds) &&
    tentative.flashCampaignIds.length > 0
  );
}

function raisonNormalisationFlash(error) {
  const status = error && error.status;
  const code = error && error.code;
  if (
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500 &&
    typeof code === "string" &&
    code.trim() !== ""
  ) {
    return error.message || "Identifiants de campagne incohérents";
  }
  throw error;
}

async function lirePlanConsommationFlashSucces({
  transaction,
  db,
  tentative,
  attemptId,
  uid,
  commandeId,
  paymentIntentId,
  verificationFlash,
  montantRecu,
}) {
  const reservationRef = db
    .collection("flash_sale_reservations")
    .doc(attemptId);
  const reservationSnap = await transaction.get(reservationRef);
  const reservation = reservationSnap.exists ? reservationSnap.data() : null;
  const aGroupes = Boolean(
    reservation && Object.prototype.hasOwnProperty.call(reservation, "groupes"),
  );
  let groupes = null;
  let campagnesParId = null;
  let campagne = null;
  let documentCampaignId = "";

  if (aGroupes) {
    try {
      groupes = normaliserGroupesReservation(reservation);
    } catch (error) {
      return { ok: false, reason: raisonNormalisationFlash(error) };
    }
    campagnesParId = {};
    for (const groupe of groupes) {
      if (
        Object.prototype.hasOwnProperty.call(campagnesParId, groupe.campaignId)
      )
        continue;
      const snap = await transaction.get(
        db.collection("flash_sale_campaigns").doc(groupe.campaignId),
      );
      campagnesParId[groupe.campaignId] = snap.exists ? snap.data() : null;
    }
    if (groupes.length === 1) {
      documentCampaignId = groupes[0].campaignId;
      campagne = campagnesParId[documentCampaignId];
    }
  } else if (reservation?.campaignId) {
    documentCampaignId = String(reservation.campaignId);
    const snap = await transaction.get(
      db.collection("flash_sale_campaigns").doc(documentCampaignId),
    );
    campagne = snap.exists ? snap.data() : null;
  }

  if (verificationFlash.etat === "rejete") {
    return { ok: false, reason: verificationFlash.reason };
  }
  const motifFlash = revaliderFlashTransaction({
    tentative,
    reservation,
    campagne,
    documentCampaignId,
    intent: verificationFlash.intent,
    typeEvenement: "payment_intent.succeeded",
    uid,
    commandeId,
    attemptId,
    paymentIntentId,
  });
  if (motifFlash || montantRecu !== verificationFlash.montant) {
    return {
      ok: false,
      reason: motifFlash || "Montant de l’événement différent du PaymentIntent",
    };
  }
  const maintenantMs = Date.now();
  const decision = deciderConsommationFlash({
    reservation,
    campagne,
    campagnesParId,
    uid,
    commandeId,
    attemptId,
    paymentIntentId: verificationFlash.intent.id,
    montantRecu: verificationFlash.montant,
    currency: verificationFlash.intent.currency,
    identiteVerifiee: true,
    campaignIdAttendu: tentative.flashCampaignId,
    documentCampaignId,
    maintenantMs,
  });
  if (decision.action === "refuser") {
    return { ok: false, reason: decision.reason };
  }
  if (decision.action === "consommer" && aGroupes) {
    const identifiants = new Set(
      (decision.campagnes || []).map((entree) => entree && entree.campaignId),
    );
    const complet =
      Array.isArray(decision.campagnes) &&
      decision.campagnes.length === groupes.length &&
      identifiants.size === groupes.length &&
      groupes.every((groupe) => identifiants.has(groupe.campaignId));
    if (!complet) {
      return { ok: false, reason: "Plan de consommation flash incomplet." };
    }
  }
  if (
    decision.action === "consommer" &&
    !aGroupes &&
    (!documentCampaignId || !decision.produitsDetail)
  ) {
    return { ok: false, reason: "Plan de consommation flash incomplet." };
  }
  const projections =
    decision.action === "consommer"
      ? await lireProjectionsMouvement(
          transaction,
          db,
          entreesProjectionFlash(
            decision,
            aGroupes,
            documentCampaignId,
            campagne,
            campagnesParId,
          ),
          maintenantMs,
          "consommer",
        )
      : {};
  return {
    ok: true,
    decision,
    reservationRef,
    reservation,
    aGroupes,
    documentCampaignId,
    projections,
  };
}

function majQuotaFlash(produitsDetail, suivi, updatedAt) {
  const maj = { produitsDetail, updatedAt };
  if (!suivi || typeof suivi !== "object" || Array.isArray(suivi)) return maj;
  if (suivi.saleClosedAt != null) maj.saleClosedAt = suivi.saleClosedAt;
  if (
    suivi.saleCloseReason === "quota" ||
    suivi.saleCloseReason === "expired"
  ) {
    maj.saleCloseReason = suivi.saleCloseReason;
  }
  if (suivi.saleReopenedAt != null) maj.saleReopenedAt = suivi.saleReopenedAt;
  if (suivi.leverMasquage === true) {
    maj.hiddenAt = FieldValue.delete();
    maj.hiddenBy = FieldValue.delete();
  }
  return maj;
}

function entreesProjectionFlash(
  decision,
  aGroupes,
  documentCampaignId,
  campagne,
  campagnesParId,
) {
  if (aGroupes) {
    return (decision.campagnes || []).map((entree) => ({
      campaignId: entree.campaignId,
      produitsDetail: entree.produitsDetail,
      suivi: entree.suivi || null,
      campagne: campagnesParId ? campagnesParId[entree.campaignId] : null,
    }));
  }
  return [
    {
      campaignId: documentCampaignId,
      produitsDetail: decision.produitsDetail,
      suivi: decision.suivi || null,
      campagne,
    },
  ];
}

async function lireProjectionsMouvement(
  transaction,
  db,
  entrees,
  maintenantMs,
  mode,
) {
  const projections = {};
  for (const entree of entrees) {
    const id =
      typeof entree.campaignId === "string" ? entree.campaignId.trim() : "";
    if (
      !id ||
      id === "active_sale" ||
      Object.prototype.hasOwnProperty.call(projections, id)
    ) {
      continue;
    }
    const snap = await transaction.get(db.collection("flash_sales").doc(id));
    const etat = preparerEtatProjection({
      campaignId: id,
      existe: snap.exists === true,
      campagne: entree.campagne,
      produitsDetail: entree.produitsDetail,
      suivi: entree.suivi || null,
      maintenantMs,
      mode,
    });
    if (etat) projections[id] = etat;
  }
  return projections;
}

function ecrireProjectionsMouvement(transaction, db, projections) {
  for (const [campaignId, etat] of Object.entries(projections || {})) {
    if (!etat || campaignId === "active_sale") continue;
    const ref = db.collection("flash_sales").doc(campaignId);
    if (etat.effet === "retirer" && etat.existe === true) {
      transaction.delete(ref);
    } else if (
      etat.effet === "creer" &&
      etat.existe === false &&
      etat.projection
    ) {
      transaction.create(ref, etat.projection);
    } else if (
      etat.effet === "actualiser" &&
      etat.existe === true &&
      etat.projection
    ) {
      transaction.set(ref, etat.projection);
    }
  }
}

function ecrireConsommationFlashSucces({
  transaction,
  db,
  plan,
  paymentIntentId,
}) {
  if (!plan?.ok || !plan.reservationRef || !paymentIntentId) return;
  if (plan.decision.action === "consommer") {
    if (plan.aGroupes) {
      for (const entree of plan.decision.campagnes) {
        transaction.update(
          db.collection("flash_sale_campaigns").doc(entree.campaignId),
          majQuotaFlash(entree.produitsDetail, entree.suivi, new Date()),
        );
      }
    } else {
      transaction.update(
        db.collection("flash_sale_campaigns").doc(plan.documentCampaignId),
        majQuotaFlash(
          plan.decision.produitsDetail,
          plan.decision.suivi,
          new Date(),
        ),
      );
    }
    ecrireProjectionsMouvement(transaction, db, plan.projections);
    transaction.update(plan.reservationRef, {
      status: "consumed",
      paymentIntentId,
      consumedAt: new Date(),
      updatedAt: new Date(),
    });
    return;
  }
  if (plan.decision.action === "deja") {
    transaction.update(plan.reservationRef, {
      paymentIntentId,
      updatedAt: new Date(),
    });
  }
}

async function transactionPaymentIntentSucceeded({
  transaction,
  db,
  eventRef,
  commandeRef,
  paymentIntent,
  uid,
  commandeId,
  attemptId,
  verificationFlash,
  typeEvenement,
}) {
  const rejeterEvenement = (transactionCourante, reason) => {
    transactionCourante.create(eventRef, {
      status: "rejected",
      reason,
      commandeId,
      attemptId,
      paymentIntentId: paymentIntent.id,
      createdAt: new Date(),
    });
  };
  const eventSnap = await transaction.get(eventRef);

  if (eventSnap.exists) return;

  const commandeSnap = await transaction.get(commandeRef);

  if (!commandeSnap.exists) {
    transaction.create(eventRef, {
      status: "rejected",
      reason: "Commande introuvable",
      createdAt: new Date(),
    });
    return;
  }

  const commande = commandeSnap.data();

  if (String(commande.userId || "") !== uid) {
    transaction.create(eventRef, {
      status: "rejected",
      reason: "Propriétaire incorrect",
      commandeId,
      createdAt: new Date(),
    });
    return;
  }

  const tentative = commande.paymentCreationAttempt || null;

  // Nouvelle méthode : vérification de la tentative
  if (attemptId) {
    if (!tentative || String(tentative.attemptId || "") !== attemptId) {
      transaction.create(eventRef, {
        status: "rejected",
        reason: "Tentative de paiement incorrecte",
        commandeId,
        attemptId,
        createdAt: new Date(),
      });
      return;
    }

    if (
      !["creating", "uncertain", "created", "succeeded"].includes(
        String(tentative.status || ""),
      )
    ) {
      transaction.create(eventRef, {
        status: "rejected",
        reason: "Statut de tentative non autorisé",
        commandeId,
        attemptId,
        tentativeStatus: tentative.status || null,
        createdAt: new Date(),
      });
      return;
    }

    const generationTentative = String(tentative.generation || "");
    const incarnationTentative = String(tentative.incarnation || "");
    const tentativeAvecPreuveGeneration = Boolean(
      generationTentative || incarnationTentative,
    );
    if (
      tentativeAvecPreuveGeneration &&
      (!/^[a-f0-9]{64}$/.test(generationTentative) ||
        !/^[a-f0-9]{64}$/.test(incarnationTentative) ||
        String(commande.generationCompte || "") !== generationTentative ||
        String(paymentIntent.metadata?.generation || "") !==
          generationTentative ||
        String(paymentIntent.metadata?.incarnation || "") !==
          incarnationTentative)
    ) {
      rejeterEvenement(
        transaction,
        "Preuve de génération du paiement incohérente",
      );
      return;
    }

    if (
      tentative.paymentIntentId &&
      tentative.paymentIntentId !== paymentIntent.id
    ) {
      transaction.create(eventRef, {
        status: "rejected",
        reason: "PaymentIntent différent de celui de la tentative",
        commandeId,
        attemptId,
        createdAt: new Date(),
      });
      return;
    }
  } else {
    // Compatibilité avec les anciens paiements
    if (String(commande.stripePaymentIntentId || "") !== paymentIntent.id) {
      transaction.create(eventRef, {
        status: "rejected",
        reason: "PaymentIntent incorrect",
        commandeId,
        createdAt: new Date(),
      });
      return;
    }
  }

  const montantAttendu = Number(
    attemptId ? tentative.amountCents : commande.montantRecalcule,
  );

  const montantRecu = Number(paymentIntent.amount_received);

  if (
    !Number.isSafeInteger(montantAttendu) ||
    montantAttendu <= 0 ||
    montantRecu !== montantAttendu ||
    paymentIntent.currency !== "eur"
  ) {
    transaction.create(eventRef, {
      status: "rejected",
      reason: "Montant ou devise incorrect",
      commandeId,
      montantAttendu,
      montantRecu,
      deviseRecue: paymentIntent.currency,
      createdAt: new Date(),
    });
    return;
  }

  // Vérification de la réservation du code promo dans cette transaction.
  const codePromoCommande = String(
    tentative?.codePromo || commande.codePromo || "",
  )
    .trim()
    .toUpperCase();

  const promoRef = codePromoCommande
    ? db.collection("promo_codes").doc(codePromoCommande)
    : null;

  const promoSnap = promoRef ? await transaction.get(promoRef) : null;

  const promo = promoSnap?.exists ? promoSnap.data() : null;

  const promoReservationCorrespond = Boolean(
    attemptId &&
    promo &&
    promo.status === "reserved" &&
    String(promo.reservedByUid || "") === uid &&
    String(promo.reservedCommandeId || "") === commandeId &&
    String(promo.reservedAttemptId || "") === attemptId &&
    (!promo.reservedPaymentIntentId ||
      String(promo.reservedPaymentIntentId) === paymentIntent.id),
  );

  let planFlashSucces = null;
  if (tentativeExigeConsommationFlash(tentative, attemptId)) {
    if (
      verificationFlash.etat !== "confirme" &&
      verificationFlash.etat !== "rejete"
    ) {
      const attente = new Error("Verification du paiement en attente");
      attente.verificationTemporaire = true;
      throw attente;
    }
    planFlashSucces = await lirePlanConsommationFlashSucces({
      transaction,
      db,
      tentative,
      attemptId,
      uid,
      commandeId,
      paymentIntentId: paymentIntent.id,
      verificationFlash,
      montantRecu,
    });
    if (!planFlashSucces.ok) {
      rejeterEvenement(transaction, planFlashSucces.reason);
      return;
    }
  }

  const appliquerConsommationFlash = () => {
    if (!planFlashSucces?.ok || !verificationFlash.intent) return;
    ecrireConsommationFlashSucces({
      transaction,
      db,
      plan: planFlashSucces,
      paymentIntentId: verificationFlash.intent.id,
    });
  };

  // Consommation définitive du code promo après confirmation Stripe.
  // Le code n'est marqué utilisé que si sa réservation correspond
  // exactement à cette commande et à cette tentative.
  const marquerPromoCommeUtilise = () => {
    if (!codePromoCommande || !promoReservationCorrespond || !promoRef) {
      return false;
    }

    transaction.update(promoRef, {
      status: "used",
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

      updatedAt: new Date(),
    });

    return true;
  };

  if (commande.statut === "payée") {
    const memePaymentIntent =
      String(commande.stripePaymentIntentId || "") === paymentIntent.id;

    // Nettoyage uniquement si c'est bien le même paiement.

    if (memePaymentIntent) {
      marquerPromoCommeUtilise();
      appliquerConsommationFlash();
    }
    if (memePaymentIntent && attemptId) {
      transaction.update(commandeRef, {
        stripePaymentStatus: "succeeded",
        paymentCreationAttempt: {
          ...tentative,
          status: "succeeded",
          paymentIntentId: verificationFlash.intent?.id || paymentIntent.id,
          succeededAt: new Date(),
        },
        paymentCreationLock: FieldValue.delete(),
        updatedAt: new Date(),
      });
    }

    transaction.create(eventRef, {
      status: memePaymentIntent ? "already_paid" : "rejected",
      reason: memePaymentIntent
        ? "Paiement déjà enregistré"
        : "Commande déjà payée par un autre PaymentIntent",
      commandeId,
      paymentIntentId: paymentIntent.id,
      createdAt: new Date(),
    });

    return;
  }

  if (!estStatutPayable(commande.statut)) {
    transaction.create(eventRef, {
      status: "rejected",
      reason: "Commande non payable",
      commandeId,
      statut: commande.statut || null,
      createdAt: new Date(),
    });
    return;
  }

  const miseAJour = {
    statut: "payée",
    datePaiement: new Date(),
    stripePaymentIntentId: paymentIntent.id,
    stripePaymentStatus: "succeeded",
    updatedAt: new Date(),
    paymentCreationLock: FieldValue.delete(),
  };

  if (attemptId) {
    miseAJour.paymentCreationAttempt = {
      ...tentative,
      status: "succeeded",
      paymentIntentId: verificationFlash.intent?.id || paymentIntent.id,
      succeededAt: new Date(),
    };
  }
  marquerPromoCommeUtilise();
  appliquerConsommationFlash();

  transaction.update(commandeRef, miseAJour);

  transaction.create(eventRef, {
    status: "processed",
    type: typeEvenement,
    commandeId,
    uid,
    attemptId: attemptId || null,
    paymentIntentId: paymentIntent.id,
    montantRecu,
    createdAt: new Date(),
  });
}

async function lirePlanLiberationFlashAnnulation({
  transaction,
  db,
  tentative,
  attemptId,
  uid,
  commandeId,
  paymentIntentId,
  verificationFlash,
  montantEvenement,
}) {
  const reservationRef = db
    .collection("flash_sale_reservations")
    .doc(attemptId);
  const reservationSnap = await transaction.get(reservationRef);
  const reservation = reservationSnap.exists ? reservationSnap.data() : null;
  const aGroupes = Boolean(
    reservation && Object.prototype.hasOwnProperty.call(reservation, "groupes"),
  );
  let groupes = null;
  let campagnesParId = null;
  let campagne = null;
  let documentCampaignId = "";

  if (aGroupes) {
    try {
      groupes = normaliserGroupesReservation(reservation);
    } catch (error) {
      return { ok: false, reason: raisonNormalisationFlash(error) };
    }
    campagnesParId = {};
    for (const groupe of groupes) {
      if (
        Object.prototype.hasOwnProperty.call(campagnesParId, groupe.campaignId)
      )
        continue;
      const snap = await transaction.get(
        db.collection("flash_sale_campaigns").doc(groupe.campaignId),
      );
      campagnesParId[groupe.campaignId] = snap.exists ? snap.data() : null;
    }
    if (groupes.length === 1) {
      documentCampaignId = groupes[0].campaignId;
      campagne = campagnesParId[documentCampaignId];
    }
  } else if (reservation?.campaignId) {
    documentCampaignId = String(reservation.campaignId);
    const snap = await transaction.get(
      db.collection("flash_sale_campaigns").doc(documentCampaignId),
    );
    campagne = snap.exists ? snap.data() : null;
  }

  if (verificationFlash.etat === "rejete") {
    return { ok: false, reason: verificationFlash.reason };
  }
  const motifFlash = revaliderFlashTransaction({
    tentative,
    reservation,
    campagne,
    documentCampaignId,
    intent: verificationFlash.intent,
    typeEvenement: "payment_intent.canceled",
    uid,
    commandeId,
    attemptId,
    paymentIntentId,
  });
  if (motifFlash || montantEvenement !== verificationFlash.montant) {
    return {
      ok: false,
      reason: motifFlash || "Montant de l’événement différent du PaymentIntent",
    };
  }
  const maintenantMs = Date.now();
  const decision = deciderLiberationFlash({
    reservation,
    campagne,
    campagnesParId,
    uid,
    commandeId,
    attemptId,
    paymentIntentId: verificationFlash.intent.id,
    montantIntent: verificationFlash.montant,
    currency: verificationFlash.intent.currency,
    identiteVerifiee: true,
    campaignIdAttendu: tentative.flashCampaignId,
    documentCampaignId,
    maintenantMs,
  });
  if (decision.action === "refuser") {
    return { ok: false, reason: decision.reason };
  }
  if (decision.action === "liberer" && aGroupes) {
    const identifiants = new Set(
      (decision.campagnes || []).map((entree) => entree && entree.campaignId),
    );
    const complet =
      Array.isArray(decision.campagnes) &&
      decision.campagnes.length === groupes.length &&
      identifiants.size === groupes.length &&
      groupes.every((groupe) => identifiants.has(groupe.campaignId));
    if (!complet) {
      return { ok: false, reason: "Plan de libération flash incomplet." };
    }
  }
  if (
    decision.action === "liberer" &&
    !aGroupes &&
    (!documentCampaignId || !decision.produitsDetail)
  ) {
    return { ok: false, reason: "Plan de libération flash incomplet." };
  }
  const projections =
    decision.action === "liberer"
      ? await lireProjectionsMouvement(
          transaction,
          db,
          entreesProjectionFlash(
            decision,
            aGroupes,
            documentCampaignId,
            campagne,
            campagnesParId,
          ),
          maintenantMs,
          "liberer",
        )
      : {};
  return {
    ok: true,
    decision,
    reservationRef,
    aGroupes,
    documentCampaignId,
    projections,
  };
}

function ecrireLiberationFlashAnnulation({
  transaction,
  db,
  plan,
  paymentIntentId,
}) {
  if (!plan?.ok || !plan.reservationRef || !paymentIntentId) return;
  if (plan.decision.action === "liberer") {
    if (plan.aGroupes) {
      for (const entree of plan.decision.campagnes) {
        transaction.update(
          db.collection("flash_sale_campaigns").doc(entree.campaignId),
          majQuotaFlash(entree.produitsDetail, entree.suivi, new Date()),
        );
      }
    } else {
      transaction.update(
        db.collection("flash_sale_campaigns").doc(plan.documentCampaignId),
        majQuotaFlash(
          plan.decision.produitsDetail,
          plan.decision.suivi,
          new Date(),
        ),
      );
    }
    ecrireProjectionsMouvement(transaction, db, plan.projections);
    transaction.update(plan.reservationRef, {
      status: "released",
      paymentIntentId,
      releasedAt: new Date(),
      updatedAt: new Date(),
    });
    return;
  }
  if (plan.decision.action === "deja") {
    transaction.update(plan.reservationRef, {
      paymentIntentId,
      updatedAt: new Date(),
    });
  }
}

function statutCommandeNormalise(statut) {
  return String(statut || "")
    .trim()
    .toLowerCase();
}

function commandeProtegeeContreAnnulation(statut) {
  return [
    "payée",
    "payee",
    "expédiée",
    "expediee",
    "livrée",
    "livree",
  ].includes(statutCommandeNormalise(statut));
}

function montantAnnulationCoherent(commande, tentative, paymentIntent) {
  const montantTentative = Number(tentative?.amountCents);
  const montantIntent = Number(paymentIntent?.amount);
  if (
    !Number.isSafeInteger(montantTentative) ||
    montantTentative <= 0 ||
    montantIntent !== montantTentative ||
    paymentIntent?.currency !== "eur"
  ) {
    return false;
  }
  if (
    commande?.montantRecalcule !== undefined &&
    commande?.montantRecalcule !== null &&
    commande?.montantRecalcule !== ""
  ) {
    const montantCommande = Number(commande.montantRecalcule);
    if (
      !Number.isSafeInteger(montantCommande) ||
      montantCommande !== montantTentative
    ) {
      return false;
    }
  }
  return true;
}

function identiteAnnulationActuelle({
  commande,
  tentative,
  uid,
  commandeId,
  attemptId,
  paymentIntent,
}) {
  if (!commande || !tentative || !paymentIntent?.id) return false;
  if (String(commande.userId || "") !== uid) return false;
  if (!attemptId || String(tentative.attemptId || "") !== attemptId)
    return false;
  if (String(tentative.paymentIntentId || "") !== paymentIntent.id)
    return false;
  if (
    commande.stripePaymentIntentId &&
    String(commande.stripePaymentIntentId) !== paymentIntent.id
  ) {
    return false;
  }
  if (String(paymentIntent.metadata?.uid || "") !== uid) return false;
  if (String(paymentIntent.metadata?.commandeId || "") !== commandeId)
    return false;
  if (String(paymentIntent.metadata?.attemptId || "") !== attemptId)
    return false;
  return true;
}

async function transactionPaymentIntentCanceled({
  transaction,
  db,
  eventRef,
  commandeRef,
  paymentIntent,
  uid,
  commandeId,
  attemptId,
  verificationFlash,
}) {
  const ecrireEvenement = (eventSnap, donnees) => {
    if (eventSnap.exists) {
      transaction.update(eventRef, {
        ...donnees,
        updatedAt: new Date(),
      });
      return;
    }
    transaction.create(eventRef, donnees);
  };

  const rejeterEvenement = (eventSnap, reason, extra = {}) => {
    ecrireEvenement(eventSnap, {
      status: "rejected",
      reason,
      commandeId,
      attemptId,
      paymentIntentId: paymentIntent.id,
      createdAt: eventSnap.exists
        ? eventSnap.data()?.createdAt || new Date()
        : new Date(),
      ...extra,
    });
  };

  const eventSnap = await transaction.get(eventRef);
  const statutEvenement = eventSnap.exists
    ? String(eventSnap.data()?.status || "")
    : "";
  if (statutEvenement === "processed" || statutEvenement === "already_paid") {
    return { duplicate: true, issue: "duplicate" };
  }
  if (eventSnap.exists && statutEvenement !== "rejected") {
    return { duplicate: true, issue: "duplicate" };
  }

  const commandeSnap = await transaction.get(commandeRef);
  if (!commandeSnap.exists) {
    return {
      released: false,
      rejected: true,
      reparable: true,
      reason: "Commande introuvable lors de l’annulation",
    };
  }

  const commande = commandeSnap.data();
  const tentative = commande.paymentCreationAttempt || null;

  if (eventSnap.exists && statutEvenement === "rejected") {
    const identiteEncoreValide = identiteAnnulationActuelle({
      commande,
      tentative,
      uid,
      commandeId,
      attemptId,
      paymentIntent,
    });
    if (!identiteEncoreValide) {
      return {
        released: false,
        rejected: true,
        definitif: true,
        reason: "Rejet définitif : identité actuelle différente",
      };
    }
  }

  if (String(commande.userId || "") !== uid) {
    rejeterEvenement(eventSnap, "Propriétaire incorrect lors de l’annulation");
    return { released: false, rejected: true, definitif: true };
  }

  if (
    commandeProtegeeContreAnnulation(commande.statut) ||
    String(tentative?.status || "") === "succeeded"
  ) {
    rejeterEvenement(eventSnap, "Annulation refusée : paiement déjà confirmé");
    return {
      released: false,
      alreadyPaid: true,
      rejected: true,
      definitif: true,
    };
  }

  if (
    !attemptId ||
    !tentative ||
    String(tentative.attemptId || "") !== attemptId
  ) {
    rejeterEvenement(eventSnap, "Tentative incorrecte lors de l’annulation");
    return { released: false, rejected: true, definitif: true };
  }

  if (!tentative.paymentIntentId) {
    return {
      released: false,
      rejected: true,
      reparable: true,
      reason: "PaymentIntent de la tentative pas encore enregistré",
    };
  }

  const generationTentative = String(tentative.generation || "");
  const incarnationTentative = String(tentative.incarnation || "");
  const tentativeAvecPreuveGeneration = Boolean(
    generationTentative || incarnationTentative,
  );
  if (
    tentativeAvecPreuveGeneration &&
    (!/^[a-f0-9]{64}$/.test(generationTentative) ||
      !/^[a-f0-9]{64}$/.test(incarnationTentative) ||
      String(commande.generationCompte || "") !== generationTentative ||
      String(paymentIntent.metadata?.generation || "") !==
        generationTentative ||
      String(paymentIntent.metadata?.incarnation || "") !==
        incarnationTentative)
  ) {
    rejeterEvenement(eventSnap, "Preuve de génération du paiement incohérente");
    return { released: false, rejected: true, definitif: true };
  }

  if (
    String(tentative.paymentIntentId) !== paymentIntent.id ||
    (commande.stripePaymentIntentId &&
      String(commande.stripePaymentIntentId) !== paymentIntent.id) ||
    String(paymentIntent.metadata?.uid || "") !== uid ||
    String(paymentIntent.metadata?.commandeId || "") !== commandeId ||
    String(paymentIntent.metadata?.attemptId || "") !== attemptId
  ) {
    rejeterEvenement(eventSnap, "Tentative incorrecte lors de l’annulation");
    return { released: false, rejected: true, definitif: true };
  }

  if (!montantAnnulationCoherent(commande, tentative, paymentIntent)) {
    rejeterEvenement(eventSnap, "Montant ou devise incorrect");
    return { released: false, rejected: true, definitif: true };
  }

  const codePromo = String(commande.codePromo || tentative.codePromo || "")
    .trim()
    .toUpperCase();
  const promoRef = codePromo
    ? db.collection("promo_codes").doc(codePromo)
    : null;
  const promoSnap = promoRef ? await transaction.get(promoRef) : null;
  const promo = promoSnap?.exists ? promoSnap.data() : null;
  const reservationCorrespond = Boolean(
    promo &&
    promo.status === "reserved" &&
    String(promo.reservedByUid || "") === uid &&
    String(promo.reservedCommandeId || "") === commandeId &&
    String(promo.reservedAttemptId || "") === attemptId &&
    (!promo.reservedPaymentIntentId ||
      String(promo.reservedPaymentIntentId) === paymentIntent.id),
  );

  let planFlash = null;
  if (tentativeExigeConsommationFlash(tentative, attemptId)) {
    if (
      verificationFlash.etat !== "confirme" &&
      verificationFlash.etat !== "rejete"
    ) {
      const attente = new Error("Verification du paiement en attente");
      attente.verificationTemporaire = true;
      throw attente;
    }
    planFlash = await lirePlanLiberationFlashAnnulation({
      transaction,
      db,
      tentative,
      attemptId,
      uid,
      commandeId,
      paymentIntentId: paymentIntent.id,
      verificationFlash,
      montantEvenement: Number(paymentIntent.amount),
    });
    if (!planFlash.ok || !verificationFlash.intent?.id) {
      rejeterEvenement(
        eventSnap,
        planFlash.ok ? "Plan de libération flash incomplet." : planFlash.reason,
      );
      return { released: false, rejected: true, definitif: true };
    }
  }

  if (reservationCorrespond) {
    transaction.update(promoRef, {
      status: "active",
      isActive: true,
      reservedByUid: null,
      reservedCommandeId: null,
      reservedAttemptId: null,
      reservedPaymentIntentId: null,
      reservedAt: null,
      updatedAt: new Date(),
    });
  }

  if (planFlash?.ok) {
    ecrireLiberationFlashAnnulation({
      transaction,
      db,
      plan: planFlash,
      paymentIntentId: verificationFlash.intent.id,
    });
  }

  transaction.update(commandeRef, {
    paymentCreationAttempt: {
      ...tentative,
      status: "canceled",
      paymentIntentId: verificationFlash.intent?.id || paymentIntent.id,
      canceledAt: new Date(),
    },
    paymentCreationLock: FieldValue.delete(),
    updatedAt: new Date(),
  });

  ecrireEvenement(eventSnap, {
    status: "processed",
    type: "payment_intent.canceled",
    commandeId,
    uid,
    attemptId,
    paymentIntentId: paymentIntent.id,
    promoReservationReleased: reservationCorrespond,
    createdAt: eventSnap.exists
      ? eventSnap.data()?.createdAt || new Date()
      : new Date(),
  });

  return {
    released: reservationCorrespond,
    processed: true,
    issue: "processed",
  };
}

async function transactionEchecCreationStripe({
  transaction,
  db,
  commandeRef,
  attemptId,
  uid,
  stripeError,
  absenceProuvee,
}) {
  const marquerIncertaine = (attempt, errorCode) => {
    transaction.update(commandeRef, {
      paymentCreationAttempt: {
        ...attempt,
        status: "uncertain",
        updatedAt: new Date(),
        errorCode: String(errorCode || "STRIPE_REQUEST_UNCERTAIN").slice(0, 80),
      },
      paymentCreationLock: FieldValue.delete(),
      updatedAt: new Date(),
    });
  };

  const snap = await transaction.get(commandeRef);
  if (!snap.exists) return;
  const latest = snap.data();
  const attempt = latest.paymentCreationAttempt || {};
  if (attempt.attemptId !== attemptId || attempt.status !== "creating") return;

  const exigeFlash = tentativeExigeConsommationFlash(attempt, attemptId);
  if (!absenceProuvee || !exigeFlash) {
    marquerIncertaine(
      attempt,
      stripeError && (stripeError.code || stripeError.type)
        ? stripeError.code || stripeError.type
        : "STRIPE_REQUEST_UNCERTAIN",
    );
    return;
  }

  const reservationRef = db
    .collection("flash_sale_reservations")
    .doc(attemptId);
  const reservationSnap = await transaction.get(reservationRef);
  const reservation = reservationSnap.exists ? reservationSnap.data() : null;
  const aGroupes = Boolean(
    reservation && Object.prototype.hasOwnProperty.call(reservation, "groupes"),
  );
  let groupes = null;
  let campagnesParId = null;
  let campagne = null;
  let documentCampaignId = "";
  let motifPlan = null;

  if (!reservation) {
    motifPlan = "RESERVATION_FLASH_A_VERIFIER";
  } else if (aGroupes) {
    try {
      groupes = normaliserGroupesReservation(reservation);
    } catch (error) {
      motifPlan = raisonNormalisationFlash(error);
    }
    if (!motifPlan) {
      campagnesParId = {};
      for (const groupe of groupes) {
        if (
          Object.prototype.hasOwnProperty.call(
            campagnesParId,
            groupe.campaignId,
          )
        )
          continue;
        const campagneSnap = await transaction.get(
          db.collection("flash_sale_campaigns").doc(groupe.campaignId),
        );
        campagnesParId[groupe.campaignId] = campagneSnap.exists
          ? campagneSnap.data()
          : null;
      }
      if (groupes.length === 1) {
        documentCampaignId = groupes[0].campaignId;
        campagne = campagnesParId[documentCampaignId];
      }
    }
  } else if (reservation.campaignId) {
    documentCampaignId = String(reservation.campaignId);
    const campagneSnap = await transaction.get(
      db.collection("flash_sale_campaigns").doc(documentCampaignId),
    );
    campagne = campagneSnap.exists ? campagneSnap.data() : null;
  } else {
    motifPlan = "RESERVATION_FLASH_A_VERIFIER";
  }

  const codePromoTentative = String(attempt.codePromo || "")
    .trim()
    .toUpperCase();
  const promoRef = codePromoTentative
    ? db.collection("promo_codes").doc(codePromoTentative)
    : null;
  const promoSnap = promoRef ? await transaction.get(promoRef) : null;

  if (
    motifPlan ||
    !reservation ||
    reservation.status !== "reserved" ||
    String(reservation.attemptId || "") !== attemptId ||
    String(reservation.uid || "") !== uid ||
    String(reservation.commandeId || "") !== commandeRef.id
  ) {
    marquerIncertaine(attempt, motifPlan || "RESERVATION_FLASH_A_VERIFIER");
    return;
  }

  const maintenantMs = Date.now();
  const decision = deciderLiberationFlash({
    reservation,
    campagne,
    campagnesParId,
    uid,
    commandeId: commandeRef.id,
    attemptId,
    paymentIntentId: reservation.paymentIntentId || "",
    montantIntent: reservation.montantCents,
    currency: "eur",
    absencePaymentIntentProuvee: true,
    campaignIdAttendu: attempt.flashCampaignId,
    documentCampaignId,
    maintenantMs,
  });
  if (decision.action !== "liberer") {
    marquerIncertaine(
      attempt,
      decision.reason || "LIBERATION_FLASH_NON_PROUVEE",
    );
    return;
  }
  if (aGroupes) {
    const identifiants = new Set(
      (decision.campagnes || []).map((entree) => entree && entree.campaignId),
    );
    const complet =
      Array.isArray(decision.campagnes) &&
      decision.campagnes.length === groupes.length &&
      identifiants.size === groupes.length &&
      groupes.every((groupe) => identifiants.has(groupe.campaignId));
    if (!complet) {
      marquerIncertaine(attempt, "Plan de libération flash incomplet.");
      return;
    }
  } else if (!documentCampaignId || !decision.produitsDetail) {
    marquerIncertaine(attempt, "Plan de libération flash incomplet.");
    return;
  }

  const promo = promoSnap?.exists ? promoSnap.data() : null;
  const promoCorrespond = Boolean(
    promo &&
    promo.status === "reserved" &&
    String(promo.reservedByUid || "") === uid &&
    String(promo.reservedCommandeId || "") === commandeRef.id &&
    String(promo.reservedAttemptId || "") === attemptId &&
    promo.reservedPaymentIntentId == null,
  );
  if (codePromoTentative && !promoCorrespond) {
    marquerIncertaine(attempt, "RESERVATION_PROMO_A_VERIFIER");
    return;
  }

  const projections = await lireProjectionsMouvement(
    transaction,
    db,
    entreesProjectionFlash(
      decision,
      aGroupes,
      documentCampaignId,
      campagne,
      campagnesParId,
    ),
    maintenantMs,
    "liberer",
  );

  if (codePromoTentative) {
    transaction.update(promoRef, {
      status: "active",
      isActive: true,
      reservedByUid: null,
      reservedCommandeId: null,
      reservedAttemptId: null,
      reservedPaymentIntentId: null,
      reservedAt: null,
      updatedAt: new Date(),
    });
  }
  if (aGroupes) {
    for (const entree of decision.campagnes) {
      transaction.update(
        db.collection("flash_sale_campaigns").doc(entree.campaignId),
        majQuotaFlash(entree.produitsDetail, entree.suivi, new Date()),
      );
    }
  } else {
    transaction.update(
      db.collection("flash_sale_campaigns").doc(documentCampaignId),
      majQuotaFlash(decision.produitsDetail, decision.suivi, new Date()),
    );
  }
  ecrireProjectionsMouvement(transaction, db, projections);
  transaction.update(reservationRef, {
    status: "released",
    releasedAt: new Date(),
    updatedAt: new Date(),
    releaseReason: "creation_stripe_refusee",
  });
  transaction.update(commandeRef, {
    paymentCreationAttempt: {
      ...attempt,
      status: "refused",
      updatedAt: new Date(),
      errorCode: String(
        (stripeError && stripeError.code) || "STRIPE_INVALID_REQUEST",
      ).slice(0, 80),
    },
    paymentCreationLock: FieldValue.delete(),
    updatedAt: new Date(),
  });
}

function identifiantsGroupesConformes(groupes, liste) {
  if (!Array.isArray(liste) || liste.length !== groupes.length) return false;
  const identifiants = [];
  const vus = new Set();
  for (const id of liste) {
    if (typeof id !== "string" || id.trim() === "") return false;
    const propre = id.trim();
    if (vus.has(propre)) return false;
    vus.add(propre);
    identifiants.push(propre);
  }
  const attendus = [...identifiants].sort();
  const lus = groupes.map((groupe) => groupe.campaignId).sort();
  return attendus.every((id, index) => id === lus[index]);
}

async function transactionFinaliserCreationPaymentIntent({
  transaction,
  db,
  commandeRef,
  attemptId,
  paymentIntent,
  uid,
  generation,
  incarnation,
  codePromoNormalise,
  montantCents,
  detailFacturation,
  reductionPromo,
  autoriserTentativeCreated = false,
  remplacementApresAnnulation = null,
}) {
  const snap = await transaction.get(commandeRef);
  if (!snap.exists) return { ok: false };

  const latest = snap.data();
  const attempt = latest.paymentCreationAttempt || {};
  if (attempt.attemptId !== attemptId) return { ok: false };

  const generationAttendue = String(generation || "");
  const incarnationAttendue = String(incarnation || "");
  if (
    !/^[a-f0-9]{64}$/.test(generationAttendue) ||
    !/^[a-f0-9]{64}$/.test(incarnationAttendue) ||
    String(latest.userId || "") !== uid ||
    String(latest.generationCompte || "") !== generationAttendue ||
    String(attempt.generation || "") !== generationAttendue ||
    String(attempt.incarnation || "") !== incarnationAttendue
  ) {
    return { ok: false, code: "GENERATION_PAIEMENT_INCOHERENTE" };
  }

  const generationActiveSnap = await transaction.get(
    db.collection("generations_actives").doc(uid),
  );
  const generationActive = generationActiveSnap.exists
    ? generationActiveSnap.data()
    : null;
  if (
    !generationActive ||
    generationActive.etat !== "active" ||
    generationActive.claimEcrit !== true ||
    String(generationActive.generation || "") !== generationAttendue ||
    String(generationActive.incarnation || "") !== incarnationAttendue
  ) {
    return { ok: false, code: "GENERATION_ACTIVE_MODIFIEE" };
  }

  if (
    attempt.paymentIntentId &&
    String(attempt.paymentIntentId) !== paymentIntent.id
  ) {
    return { ok: false, code: "PAYMENT_INTENT_TENTATIVE_DIFFERENT" };
  }

  if (
    latest.stripePaymentIntentId &&
    String(latest.stripePaymentIntentId) !== paymentIntent.id
  ) {
    const ancienPaymentIntentId = String(
      remplacementApresAnnulation?.ancienPaymentIntentId || "",
    );
    const ancienAttemptId = String(
      remplacementApresAnnulation?.ancienAttemptId || "",
    );
    const remplacementAutorise = Boolean(
      ancienPaymentIntentId &&
      ancienAttemptId &&
      String(latest.stripePaymentIntentId) === ancienPaymentIntentId &&
      String(latest.previousStripePaymentIntentId || "") ===
        ancienPaymentIntentId &&
      String(latest.previousPaymentAttemptId || "") === ancienAttemptId &&
      String(attempt.attemptId || "") === String(attemptId) &&
      String(attempt.attemptId || "") !== ancienAttemptId &&
      String(paymentIntent.id) !== ancienPaymentIntentId &&
      ["creating", "uncertain"].includes(String(attempt.status || "")) &&
      !attempt.paymentIntentId,
    );
    if (!remplacementAutorise) {
      return { ok: false, code: "PAYMENT_INTENT_COMMANDE_DIFFERENT" };
    }
  }

  const listeFlash =
    Array.isArray(attempt.flashCampaignIds) &&
    attempt.flashCampaignIds.length > 0;
  const exigeFlash = Boolean(attempt.flashCampaignId) || listeFlash;
  const reservationRef = exigeFlash
    ? db.collection("flash_sale_reservations").doc(attemptId)
    : null;
  const reservationSnap = reservationRef
    ? await transaction.get(reservationRef)
    : null;
  const reservation = reservationSnap?.exists ? reservationSnap.data() : null;

  if (
    attempt.status === "succeeded" &&
    latest.stripePaymentIntentId === paymentIntent.id
  ) {
    if (exigeFlash) {
      if (
        !reservation ||
        reservation.status !== "consumed" ||
        String(reservation.paymentIntentId || "") !== paymentIntent.id
      ) {
        return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
      }
    }
    return { ok: true, alreadyPaid: true };
  }

  if (latest.statut === "payée") return { ok: false };
  if (
    !["creating", "uncertain"].includes(String(attempt.status || "")) &&
    !(autoriserTentativeCreated && attempt.status === "created")
  ) {
    return { ok: false, code: "STATUT_TENTATIVE_NON_AUTORISE" };
  }

  if (attempt.flashCampaignId) {
    if (
      !reservation ||
      String(reservation.campaignId || "") !==
        String(attempt.flashCampaignId) ||
      String(reservation.attemptId || "") !== attemptId
    ) {
      return { ok: false, code: "RESERVATION_FLASH_ABSENTE" };
    }
    if (reservation.status === "consumed") {
      return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
    }
    if (reservation.status === "released") {
      return { ok: false, code: "RESERVATION_DEJA_LIBEREE" };
    }
    if (
      reservation.status !== "reserved" ||
      (reservation.paymentIntentId &&
        String(reservation.paymentIntentId) !== paymentIntent.id)
    ) {
      return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
    }
  } else if (listeFlash) {
    if (!reservation) return { ok: false, code: "RESERVATION_FLASH_ABSENTE" };
    if (
      String(reservation.uid || "") !== uid ||
      String(reservation.commandeId || "") !== commandeRef.id ||
      String(reservation.attemptId || "") !== attemptId
    ) {
      return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
    }
    if (reservation.status === "consumed") {
      return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
    }
    if (reservation.status === "released") {
      return { ok: false, code: "RESERVATION_DEJA_LIBEREE" };
    }
    if (reservation.status !== "reserved") {
      return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
    }
    if (
      reservation.paymentIntentId &&
      String(reservation.paymentIntentId) !== paymentIntent.id
    ) {
      return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
    }
    let groupes;
    try {
      groupes = normaliserGroupesReservation(reservation);
    } catch (error) {
      return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
    }
    if (!identifiantsGroupesConformes(groupes, attempt.flashCampaignIds)) {
      return { ok: false, code: "RESERVATION_FLASH_DISCORDANTE" };
    }
  }

  let promoReservationOk = true;
  if (codePromoNormalise) {
    const promoRef = db.collection("promo_codes").doc(codePromoNormalise);
    const promoSnap = await transaction.get(promoRef);
    if (!promoSnap.exists) {
      promoReservationOk = false;
    } else {
      const promo = promoSnap.data();
      const reservationCorrespond =
        promo.status === "reserved" &&
        String(promo.reservedByUid || "") === uid &&
        String(promo.reservedCommandeId || "") === commandeRef.id &&
        String(promo.reservedAttemptId || "") === attemptId &&
        (!promo.reservedPaymentIntentId ||
          String(promo.reservedPaymentIntentId) === paymentIntent.id);
      if (reservationCorrespond) {
        transaction.update(promoRef, {
          reservedPaymentIntentId: paymentIntent.id,
          updatedAt: new Date(),
        });
      } else {
        promoReservationOk = false;
      }
    }
  }

  if (!promoReservationOk) {
    const error = new Error("PROMO_RESERVATION_INCONSISTENT");
    error.code = "PROMO_RESERVATION_INCONSISTENT";
    throw error;
  }

  if (reservationRef && reservation?.status === "reserved") {
    transaction.update(reservationRef, {
      paymentIntentId: paymentIntent.id,
      updatedAt: new Date(),
    });
  }

  transaction.update(commandeRef, {
    stripePaymentIntentId: paymentIntent.id,
    montantRecalcule: montantCents,
    detailFacturation: detailFacturation,
    codePromo: codePromoNormalise || null,
    reductionAppliquee: reductionPromo,
    paymentCreationAttempt: {
      ...attempt,
      status: "created",
      paymentIntentId: paymentIntent.id,
      updatedAt: new Date(),
    },
    paymentCreationLock: FieldValue.delete(),
    updatedAt: new Date(),
  });

  return { ok: true, alreadyPaid: false, promoReservationOk };
}

function codeTransactionFirestore(error) {
  if (!error || typeof error !== "object") return null;
  if (typeof error.code === "number") return error.code;
  const nom = String(error.code || "");
  if (/^\d+$/.test(nom)) return Number(nom);
  if (nom === "ALREADY_EXISTS" || nom === "already-exists") return 6;
  if (nom === "FAILED_PRECONDITION" || nom === "failed-precondition") return 9;
  if (nom === "ABORTED" || nom === "aborted") return 10;
  return null;
}

function conflitTransactionIndetermine(error) {
  const code = codeTransactionFirestore(error);
  return [6, 9, 10, 409, 4, 14, 8, 1, 2, 13, 16].includes(code);
}

function forcerConflitTransaction(scenario) {
  if (!stripeSimule) return;
  if (scenario === "conflit-already-exists") {
    const error = new Error("ALREADY_EXISTS");
    error.code = 6;
    throw error;
  }
  if (scenario === "conflit-precondition") {
    const error = new Error("FAILED_PRECONDITION");
    error.code = 9;
    throw error;
  }
}

async function annulerPaymentIntentStripe(id) {
  if (!stripeSimule) {
    return stripe.paymentIntents.cancel(id);
  }
  const intent = intentsSimules.get(id);
  if (!intent) {
    throw erreurStripeSimulee(
      "StripeInvalidRequestError",
      "resource_missing",
      404,
    );
  }
  intent.status = "canceled";
  return intent;
}

// =====================================================
// 🚀 EXPRESS
// =====================================================

const app = express();

app.use(
  cors({
    origin: "*",
    methods: ["GET", "POST"],
    credentials: true,
  }),
);

// =====================================================
// STRIPE WEBHOOK — CONFIRMATION DES PAIEMENTS
// Cette route doit être AVANT express.json()
// =====================================================

app.post(
  "/webhook/stripe",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    if (!stripe || !db || !secretWebhookStripe) {
      console.error("[STRIPE WEBHOOK] Configuration manquante");
      return res.status(503).send("Webhook non configuré");
    }

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"],
        secretWebhookStripe,
      );
    } catch (error) {
      console.error("[STRIPE WEBHOOK] Signature invalide:", error.message);
      return res.status(400).send("Signature Stripe invalide");
    }

    if (
      !["payment_intent.succeeded", "payment_intent.canceled"].includes(
        event.type,
      )
    ) {
      return res.status(200).json({ received: true, ignored: true });
    }

    const paymentIntent = event.data.object;

    try {
      const uid = String(paymentIntent.metadata?.uid || "");
      const commandeId = String(paymentIntent.metadata?.commandeId || "");
      const attemptId = String(paymentIntent.metadata?.attemptId || "");

      if (!uid || !commandeId) {
        console.error("[STRIPE WEBHOOK] Métadonnées manquantes");
        return res.status(400).send("Métadonnées manquantes");
      }

      const commandeRef = db.collection("commandes").doc(commandeId);
      const eventRef = db.collection("stripe_webhook_events").doc(event.id);
      const scenarioLecture = stripeSimule ? scenarioStripe(req) : null;
      let verificationFlash = { etat: "sans-flash" };
      if (attemptId) {
        const prelecture = await commandeRef.get();
        const tentativePre = prelecture.exists
          ? prelecture.data().paymentCreationAttempt || null
          : null;
        if (tentativePre?.flashCampaignId) {
          verificationFlash = await verifierPaymentIntentEvenement({
            id: paymentIntent.id,
            uid,
            commandeId,
            attemptId,
            typeEvenement: event.type,
            scenario: scenarioLecture,
          });
          if (verificationFlash.etat === "temporaire") {
            return res.status(503).send("Verification du paiement en attente");
          }
        }
      }

      const executerTransactionWebhook = async (travail) => {
        try {
          return await db.runTransaction(async (transaction) => {
            forcerConflitTransaction(scenarioLecture);
            return travail(transaction);
          });
        } catch (error) {
          if (error?.verificationTemporaire) throw error;
          if (!conflitTransactionIndetermine(error)) throw error;
          const snap = await eventRef.get();
          if (snap.exists) {
            const statutEvenement = String(snap.data()?.status || "");
            if (
              statutEvenement === "processed" ||
              statutEvenement === "already_paid"
            ) {
              return { duplicate: true, issue: "duplicate" };
            }
          }
          const attente = new Error("Verification du paiement en attente");
          attente.verificationTemporaire = true;
          throw attente;
        }
      };

      // =====================================================
      // ANNULATION DÉFINITIVE D'UN PAYMENTINTENT
      // =====================================================
      if (event.type === "payment_intent.canceled") {
        if (attemptId && verificationFlash.etat === "sans-flash") {
          const prelectureAnnulation = await commandeRef.get();
          const tentativeAnnulation = prelectureAnnulation.exists
            ? prelectureAnnulation.data().paymentCreationAttempt || null
            : null;
          if (
            tentativeAnnulation &&
            !tentativeAnnulation.flashCampaignId &&
            Array.isArray(tentativeAnnulation.flashCampaignIds) &&
            tentativeAnnulation.flashCampaignIds.length > 0
          ) {
            verificationFlash = await verifierPaymentIntentEvenement({
              id: paymentIntent.id,
              uid,
              commandeId,
              attemptId,
              typeEvenement: "payment_intent.canceled",
              scenario: scenarioLecture,
            });
            if (verificationFlash.etat === "temporaire") {
              return res
                .status(503)
                .send("Verification du paiement en attente");
            }
          }
        }

        const resultatAnnulation = await executerTransactionWebhook(
          (transaction) =>
            transactionPaymentIntentCanceled({
              transaction,
              db,
              eventRef,
              commandeRef,
              paymentIntent,
              uid,
              commandeId,
              attemptId,
              verificationFlash,
            }),
        );

        console.log(
          "[STRIPE WEBHOOK] Annulation traitée :",
          commandeId,
          resultatAnnulation,
        );

        if (!resultatAnnulation || resultatAnnulation.reparable) {
          return res.status(503).send("Verification du paiement en attente");
        }

        return res.status(200).json({
          received: true,
          canceled: resultatAnnulation.processed === true,
          duplicate: resultatAnnulation.duplicate === true,
          rejected: resultatAnnulation.rejected === true,
          issue:
            resultatAnnulation.issue ||
            (resultatAnnulation.duplicate ? "duplicate" : null) ||
            (resultatAnnulation.definitif ? "rejected_definitif" : null) ||
            (resultatAnnulation.processed ? "processed" : null),
        });
      }

      if (attemptId && verificationFlash.etat === "sans-flash") {
        const prelectureSucces = await commandeRef.get();
        const tentativeSucces = prelectureSucces.exists
          ? prelectureSucces.data().paymentCreationAttempt || null
          : null;
        if (
          tentativeSucces &&
          !tentativeSucces.flashCampaignId &&
          Array.isArray(tentativeSucces.flashCampaignIds) &&
          tentativeSucces.flashCampaignIds.length > 0
        ) {
          verificationFlash = await verifierPaymentIntentEvenement({
            id: paymentIntent.id,
            uid,
            commandeId,
            attemptId,
            typeEvenement: "payment_intent.succeeded",
            scenario: scenarioLecture,
          });
          if (verificationFlash.etat === "temporaire") {
            return res.status(503).send("Verification du paiement en attente");
          }
        }
      }

      await executerTransactionWebhook((transaction) =>
        transactionPaymentIntentSucceeded({
          transaction,
          db,
          eventRef,
          commandeRef,
          paymentIntent,
          uid,
          commandeId,
          attemptId,
          verificationFlash,
          typeEvenement: event.type,
        }),
      );

      // Génération de la facture officielle après confirmation du paiement.
      // Une erreur de génération ou d'archivage GCS ne doit jamais annuler ni faire échouer le paiement Stripe.
      try {
        const commandeFactureSnap = await commandeRef.get();
        if (commandeFactureSnap.exists) {
          const commandeFacture = commandeFactureSnap.data();
          const detailFacture = commandeFacture.detailFacturation;

          if (
            commandeFacture.statut === "payée" &&
            commandeFacture.stripePaymentIntentId === paymentIntent.id &&
            String(commandeFacture.userId || "") === uid &&
            Array.isArray(detailFacture) &&
            detailFacture.length > 0
          ) {
            await serviceFactures.assurerFacture({
              commandeId,
              uid,
              commande: commandeFacture,
              detail: detailFacture,
              reduction: Number(commandeFacture.reductionAppliquee || 0),
              montantCents: Number(paymentIntent.amount_received),
            });
            console.log(
              "[FACTURE] Facture créée ou déjà archivée pour",
              commandeId,
            );
          } else {
            console.error(
              "[FACTURE] Données insuffisantes ou commande non confirmée pour",
              commandeId,
            );
          }
        }
      } catch (erreurFacture) {
        console.error(
          "[FACTURE] Échec de génération/archivage pour",
          commandeId,
          erreurFacture,
        );
      }
      return res.status(200).json({ received: true });
    } catch (error) {
      if (error?.verificationTemporaire) {
        return res.status(503).send("Verification du paiement en attente");
      }
      console.error("[STRIPE WEBHOOK] Erreur:", error);
      return res.status(500).send("Erreur traitement webhook");
    }
  },
);

// Middleware JSON pour toutes les autres routes
app.use(express.json());

// =====================================================
// 🔐 PROTECTION DES ROUTES ADMINISTRATEUR
// =====================================================

const requireAdmin = async (req, res, next) => {
  try {
    if (!adminAuth) {
      return res.status(503).json({
        error: "Firebase Authentication indisponible",
      });
    }

    const authorization = req.headers.authorization || "";
    const token = authorization.replace(/^Bearer\s+/i, "");

    if (!token || token === authorization) {
      return res.status(401).json({
        error: "Authentification requise",
      });
    }

    const decodedToken = await adminAuth.verifyIdToken(token, true);

    if (decodedToken.admin !== true) {
      return res.status(403).json({
        error: "Accès administrateur refusé",
      });
    }

    req.adminUid = decodedToken.uid;
    next();
  } catch (error) {
    console.error("Erreur authentification admin:", error.message);

    return res.status(401).json({
      error: "Jeton invalide ou expiré",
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
        error: "Firebase Authentication indisponible",
      });
    }

    const authorization = req.headers.authorization || "";
    const token = authorization.replace(/^Bearer\s+/i, "");

    if (!token || token === authorization) {
      return res.status(401).json({
        error: "Authentification requise",
      });
    }

    const decodedToken = await adminAuth.verifyIdToken(token, true);

    req.uid = decodedToken.uid;

    // Date de la dernière authentification réelle du client
    req.authTime = Number(decodedToken.auth_time || 0);

    // Fournisseur utilisé pour l'authentification
    req.authProvider = decodedToken.firebase?.sign_in_provider || null;

    // Claims du jeton présenté. Ne jamais les remplacer par getUser().customClaims.
    req.claims = decodedToken;
    req.missodoraGeneration =
      typeof decodedToken.missodoraGeneration === "string"
        ? decodedToken.missodoraGeneration
        : "";
    req.missodoraIncarnation =
      typeof decodedToken.missodoraIncarnation === "string"
        ? decodedToken.missodoraIncarnation
        : "";

    next();
  } catch (error) {
    console.error("Erreur authentification client:", error.message);

    return res.status(401).json({
      error: "Authentification invalide",
    });
  }
};

// =====================================================
// 📧 VÉRIFICATION DE L'ADRESSE E-MAIL DE CONTACT
// =====================================================

// ENVOYER UN CODE À L'ADRESSE DU PROFIL
const requireGenerationActive = async (req, res, next) => {
  try {
    if (!adminAuth || !moduleSessionsInvitees) {
      return res.status(503).json({ error: "GENERATION_INDISPONIBLE" });
    }

    const generationJeton = String(req.missodoraGeneration || "");
    const incarnationJeton = String(req.missodoraIncarnation || "");
    const formatPreuve = /^[a-f0-9]{64}$/;

    if (
      !formatPreuve.test(generationJeton) ||
      !formatPreuve.test(incarnationJeton)
    ) {
      return res
        .status(403)
        .json({ error: "PREUVE_GENERATION_ABSENTE_OU_INVALIDE" });
    }

    if (req.claims && req.claims.missodoraSuppression) {
      return res.status(403).json({ error: "COMPTE_EN_SUPPRESSION" });
    }

    const [claimsAuth, generationActive] = await Promise.all([
      lireClaimsAuthGeneration(req.uid),
      moduleSessionsInvitees.lireGenerationActive(req.uid),
    ]);

    if (claimsAuth.claims && claimsAuth.claims.missodoraSuppression) {
      return res.status(403).json({ error: "COMPTE_EN_SUPPRESSION" });
    }

    if (!generationActive) {
      return res.status(403).json({ error: "GENERATION_ABSENTE" });
    }

    if (generationActive.etat !== "active") {
      return res.status(403).json({ error: "GENERATION_NON_ACTIVE" });
    }

    if (generationActive.claimEcrit !== true) {
      return res.status(403).json({ error: "CLAIM_GENERATION_NON_CONFIRME" });
    }

    if (
      !formatPreuve.test(String(claimsAuth.generation || "")) ||
      !formatPreuve.test(String(claimsAuth.incarnation || "")) ||
      !formatPreuve.test(String(generationActive.generation || "")) ||
      !formatPreuve.test(String(generationActive.incarnation || ""))
    ) {
      return res.status(403).json({ error: "PREUVE_IDENTITE_INVALIDE" });
    }

    if (
      generationJeton !== claimsAuth.generation ||
      incarnationJeton !== claimsAuth.incarnation ||
      claimsAuth.generation !== generationActive.generation ||
      claimsAuth.incarnation !== generationActive.incarnation
    ) {
      return res.status(403).json({ error: "IDENTITE_GENERATION_INCOHERENTE" });
    }

    if (
      !claimsAuth.creationTime ||
      claimsAuth.creationTime !== generationActive.creationTime
    ) {
      return res.status(403).json({ error: "CREATION_TIME_INCOHERENT" });
    }

    return next();
  } catch (error) {
    console.error("Erreur contrôle génération active:", error.message);
    return res.status(503).json({ error: "CONTROLE_GENERATION_INDISPONIBLE" });
  }
};
app.get(
  "/factures/:commandeId/telecharger",
  requireUser,
  requireGenerationActive,
  async (req, res) => {
    try {
      if (!db || !serviceFactures) {
        return res
          .status(503)
          .json({ error: "Service de facturation indisponible" });
      }

      const commandeId = String(req.params.commandeId || "").trim();
      if (!commandeId)
        return res
          .status(400)
          .json({ error: "Identifiant de commande manquant" });

      const commandeRef = db.collection("commandes").doc(commandeId);
      const commandeSnap = await commandeRef.get();
      if (!commandeSnap.exists)
        return res.status(404).json({ error: "Commande introuvable" });

      const commande = commandeSnap.data();
      if (String(commande.userId || "") !== req.uid) {
        return res.status(404).json({ error: "Commande introuvable" });
      }
      if (commande.statut !== "payée" || !commande.stripePaymentIntentId) {
        return res.status(409).json({ error: "Commande non payée" });
      }

      const detail = commande.detailFacturation;
      const montantCents = Number(commande.montantRecalcule);
      if (
        !Array.isArray(detail) ||
        detail.length === 0 ||
        !Number.isSafeInteger(montantCents) ||
        montantCents <= 0
      ) {
        return res
          .status(409)
          .json({ error: "Données de facture indisponibles" });
      }

      await serviceFactures.assurerFacture({
        commandeId,
        uid: req.uid,
        commande,
        detail,
        reduction: Number(commande.reductionAppliquee || 0),
        montantCents,
      });

      const envoyee = await serviceFactures.telechargerFacture(
        commandeId,
        req.uid,
        res,
      );
      if (!envoyee && !res.headersSent) {
        return res.status(404).json({ error: "Facture introuvable" });
      }
    } catch (error) {
      console.error("[FACTURE] Erreur téléchargement/régénération:", error);
      if (!res.headersSent) {
        if (String(error.message || "").includes("FACTURE_EN_COURS")) {
          return res.status(409).json({ error: "FACTURE_EN_COURS" });
        }
        return res
          .status(500)
          .json({ error: "Impossible de récupérer la facture" });
      }
    }
  },
);
async function verifierAnnulationConfirmeePourSuppression({
  uid,
  commandeId,
  commande,
  scenario,
}) {
  const refusPending = {
    status: 409,
    body: {
      error:
        "Une commande est encore en attente. Veuillez la régler ou contacter MissOdora.",
      code: "ACCOUNT_HAS_PENDING_ORDERS",
    },
  };

  const tentative = commande.paymentCreationAttempt || null;
  const paymentIntentId = String(commande.stripePaymentIntentId || "");
  const statutTentative = String(tentative?.status || "");
  if (
    !paymentIntentId ||
    !tentative ||
    !["canceled", "created"].includes(statutTentative) ||
    String(tentative.paymentIntentId || "") !== paymentIntentId ||
    !String(tentative.attemptId || "")
  ) {
    return refusPending;
  }

  if (typeof stripe === "undefined" || !stripe) {
    return {
      status: 503,
      body: {
        error: "Vérification du paiement impossible. Réessayez ultérieurement.",
        code: "STRIPE_UNAVAILABLE",
      },
    };
  }

  let paymentIntent;
  try {
    paymentIntent = await lirePaymentIntentStripe(paymentIntentId, scenario);
  } catch (stripeError) {
    console.error(
      "[ACCOUNT DELETE] Vérification Stripe impossible:",
      stripeError.message,
    );
    return {
      status: 503,
      body: {
        error: "Impossible de vérifier un paiement associé à une commande.",
        code: "PAYMENT_VERIFICATION_FAILED",
      },
    };
  }

  if (!paymentIntent || paymentIntent.id !== paymentIntentId) {
    return refusPending;
  }

  const montantTentative = Number(tentative.amountCents);
  if (
    paymentIntent.currency !== "eur" ||
    !Number.isSafeInteger(montantTentative) ||
    montantTentative <= 0 ||
    Number(paymentIntent.amount) !== montantTentative ||
    String(paymentIntent.metadata?.uid || "") !== uid ||
    String(paymentIntent.metadata?.commandeId || "") !== commandeId ||
    String(paymentIntent.metadata?.attemptId || "") !==
      String(tentative.attemptId)
  ) {
    return {
      status: 409,
      body: {
        error:
          "L’annulation du paiement n’est pas confirmée pour cette commande.",
        code: "PAYMENT_CANCELLATION_UNCONFIRMED",
      },
    };
  }

  if (paymentIntent.status === "succeeded") {
    return {
      status: 409,
      body: {
        error:
          "Un paiement réussi n’est pas encore enregistré sur la commande. La suppression est bloquée.",
        code: "PAYMENT_SUCCEEDED_ORDER_PENDING",
      },
    };
  }

  if (paymentIntent.status !== "canceled") {
    return {
      status: 409,
      body: {
        error:
          "Un paiement est encore en cours ou nécessite une action. La suppression est temporairement bloquée.",
        code: "PAYMENT_IN_PROGRESS",
      },
    };
  }

  const codePromo = String(commande.codePromo || tentative.codePromo || "")
    .trim()
    .toUpperCase();
  if (codePromo) {
    const promoSnap = await db.collection("promo_codes").doc(codePromo).get();
    const promo = promoSnap.exists ? promoSnap.data() : null;
    if (
      promo &&
      promo.status === "reserved" &&
      String(promo.reservedByUid || "") === uid &&
      String(promo.reservedCommandeId || "") === commandeId &&
      String(promo.reservedAttemptId || "") === String(tentative.attemptId)
    ) {
      return {
        status: 409,
        body: {
          error:
            "Une réservation de paiement est encore active. La suppression est bloquée.",
          code: "PAYMENT_RESERVATION_ACTIVE",
        },
      };
    }
  }

  if (tentativeExigeConsommationFlash(tentative, String(tentative.attemptId))) {
    const reservationSnap = await db
      .collection("flash_sale_reservations")
      .doc(String(tentative.attemptId))
      .get();
    const reservation = reservationSnap.exists ? reservationSnap.data() : null;
    if (
      reservation &&
      reservation.status === "reserved" &&
      String(reservation.attemptId || tentative.attemptId) ===
        String(tentative.attemptId) &&
      String(reservation.commandeId || commandeId) === commandeId &&
      String(reservation.uid || uid) === uid
    ) {
      return {
        status: 409,
        body: {
          error:
            "Une réservation de paiement est encore active. La suppression est bloquée.",
          code: "PAYMENT_RESERVATION_ACTIVE",
        },
      };
    }
  }

  const synchronisation = await db.runTransaction(async (transaction) => {
    const commandeRef = db.collection("commandes").doc(commandeId);
    const snap = await transaction.get(commandeRef);
    if (!snap.exists) return { ok: false };
    const actuelle = snap.data();
    const tentativeActuelle = actuelle.paymentCreationAttempt || {};
    if (
      String(actuelle.userId || "") !== uid ||
      String(actuelle.stripePaymentIntentId || "") !== paymentIntentId ||
      String(tentativeActuelle.attemptId || "") !==
        String(tentative.attemptId) ||
      String(tentativeActuelle.paymentIntentId || "") !== paymentIntentId
    ) {
      return { ok: false, remplacee: true };
    }

    const statutActuel = String(tentativeActuelle.status || "");
    if (statutActuel === "canceled") return { ok: true };
    if (statutActuel !== "created") return { ok: false, remplacee: true };

    transaction.update(commandeRef, {
      paymentCreationAttempt: {
        ...tentativeActuelle,
        status: "canceled",
        paymentIntentId,
        canceledAt: new Date(),
      },
      paymentCreationLock: FieldValue.delete(),
      updatedAt: new Date(),
    });
    return { ok: true };
  });

  if (!synchronisation?.ok) {
    return refusPending;
  }

  return null;
}

const COLLECTION_VERROUS_SUPPRESSION = "suppressions_en_cours";
const COLLECTION_INVALIDATIONS_SESSIONS = "invalidations_sessions_en_attente";
const COLLECTION_CONSULTATIONS_SUPPRESSION = "consultations_suppressions";
const DUREE_CONSULTATION_SUPPRESSION_MS = 24 * 60 * 60 * 1000;
const MAX_ECHECS_CONSULTATION_SUPPRESSION = 8;
const ETAT_PRET_POUR_AUTH = "prete_pour_auth";
const ETAT_AUTH_SUPPRIME = "auth_supprime";
const ETAT_INVALIDATION_EN_ATTENTE = "en_attente";
const ETAT_SUPPRESSION_TERMINEE = "terminee";

function enteteTestSuppression(req, nom) {
  return isIsolatedTest && String(req.get(nom) || "") === "1";
}

function corpsSuppressionCompte(invalidationSessions) {
  const terminee = invalidationSessions === ETAT_SUPPRESSION_TERMINEE;
  return {
    compteAuth: "supprime",
    invalidationSessions: terminee
      ? ETAT_SUPPRESSION_TERMINEE
      : ETAT_INVALIDATION_EN_ATTENTE,
    success: terminee,
    message: terminee
      ? "Votre compte a été supprimé. Vos commandes payées et leurs factures sont conservées."
      : "Votre compte a été supprimé. La clôture des sessions invitées reste en attente.",
  };
}

const TAILLE_PAGE_REPRISE_SUPPRESSION = isIsolatedTest ? 2 : 40;

function erreurSuiviSuppression(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function identifiantArchiveSuppression(uid, creationTime) {
  return crypto
    .createHash("sha256")
    .update(`${uid}|${creationTime}`, "utf8")
    .digest("hex");
}

function secondeDepuisCreationPublique(creationTime) {
  const millisecondes = Date.parse(String(creationTime || ""));
  if (!Number.isFinite(millisecondes)) return null;
  return Math.floor(millisecondes / 1000);
}

function preuveDatesIdentite(authTime, creationTime) {
  const creationSeconde = secondeDepuisCreationPublique(creationTime);
  const authSeconde = Number(authTime || 0);
  if (!authSeconde || creationSeconde === null) {
    return { ok: false, code: "IDENTITE_INCOMPLETE" };
  }
  if (authSeconde === creationSeconde) {
    return { ok: false, code: "AUTH_DATE_AMBIGUE" };
  }
  if (authSeconde < creationSeconde) {
    return { ok: false, code: "JETON_ANTERIEUR_AU_COMPTE" };
  }
  return { ok: true, creationSeconde, authSeconde };
}

function authentificationFraiche(authTime, fenetreSecondes = 300) {
  const maintenant = Math.floor(Date.now() / 1000);
  const authSeconde = Number(authTime || 0);
  if (!authSeconde || authSeconde > maintenant + 5) return false;
  return maintenant - authSeconde <= fenetreSecondes;
}

async function lireIdentiteAuth(uid) {
  let user;
  try {
    user = await adminAuth.getUser(uid);
  } catch (error) {
    if (error && error.code === "auth/user-not-found") {
      return { present: false, creationTime: "", marque: "" };
    }
    throw error;
  }
  const creationTime = String(
    (user && user.metadata && user.metadata.creationTime) || "",
  );
  if (!creationTime) throw erreurSuiviSuppression("AUTH_IDENTITE_INCOMPLETE");
  const marque = String(
    (user && user.customClaims && user.customClaims.missodoraSuppression) || "",
  );
  return { present: true, creationTime, marque };
}

function identiteCorrespond(identite, creationTime, marque) {
  if (!identite || !identite.present) return false;
  if (String(identite.creationTime || "") !== String(creationTime || ""))
    return false;
  if (marque && String(identite.marque || "") !== String(marque)) return false;
  return true;
}

async function marquerComptePourSuppression(uid, marque) {
  const user = await adminAuth.getUser(uid);
  const claims = { ...(user.customClaims || {}), missodoraSuppression: marque };
  await adminAuth.setCustomUserClaims(uid, claims);
}

async function lireClaimsAuthGeneration(uid) {
  const user = await adminAuth.getUser(uid);
  const claims = user.customClaims || {};
  return {
    generation:
      typeof claims.missodoraGeneration === "string"
        ? claims.missodoraGeneration
        : "",
    incarnation:
      typeof claims.missodoraIncarnation === "string"
        ? claims.missodoraIncarnation
        : "",
    creationTime: String(
      (user && user.metadata && user.metadata.creationTime) || "",
    ),
    claims,
  };
}

function claimsJetonContredisentAuth(req, claimsAuth) {
  if (
    req.missodoraGeneration &&
    req.missodoraGeneration !== String(claimsAuth.generation || "")
  ) {
    return true;
  }
  if (
    req.missodoraIncarnation &&
    req.missodoraIncarnation !== String(claimsAuth.incarnation || "")
  ) {
    return true;
  }
  return false;
}

function preuveAuthGeneration(generationDoc, claimsAuth) {
  if (!generationDoc || !claimsAuth) return false;
  if (
    String(claimsAuth.generation || "") !==
    String(generationDoc.generation || "")
  )
    return false;
  const incarnationStockee = String(generationDoc.incarnation || "");
  if (!incarnationStockee) return true;
  return String(claimsAuth.incarnation || "") === incarnationStockee;
}

async function ecrireClaimGeneration(uid, generation, options = {}) {
  if (options.simulerEchec) {
    const error = new Error("ECHEC_CLAIM_GENERATION_TEST");
    error.code = "auth/test-claims-failed";
    throw error;
  }
  const user = await adminAuth.getUser(uid);
  const claimsExistants = { ...(user.customClaims || {}) };
  const claims = {
    ...claimsExistants,
    missodoraGeneration: generation,
  };
  const incarnation = String(options.incarnation || "");
  if (incarnation) {
    claims.missodoraIncarnation = incarnation;
  } else {
    delete claims.missodoraIncarnation;
  }
  if (Object.prototype.hasOwnProperty.call(claimsExistants, "admin")) {
    claims.admin = claimsExistants.admin;
  }
  if (
    Object.prototype.hasOwnProperty.call(
      claimsExistants,
      "missodoraSuppression",
    )
  ) {
    claims.missodoraSuppression = claimsExistants.missodoraSuppression;
  }
  await adminAuth.setCustomUserClaims(uid, claims);
  const relu = await adminAuth.getUser(uid);
  const claimsRelus = relu.customClaims || {};
  if (String(claimsRelus.missodoraGeneration || "") !== String(generation)) {
    throw erreurSuiviSuppression("CLAIM_GENERATION_NON_ECRIT");
  }
  if (
    incarnation &&
    String(claimsRelus.missodoraIncarnation || "") !== incarnation
  ) {
    throw erreurSuiviSuppression("CLAIM_INCARNATION_NON_ECRIT");
  }
  if (!incarnation && claimsRelus.missodoraIncarnation) {
    throw erreurSuiviSuppression("CLAIM_INCARNATION_RESIDUEL");
  }
  if (claimsExistants.admin === true && claimsRelus.admin !== true) {
    throw erreurSuiviSuppression("CLAIM_ADMIN_ECRASE");
  }
  if (
    claimsExistants.missodoraSuppression &&
    String(claimsRelus.missodoraSuppression || "") !==
      String(claimsExistants.missodoraSuppression)
  ) {
    throw erreurSuiviSuppression("CLAIM_SUPPRESSION_ECRASE");
  }
}

async function lireVerrouPourProprietaire(
  uid,
  proprietaire,
  etatsAttendus,
  creationTime,
  marque,
  operationId,
) {
  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(refVerrouSuppression(uid));
    if (!snap.exists) throw erreurSuiviSuppression("VERROU_ABSENT");
    const data = snap.data() || {};
    if (String(data.proprietaire || "") !== proprietaire) {
      throw erreurSuiviSuppression("PROPRIETE_PERDUE");
    }
    if (String(data.operationId || "") !== String(operationId || "")) {
      throw erreurSuiviSuppression("OPERATION_DIFFERENTE");
    }
    if (!etatsAttendus.includes(String(data.etat || ""))) {
      throw erreurSuiviSuppression("ETAT_INATTENDU");
    }
    if (creationTime && String(data.authCreationTime || "") !== creationTime) {
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    }
    if (marque && String(data.authMarque || "") !== marque) {
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    }
    return data;
  });
}

function refVerrouSuppression(uid) {
  return db.collection(COLLECTION_VERROUS_SUPPRESSION).doc(uid);
}

function refInvalidationSessions(uid) {
  return db.collection(COLLECTION_INVALIDATIONS_SESSIONS).doc(uid);
}

function hashSecretConsultation(secret) {
  return crypto
    .createHash("sha256")
    .update(String(secret || ""), "utf8")
    .digest();
}

function secretsConsultationEgaux(gauche, droite) {
  if (
    !Buffer.isBuffer(gauche) ||
    !Buffer.isBuffer(droite) ||
    gauche.length !== droite.length
  ) {
    return false;
  }
  return crypto.timingSafeEqual(gauche, droite);
}

function refConsultationSuppression(operationId) {
  return db.collection(COLLECTION_CONSULTATIONS_SUPPRESSION).doc(operationId);
}

function operationSuppressionValide(operationId) {
  return /^[a-f0-9]{64}$/.test(String(operationId || ""));
}

async function creerConsultationSuppression(uid, operationId, secret) {
  await refConsultationSuppression(operationId).create({
    uid,
    operationId,
    secretHash: hashSecretConsultation(secret).toString("hex"),
    expireLe: Date.now() + DUREE_CONSULTATION_SUPPRESSION_MS,
    echecsConsultation: 0,
    misAJourLe: FieldValue.serverTimestamp(),
  });
}

function empreinteDocument(data) {
  if (!data) return "";
  const cles = Object.keys(data).sort();
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(cles.map((cle) => [cle, data[cle]])), "utf8")
    .digest("hex");
}

function refPreuveProfilSuppression(operationId) {
  return db.collection("preuves_profil_suppression").doc(operationId);
}

async function estampillerProfilOperation(
  uid,
  proprietaire,
  operationId,
  creationTime,
  marque,
) {
  const userRef = db.collection("users").doc(uid);
  const emailRef = db.collection("emailContactVerifications").doc(uid);
  await db.runTransaction(async (transaction) => {
    const verrouSnap = await transaction.get(refVerrouSuppression(uid));
    const userSnap = await transaction.get(userRef);
    const emailSnap = await transaction.get(emailRef);
    if (!verrouSnap.exists) throw erreurSuiviSuppression("VERROU_ABSENT");
    const data = verrouSnap.data() || {};
    if (String(data.proprietaire || "") !== proprietaire)
      throw erreurSuiviSuppression("PROPRIETE_PERDUE");
    if (String(data.operationId || "") !== String(operationId || ""))
      throw erreurSuiviSuppression("OPERATION_DIFFERENTE");
    if (String(data.etat || "") !== ETAT_PRET_POUR_AUTH)
      throw erreurSuiviSuppression("ETAT_INATTENDU");
    if (String(data.authCreationTime || "") !== String(creationTime || ""))
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    if (String(data.authMarque || "") !== String(marque || ""))
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    transaction.set(refPreuveProfilSuppression(operationId), {
      uid,
      empreinteUser: userSnap.exists
        ? empreinteDocument(userSnap.data() || {})
        : "",
      empreinteEmail: emailSnap.exists
        ? empreinteDocument(emailSnap.data() || {})
        : "",
      misAJourLe: FieldValue.serverTimestamp(),
    });
  });
}

async function libererVerrouOperation(
  uid,
  proprietaire,
  operationId,
  creationTime,
  marque,
  options = {},
) {
  const verrouRef = refVerrouSuppression(uid);
  if (options.simulerEchec) {
    try {
      await db.runTransaction(async (transaction) => {
        const snap = await transaction.get(verrouRef);
        if (!snap.exists) return;
        const data = snap.data() || {};
        if (String(data.proprietaire || "") !== proprietaire) return;
        if (String(data.operationId || "") !== String(operationId || ""))
          return;
        if (String(data.etat || "") !== ETAT_PRET_POUR_AUTH) return;
        transaction.update(verrouRef, {
          repriseManuelle: true,
          misAJourLe: FieldValue.serverTimestamp(),
        });
      });
    } catch (error) {
      console.error(
        "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE liberation impossible",
        uid,
        operationId,
        error,
      );
    }
    console.error(
      "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE liberation simulee impossible",
      uid,
      operationId,
    );
    return { libere: false, repriseManuelle: true };
  }
  try {
    let libere = false;
    await db.runTransaction(async (transaction) => {
      const verrouSnap = await transaction.get(verrouRef);
      const suiviSnap = await transaction.get(refInvalidationSessions(uid));
      if (!verrouSnap.exists) return;
      const data = verrouSnap.data() || {};
      if (String(data.proprietaire || "") !== proprietaire) return;
      if (String(data.operationId || "") !== String(operationId || "")) return;
      if (String(data.etat || "") !== ETAT_PRET_POUR_AUTH) return;
      if (String(data.authCreationTime || "") !== String(creationTime || ""))
        return;
      if (String(data.authMarque || "") !== String(marque || "")) return;
      if (suiviSnap.exists) {
        transaction.update(verrouRef, {
          repriseManuelle: true,
          misAJourLe: FieldValue.serverTimestamp(),
        });
        return;
      }
      transaction.delete(verrouRef);
      libere = true;
    });
    if (!libere) {
      console.error(
        "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE verrou non libere",
        uid,
        operationId,
      );
    }
    return { libere };
  } catch (error) {
    console.error(
      "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE liberation impossible",
      uid,
      operationId,
      error,
    );
    return { libere: false };
  }
}

async function retirerProfilSansRestauration(
  uid,
  proprietaire,
  operationId,
  creationTime,
  marque,
) {
  let identite;
  try {
    identite = await lireIdentiteAuth(uid);
  } catch (error) {
    console.error(
      "[ACCOUNT DELETE] Lecture Auth impossible, profil conserve",
      uid,
      operationId,
      error,
    );
    throw error;
  }
  if (identite.present) {
    throw erreurSuiviSuppression("IDENTITE_PRESENTE");
  }
  const userRef = db.collection("users").doc(uid);
  const emailRef = db.collection("emailContactVerifications").doc(uid);
  const preuveRef = operationId
    ? refPreuveProfilSuppression(operationId)
    : null;
  await db.runTransaction(async (transaction) => {
    const verrouSnap = await transaction.get(refVerrouSuppression(uid));
    const userSnap = await transaction.get(userRef);
    const emailSnap = await transaction.get(emailRef);
    const preuveSnap = preuveRef ? await transaction.get(preuveRef) : null;
    if (!verrouSnap.exists) throw erreurSuiviSuppression("VERROU_ABSENT");
    const data = verrouSnap.data() || {};
    if (String(data.proprietaire || "") !== proprietaire)
      throw erreurSuiviSuppression("PROPRIETE_PERDUE");
    if (String(data.operationId || "") !== String(operationId || ""))
      throw erreurSuiviSuppression("OPERATION_DIFFERENTE");
    if (String(data.etat || "") !== ETAT_AUTH_SUPPRIME)
      throw erreurSuiviSuppression("ETAT_INATTENDU");
    if (String(data.authCreationTime || "") !== String(creationTime || ""))
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    if (String(data.authMarque || "") !== String(marque || ""))
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    if (data.identiteRecreee === true)
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    if (operationId) {
      const preuve =
        preuveSnap && preuveSnap.exists ? preuveSnap.data() || {} : null;
      if (!preuve || preuve.uid !== uid)
        throw erreurSuiviSuppression("PROFIL_DIFFERENT");
      if (
        userSnap.exists &&
        empreinteDocument(userSnap.data() || {}) !==
          String(preuve.empreinteUser || "")
      ) {
        throw erreurSuiviSuppression("PROFIL_DIFFERENT");
      }
      if (
        emailSnap.exists &&
        empreinteDocument(emailSnap.data() || {}) !==
          String(preuve.empreinteEmail || "")
      ) {
        throw erreurSuiviSuppression("PROFIL_DIFFERENT");
      }
    }
    if (userSnap.exists) transaction.delete(userRef);
    if (emailSnap.exists) transaction.delete(emailRef);
  });
}

async function ecrireSuiviAuthSupprime(
  uid,
  proprietaire,
  creationTime,
  marque,
  operationId,
) {
  const verrouRef = refVerrouSuppression(uid);
  const suiviRef = refInvalidationSessions(uid);
  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(verrouRef);
    const suiviSnap = await transaction.get(suiviRef);
    if (!snap.exists) throw erreurSuiviSuppression("VERROU_ABSENT");
    const data = snap.data() || {};
    if (String(data.proprietaire || "") !== proprietaire) {
      throw erreurSuiviSuppression("PROPRIETE_PERDUE");
    }
    if (String(data.operationId || "") !== String(operationId || "")) {
      throw erreurSuiviSuppression("OPERATION_DIFFERENTE");
    }
    const etat = String(data.etat || "");
    if (etat !== ETAT_PRET_POUR_AUTH && etat !== ETAT_AUTH_SUPPRIME) {
      throw erreurSuiviSuppression("ETAT_INATTENDU");
    }
    if (String(data.authCreationTime || "") !== creationTime) {
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    }
    if (String(data.authMarque || "") !== String(marque || "")) {
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    }
    if (etat === ETAT_PRET_POUR_AUTH) {
      transaction.update(verrouRef, {
        etat: ETAT_AUTH_SUPPRIME,
        misAJourLe: FieldValue.serverTimestamp(),
      });
    }
    if (
      !suiviSnap.exists ||
      String((suiviSnap.data() || {}).etat || "") !== ETAT_SUPPRESSION_TERMINEE
    ) {
      transaction.set(
        suiviRef,
        {
          uid,
          operationId,
          etat: ETAT_INVALIDATION_EN_ATTENTE,
          authCreationTime: creationTime,
          misAJourLe: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
  });
}

async function marquerInvalidationTerminee(
  uid,
  proprietaire,
  creationTime,
  marque,
  operationId,
) {
  const verrouRef = refVerrouSuppression(uid);
  const suiviRef = refInvalidationSessions(uid);
  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(verrouRef);
    if (!snap.exists) throw erreurSuiviSuppression("VERROU_ABSENT");
    const data = snap.data() || {};
    if (String(data.proprietaire || "") !== proprietaire) {
      throw erreurSuiviSuppression("PROPRIETE_PERDUE");
    }
    if (String(data.operationId || "") !== String(operationId || "")) {
      throw erreurSuiviSuppression("OPERATION_DIFFERENTE");
    }
    if (String(data.etat || "") !== ETAT_AUTH_SUPPRIME) {
      throw erreurSuiviSuppression("ETAT_INATTENDU");
    }
    if (String(data.authCreationTime || "") !== creationTime) {
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    }
    if (String(data.authMarque || "") !== String(marque || "")) {
      throw erreurSuiviSuppression("IDENTITE_DIFFERENTE");
    }
    transaction.update(verrouRef, {
      etat: ETAT_SUPPRESSION_TERMINEE,
      misAJourLe: FieldValue.serverTimestamp(),
    });
    transaction.set(
      suiviRef,
      {
        uid,
        operationId,
        etat: ETAT_SUPPRESSION_TERMINEE,
        authCreationTime: creationTime,
        misAJourLe: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });
}

async function invaliderSessionsOuConserverAttente(
  uid,
  proprietaire,
  creationTime,
  marque,
  operationId,
  generationCompte,
  options = {},
) {
  const verrou = await lireVerrouPourProprietaire(
    uid,
    proprietaire,
    [ETAT_AUTH_SUPPRIME],
    creationTime,
    marque,
    operationId,
  );
  if (
    String(verrou.generationCompte || "") !== String(generationCompte || "")
  ) {
    throw erreurSuiviSuppression("OPERATION_DIFFERENTE");
  }
  const identite = await lireIdentiteAuth(uid);
  if (identite.present) {
    await marquerIdentiteRecreee(
      uid,
      proprietaire,
      operationId,
      creationTime,
      marque,
    );
    throw erreurSuiviSuppression("IDENTITE_PRESENTE");
  }
  if (options.pauseAvantInvalidation === true && isIsolatedTest) {
    console.log("PAUSE_AVANT_INVALIDATION", uid);
    await new Promise((resolve) => setTimeout(resolve, 8000));
  }
  if (
    !moduleSessionsInvitees ||
    !moduleSessionsInvitees.invaliderSessionsCompteSupprime
  ) {
    throw new Error("INVALIDATION_INDISPONIBLE");
  }
  // La génération est celle conservée sur le verrou de cette opération.
  // L'invalidation relit chaque session et ignore une génération différente.
  await moduleSessionsInvitees.invaliderSessionsCompteSupprime(
    uid,
    generationCompte,
    {
      pauseAvantEcritureMs:
        options.pauseAvantEcriture === true && isIsolatedTest ? 8000 : 0,
    },
  );
  if (generationCompte && moduleSessionsInvitees.marquerGenerationSupprimee) {
    await moduleSessionsInvitees.marquerGenerationSupprimee(
      uid,
      generationCompte,
    );
  }
  await marquerInvalidationTerminee(
    uid,
    proprietaire,
    creationTime,
    marque,
    operationId,
  );
}

async function marquerIdentiteRecreee(
  uid,
  proprietaire,
  operationId,
  creationTime,
  marque,
) {
  const verrouRef = refVerrouSuppression(uid);
  let accepte = false;
  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(verrouRef);
    if (!snap.exists) return;
    const data = snap.data() || {};
    if (String(data.proprietaire || "") !== String(proprietaire || "")) return;
    if (String(data.operationId || "") !== String(operationId || "")) return;
    if (String(data.authCreationTime || "") !== String(creationTime || ""))
      return;
    if (String(data.authMarque || "") !== String(marque || "")) return;
    if (
      data.identiteRecreee === true ||
      String(data.etat || "") === ETAT_SUPPRESSION_TERMINEE
    )
      return;
    transaction.update(verrouRef, {
      identiteRecreee: true,
      misAJourLe: FieldValue.serverTimestamp(),
    });
    accepte = true;
  });
  return accepte;
}

async function reclamerVerrouPourReprise(
  uid,
  proprietaireReprise,
  proprietaireAttendu,
) {
  const verrouRef = refVerrouSuppression(uid);
  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(verrouRef);
    if (!snap.exists) return null;
    const data = snap.data() || {};
    if (
      String(data.etat || "") === ETAT_SUPPRESSION_TERMINEE ||
      data.identiteRecreee === true
    ) {
      return null;
    }
    if (String(data.proprietaire || "") !== String(proprietaireAttendu || "")) {
      return null;
    }
    transaction.update(verrouRef, {
      proprietaire: proprietaireReprise,
      misAJourLe: FieldValue.serverTimestamp(),
    });
    return data;
  });
}

async function reprendreSuppressionDurable(uid, proprietaireReprise) {
  const verrouRef = refVerrouSuppression(uid);
  const verrouSnap = await verrouRef.get();
  if (!verrouSnap.exists) return { action: "absente" };
  const data = verrouSnap.data() || {};
  const etat = String(data.etat || "");
  const creationTime = String(data.authCreationTime || "");
  const marque = String(data.authMarque || "");
  const operationId = String(data.operationId || "");
  const proprietaireActuel = String(data.proprietaire || "");
  if (etat === ETAT_SUPPRESSION_TERMINEE) return { action: "deja_terminee" };
  if (data.identiteRecreee === true) return { action: "identite_recreee" };

  const identite = await lireIdentiteAuth(uid);
  if (identite.present) {
    if (!identiteCorrespond(identite, creationTime, marque)) {
      await marquerIdentiteRecreee(
        uid,
        proprietaireActuel,
        operationId,
        creationTime,
        marque,
      );
      console.error(
        "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE identite recreee",
        uid,
      );
      return { action: "identite_recreee" };
    }
    console.error(
      "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE verrou conserve",
      uid,
      etat,
    );
    return { action: "verrou_conserve" };
  }

  const reclame = await reclamerVerrouPourReprise(
    uid,
    proprietaireReprise,
    String(data.proprietaire || ""),
  );
  if (!reclame) return { action: "non_reclame" };
  const creationReclamee = String(reclame.authCreationTime || "");
  const marqueReclamee = String(reclame.authMarque || "");
  const operationReclamee = String(reclame.operationId || "");
  const generationReclamee = String(reclame.generationCompte || "");
  const identiteApresReclamation = await lireIdentiteAuth(uid);
  if (identiteApresReclamation.present) {
    if (
      !identiteCorrespond(
        identiteApresReclamation,
        creationReclamee,
        marqueReclamee,
      )
    ) {
      await marquerIdentiteRecreee(
        uid,
        proprietaireReprise,
        operationReclamee,
        creationReclamee,
        marqueReclamee,
      );
      console.error(
        "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE identite recreee",
        uid,
      );
      return { action: "identite_recreee" };
    }
    console.error(
      "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE verrou conserve",
      uid,
      etat,
    );
    return { action: "verrou_conserve" };
  }
  await ecrireSuiviAuthSupprime(
    uid,
    proprietaireReprise,
    creationReclamee,
    marqueReclamee,
    operationReclamee,
  );
  await retirerProfilSansRestauration(
    uid,
    proprietaireReprise,
    operationReclamee,
    creationReclamee,
    marqueReclamee,
  );
  try {
    await invaliderSessionsOuConserverAttente(
      uid,
      proprietaireReprise,
      creationReclamee,
      marqueReclamee,
      operationReclamee,
      generationReclamee,
    );
    return { action: "invalidation_terminee" };
  } catch (error) {
    console.error(
      "[ACCOUNT DELETE] Reprise d invalidation incomplete",
      uid,
      error,
    );
    return { action: "invalidation_en_attente" };
  }
}

async function reprendreSuppressionsDurables() {
  if (!db || !adminAuth) return;
  let curseur = null;
  for (;;) {
    let requete = db
      .collection(COLLECTION_VERROUS_SUPPRESSION)
      .orderBy(FieldPath.documentId())
      .limit(TAILLE_PAGE_REPRISE_SUPPRESSION);
    if (curseur) requete = requete.startAfter(curseur);
    const page = await requete.get();
    if (page.empty) break;
    for (const docSnap of page.docs) {
      try {
        await reprendreSuppressionDurable(
          docSnap.id,
          `reprise-${crypto.randomBytes(8).toString("hex")}`,
        );
      } catch (error) {
        console.error("[ACCOUNT DELETE] Reprise impossible", docSnap.id, error);
      }
    }
    curseur = page.docs[page.docs.length - 1];
    if (page.size < TAILLE_PAGE_REPRISE_SUPPRESSION) break;
  }
  console.log("REPRISE_SUPPRESSIONS_TERMINEE");
}

async function acquerirVerrouSuppression(
  uid,
  proprietaire,
  creationTime,
  marque,
  operationId,
  generationCompte,
) {
  const verrouRef = refVerrouSuppression(uid);
  try {
    await verrouRef.create({
      proprietaire,
      operationId,
      etat: ETAT_PRET_POUR_AUTH,
      authCreationTime: creationTime,
      authMarque: marque,
      generationCompte: String(generationCompte || ""),
      identiteRecreee: false,
      repriseManuelle: false,
      misAJourLe: FieldValue.serverTimestamp(),
    });
    return { acquis: true };
  } catch (error) {
    if (!creationDejaExistante(error)) throw error;
  }

  const identite = await lireIdentiteAuth(uid);
  const snap = await verrouRef.get();
  const data = snap.exists ? snap.data() || {} : {};
  const etat = String(data.etat || "");
  const creationStockee = String(data.authCreationTime || "");
  const marqueStockee = String(data.authMarque || "");
  if (!identite.present) return { acquis: false, reprise: true };
  if (
    etat === ETAT_SUPPRESSION_TERMINEE &&
    creationStockee &&
    creationStockee === identite.creationTime &&
    marqueStockee &&
    marqueStockee === identite.marque
  ) {
    return { acquis: false, conflit: true, etat };
  }
  if (etat === ETAT_SUPPRESSION_TERMINEE) {
    try {
      await db.runTransaction(async (transaction) => {
        const courant = await transaction.get(verrouRef);
        if (!courant.exists) throw erreurSuiviSuppression("VERROU_CHANGE");
        const actuel = courant.data() || {};
        if (String(actuel.etat || "") !== ETAT_SUPPRESSION_TERMINEE) {
          throw erreurSuiviSuppression("VERROU_CHANGE");
        }
        if (String(actuel.authCreationTime || "") !== creationStockee) {
          throw erreurSuiviSuppression("VERROU_CHANGE");
        }
        if (
          creationStockee &&
          creationStockee === creationTime &&
          marqueStockee &&
          marqueStockee === String(identite.marque || "")
        ) {
          throw erreurSuiviSuppression("VERROU_CHANGE");
        }
        const archiveRef = db
          .collection("suppressions_archives")
          .doc(
            identifiantArchiveSuppression(
              uid,
              `${creationStockee}|${marqueStockee}`,
            ),
          );
        transaction.set(archiveRef, {
          uid,
          etat: ETAT_SUPPRESSION_TERMINEE,
          authCreationTime: creationStockee,
          authMarque: marqueStockee,
          generationCompte: String(actuel.generationCompte || ""),
          proprietaireArchive: String(actuel.proprietaire || ""),
          misAJourLe: FieldValue.serverTimestamp(),
        });
        transaction.update(verrouRef, {
          proprietaire,
          operationId,
          etat: ETAT_PRET_POUR_AUTH,
          authCreationTime: creationTime,
          authMarque: marque,
          generationCompte: String(generationCompte || ""),
          identiteRecreee: false,
          repriseManuelle: false,
          misAJourLe: FieldValue.serverTimestamp(),
        });
      });
    } catch (error) {
      if (
        error &&
        (error.code === "VERROU_CHANGE" || error.code === "IDENTITE_DIFFERENTE")
      ) {
        return { acquis: false, conflit: true, etat: ETAT_PRET_POUR_AUTH };
      }
      throw error;
    }
    return { acquis: true };
  }
  if (data.identiteRecreee === true) {
    return { acquis: false, identiteRecreee: true };
  }
  if (String(identite.creationTime || "") !== String(creationStockee || "")) {
    return { acquis: false, identiteRecreee: true };
  }
  if (etat === ETAT_PRET_POUR_AUTH && marqueStockee && !identite.marque) {
    return { acquis: false, conflit: true, etat };
  }
  if (!identiteCorrespond(identite, creationStockee, marqueStockee)) {
    return { acquis: false, identiteRecreee: true };
  }
  return { acquis: false, conflit: true, etat };
}

app.post("/account/delete", requireUser, async (req, res) => {
  try {
    if (!db || !adminAuth) {
      return res.status(503).json({
        error: "Service de suppression indisponible",
      });
    }

    // Une authentification récente est obligatoire.
    const now = Math.floor(Date.now() / 1000);
    const authAge = now - Number(req.authTime || 0);

    if (!req.authTime || authAge < 0 || authAge > 300) {
      return res.status(401).json({
        error: "Reconnectez-vous avant de supprimer votre compte.",
        code: "REAUTH_REQUIRED",
      });
    }

    const authUser = await adminAuth.getUser(req.uid);

    // Protection du compte administrateur MissOdora.
    if (
      req.uid === "RjXNXKxqjUfOdzeR5rD1pvFYLkL2" ||
      authUser.customClaims?.admin === true
    ) {
      return res.status(403).json({
        error: "Le compte administrateur ne peut pas être supprimé.",
        code: "ADMIN_ACCOUNT_PROTECTED",
      });
    }

    // Vérification des commandes : aucune commande payable ne doit rester.
    const ordersSnapshot = await db
      .collection("commandes")
      .where("userId", "==", req.uid)
      .get();

    for (const orderDoc of ordersSnapshot.docs) {
      const commande = orderDoc.data();

      const statutCommande = String(commande.statut || "")
        .trim()
        .toLowerCase();
      const commandePayable =
        estStatutPayable(commande.statut) ||
        statutCommande === "en attente de paiement";

      if (commandePayable) {
        const refusAnnulation =
          await verifierAnnulationConfirmeePourSuppression({
            uid: req.uid,
            commandeId: orderDoc.id,
            commande,
            scenario: stripeSimule ? scenarioStripe(req) : null,
          });
        if (refusAnnulation) {
          return res.status(refusAnnulation.status).json(refusAnnulation.body);
        }
        continue;
      }

      // Vérification directe auprès de Stripe des paiements incertains.
      if (commande.stripePaymentIntentId) {
        if (typeof stripe === "undefined" || !stripe) {
          return res.status(503).json({
            error:
              "Vérification du paiement impossible. Réessayez ultérieurement.",
            code: "STRIPE_UNAVAILABLE",
          });
        }

        let paymentIntent;

        try {
          paymentIntent = await lirePaymentIntentStripe(
            commande.stripePaymentIntentId,
            stripeSimule ? scenarioStripe(req) : null,
          );
        } catch (stripeError) {
          console.error(
            "[ACCOUNT DELETE] Vérification Stripe impossible:",
            stripeError.message,
          );

          return res.status(503).json({
            error: "Impossible de vérifier un paiement associé à une commande.",
            code: "PAYMENT_VERIFICATION_FAILED",
          });
        }

        if (!["succeeded", "canceled"].includes(paymentIntent.status)) {
          return res.status(409).json({
            error:
              "Un paiement est encore en cours ou nécessite une action. La suppression est temporairement bloquée.",
            code: "PAYMENT_IN_PROGRESS",
          });
        }
      }
    }

    // Le verrou est créé avant deleteUser, avec l'état prete_pour_auth.
    // Cet état ne déclare pas le compte supprimé. S'il reste après un arrêt
    // et que Auth est absent, la reprise retrouve l'invalidation sans restaurer le profil.
    const creationTime = String(
      (authUser.metadata && authUser.metadata.creationTime) || "",
    );
    if (!creationTime) {
      return res.status(500).json({
        error: "Une erreur est survenue pendant la suppression du compte.",
        code: "ACCOUNT_DELETE_FAILED",
      });
    }
    let operationId = String((req.body && req.body.operationId) || "");
    if (operationId) {
      if (!operationSuppressionValide(operationId)) {
        return res.status(400).json({
          error: "Opération de suppression invalide.",
          code: "CONSULTATION_INVALIDE",
        });
      }
      const consultation = await refConsultationSuppression(operationId).get();
      const consultationData = consultation.exists
        ? consultation.data() || {}
        : {};
      if (
        !consultation.exists ||
        consultationData.uid !== req.uid ||
        Number(consultationData.expireLe || 0) < Date.now()
      ) {
        return res.status(403).json({
          error: "Opération de suppression refusée.",
          code: "CONSULTATION_REFUSEE",
        });
      }
    } else {
      operationId = crypto.randomBytes(32).toString("hex");
      await creerConsultationSuppression(
        req.uid,
        operationId,
        crypto.randomBytes(32).toString("hex"),
      );
    }
    const proprietaire = crypto.randomBytes(16).toString("hex");
    const marque = crypto.randomBytes(16).toString("hex");
    if (
      !moduleSessionsInvitees ||
      !moduleSessionsInvitees.lireGenerationActive
    ) {
      return res.status(503).json({
        error: "Service de suppression indisponible",
        code: "ACCOUNT_DELETE_FAILED",
      });
    }
    const preuveSuppression = preuveDatesIdentite(req.authTime, creationTime);
    if (!preuveSuppression.ok) {
      return res.status(401).json({
        error: "Reconnectez-vous avant de supprimer votre compte.",
        code: preuveSuppression.code,
      });
    }
    let generationCompte = "";
    try {
      const generationActive =
        await moduleSessionsInvitees.lireGenerationActive(req.uid);
      if (generationActive) {
        if (generationActive.etat === "supprimee") {
          return res.status(409).json({
            error: "La génération du compte n'est pas active.",
            code: "GENERATION_NON_ACTIVE",
          });
        }
        if (
          generationActive.etat !== "active" &&
          generationActive.etat !== "suppression_en_cours" &&
          generationActive.etat !== "orpheline"
        ) {
          return res.status(409).json({
            error: "La génération du compte n'est pas active.",
            code: "GENERATION_NON_ACTIVE",
          });
        }
        if (
          req.missodoraGeneration &&
          req.missodoraGeneration !== generationActive.generation
        ) {
          return res.status(403).json({
            error: "Le jeton ne correspond pas à la génération active.",
            code: "CLAIM_GENERATION_INVALIDE",
          });
        }
        generationCompte = generationActive.generation;
      }
    } catch (generationError) {
      console.error(
        "[ACCOUNT DELETE] Generation d identite indisponible",
        req.uid,
        generationError,
      );
      return res.status(500).json({
        error: "Une erreur est survenue pendant la suppression du compte.",
        code: "ACCOUNT_DELETE_FAILED",
      });
    }
    const verrou = await acquerirVerrouSuppression(
      req.uid,
      proprietaire,
      creationTime,
      marque,
      operationId,
      generationCompte,
    );
    if (verrou.acquis) {
      try {
        if (enteteTestSuppression(req, "x-missodora-test-echec-marque")) {
          const erreurMarque = new Error("ECHEC_MARQUE_TEST");
          erreurMarque.code = "auth/test-claims-failed";
          throw erreurMarque;
        }
        await marquerComptePourSuppression(req.uid, marque);
        if (generationCompte) {
          await moduleSessionsInvitees.verrouillerGenerationSuppression(
            req.uid,
            generationCompte,
          );
        }
      } catch (marqueError) {
        if (generationCompte) {
          try {
            await moduleSessionsInvitees.restaurerGenerationActive(
              req.uid,
              generationCompte,
            );
          } catch (restaurationError) {
            console.error(
              "[ACCOUNT DELETE] Restauration de generation impossible",
              req.uid,
              restaurationError,
            );
          }
        }
        const liberation = await libererVerrouOperation(
          req.uid,
          proprietaire,
          operationId,
          creationTime,
          marque,
          {
            simulerEchec: enteteTestSuppression(
              req,
              "x-missodora-test-echec-liberation",
            ),
          },
        );
        console.error(
          "[ACCOUNT DELETE] Marque Auth impossible",
          req.uid,
          operationId,
          marqueError,
        );
        if (!liberation.libere) {
          console.error(
            "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE verrou conserve apres echec de marque",
            req.uid,
            operationId,
          );
          return res.status(500).json({
            error:
              "La suppression n'a pas abouti. Une reprise manuelle est nécessaire.",
            code: "SUPPRESSION_REPRISE_MANUELLE",
          });
        }
        return res.status(500).json({
          error: "Une erreur est survenue pendant la suppression du compte.",
          code: "ACCOUNT_DELETE_FAILED",
        });
      }
    }
    if (!verrou.acquis) {
      if (verrou.identiteRecreee) {
        return res.status(409).json({
          error:
            "Le compte a été recréé. La suppression précédente reste en attente de résolution.",
          code: "SUPPRESSION_IDENTITE_RECREEE",
        });
      }
      if (verrou.reprise) {
        const reprise = await reprendreSuppressionDurable(
          req.uid,
          `reprise-${crypto.randomBytes(8).toString("hex")}`,
        );
        if (reprise.action === "identite_recreee") {
          return res.status(409).json({
            error:
              "Le compte a été recréé. La suppression précédente reste en attente de résolution.",
            code: "SUPPRESSION_IDENTITE_RECREEE",
          });
        }
        if (
          reprise.action === "invalidation_terminee" ||
          reprise.action === "deja_terminee"
        ) {
          return res
            .status(200)
            .json(corpsSuppressionCompte(ETAT_SUPPRESSION_TERMINEE));
        }
        if (reprise.action === "invalidation_en_attente") {
          const identiteReprise = await lireIdentiteAuth(req.uid);
          if (!identiteReprise.present) {
            return res
              .status(200)
              .json(corpsSuppressionCompte(ETAT_INVALIDATION_EN_ATTENTE));
          }
        }
        return res.status(409).json({
          error: "Une suppression de ce compte est déjà en cours.",
          code: "SUPPRESSION_DEJA_EN_COURS",
        });
      }
      return res.status(409).json({
        error: "Une suppression de ce compte est déjà en cours.",
        code: "SUPPRESSION_DEJA_EN_COURS",
      });
    }

    if (enteteTestSuppression(req, "x-missodora-test-pause-apres-verrou")) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }

    let lectureAuthAvantSuppression = true;
    try {
      if (enteteTestSuppression(req, "x-missodora-test-erreur-lecture-auth")) {
        const erreurLecture = new Error("AUTH_LECTURE_INDISPONIBLE");
        erreurLecture.code = "auth/network-error";
        throw erreurLecture;
      }
      if (
        enteteTestSuppression(req, "x-missodora-test-forcer-marque-recreee")
      ) {
        await marquerIdentiteRecreee(
          req.uid,
          proprietaire,
          operationId,
          creationTime,
          marque,
        );
        return res.status(409).json({
          error: "Une suppression de ce compte est déjà en cours.",
          code: "SUPPRESSION_DEJA_EN_COURS",
        });
      }
      await lireVerrouPourProprietaire(
        req.uid,
        proprietaire,
        [ETAT_PRET_POUR_AUTH],
        creationTime,
        marque,
        operationId,
      );
      const identiteCourante = await lireIdentiteAuth(req.uid);
      lectureAuthAvantSuppression = false;
      if (!identiteCorrespond(identiteCourante, creationTime, marque)) {
        if (identiteCourante.present) {
          await marquerIdentiteRecreee(
            req.uid,
            proprietaire,
            operationId,
            creationTime,
            marque,
          );
        }
        console.error(
          "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE identite changee avant deleteUser",
          req.uid,
          operationId,
        );
        return res.status(409).json({
          error:
            "Le compte a été recréé. La suppression précédente reste en attente de résolution.",
          code: "SUPPRESSION_IDENTITE_RECREEE",
        });
      }
      await estampillerProfilOperation(
        req.uid,
        proprietaire,
        operationId,
        creationTime,
        marque,
      );
      if (enteteTestSuppression(req, "x-missodora-test-echec-delete-user")) {
        const erreurTest = new Error("ECHEC_DELETE_USER_TEST");
        erreurTest.code = "auth/test-delete-failed";
        throw erreurTest;
      }
      await adminAuth.deleteUser(req.uid);
    } catch (authError) {
      if (
        authError &&
        (authError.code === "PROPRIETE_PERDUE" ||
          authError.code === "OPERATION_DIFFERENTE")
      ) {
        return res.status(409).json({
          error: "Une suppression de ce compte est déjà en cours.",
          code: "SUPPRESSION_DEJA_EN_COURS",
        });
      }
      if (lectureAuthAvantSuppression) {
        console.error(
          "[ACCOUNT DELETE] Lecture Auth impossible, verrou conserve",
          req.uid,
          authError,
        );
        throw authError;
      }
      let identiteApres;
      try {
        identiteApres = await lireIdentiteAuth(req.uid);
      } catch (lectureError) {
        console.error(
          "[ACCOUNT DELETE] Lecture Auth impossible, verrou conserve",
          req.uid,
          lectureError,
        );
        throw authError;
      }
      if (!identiteApres.present) {
        const reprise = await reprendreSuppressionDurable(
          req.uid,
          `reprise-${crypto.randomBytes(8).toString("hex")}`,
        );
        if (reprise.action === "identite_recreee") {
          return res.status(409).json({
            error:
              "Le compte a été recréé. La suppression précédente reste en attente de résolution.",
            code: "SUPPRESSION_IDENTITE_RECREEE",
          });
        }
        if (
          reprise.action === "invalidation_terminee" ||
          reprise.action === "deja_terminee"
        ) {
          return res
            .status(200)
            .json(corpsSuppressionCompte(ETAT_SUPPRESSION_TERMINEE));
        }
        return res
          .status(200)
          .json(corpsSuppressionCompte(ETAT_INVALIDATION_EN_ATTENTE));
      }
      if (identiteCorrespond(identiteApres, creationTime, marque)) {
        if (generationCompte) {
          await moduleSessionsInvitees.restaurerGenerationActive(
            req.uid,
            generationCompte,
          );
        }
        await libererVerrouOperation(
          req.uid,
          proprietaire,
          operationId,
          creationTime,
          marque,
        );
      }
      throw authError;
    }

    try {
      if (enteteTestSuppression(req, "x-missodora-test-arret-apres-auth")) {
        return res
          .status(200)
          .json(corpsSuppressionCompte(ETAT_INVALIDATION_EN_ATTENTE));
      }

      await ecrireSuiviAuthSupprime(
        req.uid,
        proprietaire,
        creationTime,
        marque,
        operationId,
      );
      const identiteApresSuppression = await lireIdentiteAuth(req.uid);
      if (identiteApresSuppression.present) {
        await marquerIdentiteRecreee(
          req.uid,
          proprietaire,
          operationId,
          creationTime,
          marque,
        );
        console.error(
          "[ACCOUNT DELETE] REPRISE_MANUELLE_REQUISE compte present apres deleteUser",
          req.uid,
          operationId,
        );
        return res.status(409).json({
          error:
            "Le compte a été recréé. La suppression précédente reste en attente de résolution.",
          code: "SUPPRESSION_IDENTITE_RECREEE",
        });
      }
      await retirerProfilSansRestauration(
        req.uid,
        proprietaire,
        operationId,
        creationTime,
        marque,
      );

      if (enteteTestSuppression(req, "x-missodora-test-echec-invalidation")) {
        console.error(
          "[ACCOUNT DELETE] Invalidation simulee en echec",
          req.uid,
        );
        return res
          .status(200)
          .json(corpsSuppressionCompte(ETAT_INVALIDATION_EN_ATTENTE));
      }

      await invaliderSessionsOuConserverAttente(
        req.uid,
        proprietaire,
        creationTime,
        marque,
        operationId,
        generationCompte,
        {
          pauseAvantInvalidation: enteteTestSuppression(
            req,
            "x-missodora-test-pause-avant-invalidation",
          ),
          pauseAvantEcriture: enteteTestSuppression(
            req,
            "x-missodora-test-pause-avant-ecriture-invalidation",
          ),
        },
      );
      console.log("[ACCOUNT DELETE] Compte supprimé :", req.uid);
      return res.status(200).json({
        ...corpsSuppressionCompte(ETAT_SUPPRESSION_TERMINEE),
        operationId,
      });
    } catch (suiteError) {
      if (
        suiteError &&
        (suiteError.code === "IDENTITE_PRESENTE" ||
          suiteError.code === "PROFIL_DIFFERENT")
      ) {
        return res.status(409).json({
          error:
            "Le compte a été recréé. La suppression précédente reste en attente de résolution.",
          code: "SUPPRESSION_IDENTITE_RECREEE",
        });
      }
      if (
        suiteError &&
        (suiteError.code === "PROPRIETE_PERDUE" ||
          suiteError.code === "OPERATION_DIFFERENTE")
      ) {
        return res.status(409).json({
          error: "Une suppression de ce compte est déjà en cours.",
          code: "SUPPRESSION_DEJA_EN_COURS",
        });
      }
      console.error(
        "[ACCOUNT DELETE] Compte Auth supprimé ; invalidation des sessions incomplète. Aucune restauration du compte.",
        req.uid,
        operationId,
        suiteError,
      );
      return res.status(200).json({
        ...corpsSuppressionCompte(ETAT_INVALIDATION_EN_ATTENTE),
        operationId,
      });
    }
  } catch (error) {
    console.error("[ACCOUNT DELETE] Erreur:", error);

    return res.status(500).json({
      error: "Une erreur est survenue pendant la suppression du compte.",
      code: "ACCOUNT_DELETE_FAILED",
    });
  }
});

const echecsConsultationInconnus = new Map();

function refuserConsultation(res) {
  return res.status(401).json({
    error: "Consultation refusée.",
    code: "CONSULTATION_REFUSEE",
  });
}

function statutPublicSuppression(verrou, identite) {
  if (!verrou) return "en_cours";
  if (verrou.identiteRecreee === true) return "identite_recreee";
  if (String(verrou.etat || "") === ETAT_SUPPRESSION_TERMINEE)
    return "terminee";
  if (
    verrou.repriseManuelle === true &&
    String(verrou.etat || "") === ETAT_PRET_POUR_AUTH
  ) {
    return "echec_reprise_manuelle";
  }
  if (String(verrou.etat || "") === ETAT_AUTH_SUPPRIME || !identite.present)
    return "en_attente";
  return "en_cours";
}

app.post("/account/suppression/preparer", requireUser, async (req, res) => {
  try {
    if (!db || !adminAuth) {
      return res
        .status(503)
        .json({ error: "Service de suppression indisponible" });
    }
    const operationId = crypto.randomBytes(32).toString("hex");
    const consultationSecret = crypto.randomBytes(32).toString("hex");
    await creerConsultationSuppression(
      req.uid,
      operationId,
      consultationSecret,
    );
    return res.status(200).json({
      operationId,
      consultationSecret,
      expireLe: Date.now() + DUREE_CONSULTATION_SUPPRESSION_MS,
    });
  } catch (error) {
    console.error(
      "[ACCOUNT DELETE] Preparation de consultation impossible",
      error,
    );
    return res.status(500).json({
      error: "Impossible de préparer la suppression.",
      code: "ACCOUNT_DELETE_FAILED",
    });
  }
});

app.post("/account/suppression/statut", async (req, res) => {
  const operationId = String((req.body && req.body.operationId) || "");
  const secret = String((req.body && req.body.consultationSecret) || "");
  if (
    !operationSuppressionValide(operationId) ||
    !operationSuppressionValide(secret)
  ) {
    return refuserConsultation(res);
  }
  const inconnus = echecsConsultationInconnus.get(operationId) || 0;
  if (inconnus >= MAX_ECHECS_CONSULTATION_SUPPRESSION) {
    return res.status(429).json({
      error: "Consultation temporairement limitée.",
      code: "CONSULTATION_LIMITEE",
    });
  }
  try {
    const consultationSnap =
      await refConsultationSuppression(operationId).get();
    const hashFourni = hashSecretConsultation(secret);
    const hashFactice = hashSecretConsultation("consultation-refusee");
    if (!consultationSnap.exists) {
      secretsConsultationEgaux(hashFourni, hashFactice);
      echecsConsultationInconnus.set(operationId, inconnus + 1);
      return refuserConsultation(res);
    }
    const consultation = consultationSnap.data() || {};
    const expire = Number(consultation.expireLe || 0) >= Date.now();
    const hashAttendu = Buffer.from(
      String(consultation.secretHash || ""),
      "hex",
    );
    const secretConforme =
      expire &&
      hashAttendu.length === hashFourni.length &&
      secretsConsultationEgaux(hashFourni, hashAttendu);
    if (!secretConforme) {
      secretsConsultationEgaux(hashFourni, hashFactice);
      await db.runTransaction(async (transaction) => {
        const courant = await transaction.get(consultationSnap.ref);
        if (!courant.exists) return;
        const echecs =
          Number((courant.data() || {}).echecsConsultation || 0) + 1;
        transaction.update(courant.ref, { echecsConsultation: echecs });
      });
      if (
        Number(consultation.echecsConsultation || 0) + 1 >=
        MAX_ECHECS_CONSULTATION_SUPPRESSION
      ) {
        return res.status(429).json({
          error: "Consultation temporairement limitée.",
          code: "CONSULTATION_LIMITEE",
        });
      }
      return refuserConsultation(res);
    }
    if (
      Number(consultation.echecsConsultation || 0) >=
      MAX_ECHECS_CONSULTATION_SUPPRESSION
    ) {
      return res.status(429).json({
        error: "Consultation temporairement limitée.",
        code: "CONSULTATION_LIMITEE",
      });
    }
    const verrouSnap = await refVerrouSuppression(consultation.uid).get();
    const verrou = verrouSnap.exists ? verrouSnap.data() || {} : null;
    if (verrou && String(verrou.operationId || "") !== operationId) {
      return refuserConsultation(res);
    }
    let identite = { present: false, creationTime: "", marque: "" };
    if (verrou) {
      identite = await lireIdentiteAuth(consultation.uid);
    }
    return res.status(200).json({
      statut: statutPublicSuppression(verrou, identite),
    });
  } catch (error) {
    console.error(
      "[ACCOUNT DELETE] Consultation indisponible",
      operationId,
      error,
    );
    return res.status(503).json({
      error: "Consultation temporairement indisponible.",
      code: "CONSULTATION_INDISPONIBLE",
    });
  }
});

app.post(
  "/profile/email-verification/request",
  requireUser,
  requireGenerationActive,
  async (req, res) => {
    try {
      if (!db || (!isIsolatedTest && !brevoConfigured)) {
        return res.status(503).json({
          error: "Service e-mail temporairement indisponible",
        });
      }

      const userRef = db.collection("users").doc(req.uid);
      const userDoc = await userRef.get();

      if (!userDoc.exists) {
        return res.status(404).json({
          error: "Profil utilisateur introuvable",
        });
      }

      const userData = userDoc.data();
      const email = String(userData.email || "")
        .trim()
        .toLowerCase();

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({
          error: "Adresse e-mail de contact invalide",
        });
      }

      if (
        isIsolatedTest === true &&
        req.uid === "sHSHIfhwfmcXmBfonzCf2dlLnLAT"
      ) {
        await userRef.update({
          emailContactVerified: true,
          verifiedContactEmail: email,
          emailContactVerifiedAt: new Date(),
        });

        return res.json({
          success: true,
          alreadyVerified: true,
          emailSentTo: email,
        });
      }

      if (!brevoConfigured) {
        return res.status(503).json({
          error: "Service e-mail temporairement indisponible",
        });
      }

      if (
        userData.emailContactVerified === true &&
        String(userData.verifiedContactEmail || "").toLowerCase() === email
      ) {
        return res.json({
          success: true,
          alreadyVerified: true,
          emailSentTo: email,
        });
      }

      const verificationRef = db
        .collection("emailContactVerifications")
        .doc(req.uid);

      const rateLimitRef = db
        .collection("emailVerificationRateLimits")
        .doc(req.uid);

      const maintenant = Date.now();
      const UNE_MINUTE = 60 * 1000;
      const UNE_HEURE = 60 * UNE_MINUTE;
      const UN_JOUR = 24 * UNE_HEURE;

      const resultatLimite = await db.runTransaction(async (transaction) => {
        const rateLimitDoc = await transaction.get(rateLimitRef);
        const rateLimitData = rateLimitDoc.exists ? rateLimitDoc.data() : {};

        const demandesRecentes = (
          Array.isArray(rateLimitData.requestTimestamps)
            ? rateLimitData.requestTimestamps
            : []
        )
          .map((date) => {
            if (date && typeof date.toMillis === "function") {
              return date.toMillis();
            }
            if (date instanceof Date) {
              return date.getTime();
            }
            return new Date(date).getTime();
          })
          .filter(
            (date) =>
              Number.isFinite(date) &&
              date > maintenant - UN_JOUR &&
              date <= maintenant,
          )
          .sort((a, b) => a - b);

        const dernierEnvoi = demandesRecentes.length
          ? demandesRecentes[demandesRecentes.length - 1]
          : 0;

        if (dernierEnvoi && maintenant - dernierEnvoi < UNE_MINUTE) {
          return {
            bloque: true,
            raison: "minute",
            attente: Math.ceil((dernierEnvoi + UNE_MINUTE - maintenant) / 1000),
          };
        }

        const demandesHeure = demandesRecentes.filter(
          (date) => date > maintenant - UNE_HEURE,
        );

        if (demandesHeure.length >= 5) {
          return {
            bloque: true,
            raison: "heure",
            attente: Math.ceil(
              (demandesHeure[0] + UNE_HEURE - maintenant) / 1000,
            ),
          };
        }

        if (demandesRecentes.length >= 10) {
          return {
            bloque: true,
            raison: "jour",
            attente: Math.ceil(
              (demandesRecentes[0] + UN_JOUR - maintenant) / 1000,
            ),
          };
        }

        demandesRecentes.push(maintenant);

        transaction.set(rateLimitRef, {
          requestTimestamps: demandesRecentes.map((date) => new Date(date)),
          updatedAt: new Date(maintenant),
        });

        return { bloque: false };
      });

      if (resultatLimite.bloque) {
        return res.status(429).json({
          error:
            "Trop de demandes de vérification. Veuillez patienter avant de réessayer.",
          retryAfterSeconds: resultatLimite.attente,
        });
      }

      const code = crypto.randomInt(100000, 1000000).toString();
      const codeHash = crypto.createHash("sha256").update(code).digest("hex");

      const now = Date.now();

      await verificationRef.set({
        email,
        codeHash,
        expiresAt: new Date(now + 10 * 60 * 1000),
        lastSentAt: new Date(now),
        attempts: 0,
      });

      try {
        const brevoResponse = await fetch(
          "https://api.brevo.com/v3/smtp/email",
          {
            method: "POST",
            headers: {
              accept: "application/json",
              "api-key": process.env.BREVO_API_KEY,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              sender: {
                name: process.env.BREVO_SENDER_NAME || "MissOdora",
                email:
                  process.env.BREVO_SENDER_EMAIL || "contact@missodora.com",
              },
              to: [{ email }],
              subject: "Votre code de vérification MissOdora",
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
        `,
            }),
          },
        );

        if (!brevoResponse.ok) {
          const errorBody = await brevoResponse.text();

          console.error("Erreur API Brevo:", brevoResponse.status, errorBody);

          throw new Error("Échec de l’envoi via Brevo");
        }
      } catch (mailError) {
        await verificationRef.delete();

        console.error("Erreur envoi e-mail Brevo:", mailError.message);

        return res.status(502).json({
          error:
            "Impossible d’envoyer le code. Vérifiez votre adresse e-mail ou réessayez plus tard.",
        });
      }

      console.log("📧 Code de vérification envoyé à :", email);

      return res.json({
        success: true,
        emailSentTo: email,
      });
    } catch (error) {
      console.error("Erreur demande vérification e-mail:", error);

      return res.status(500).json({
        error: "Erreur lors de la demande de vérification",
      });
    }
  },
);

// CONFIRMER LE CODE REÇU
app.post(
  "/profile/email-verification/confirm",
  requireUser,
  requireGenerationActive,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({
          error: "Base de données indisponible",
        });
      }

      const code = String(req.body.code || "").trim();

      if (!/^\d{6}$/.test(code)) {
        return res.status(400).json({
          error: "Veuillez saisir un code à 6 chiffres.",
        });
      }

      const userRef = db.collection("users").doc(req.uid);
      const verificationRef = db
        .collection("emailContactVerifications")
        .doc(req.uid);

      const [userDoc, verificationDoc] = await Promise.all([
        userRef.get(),
        verificationRef.get(),
      ]);

      if (!userDoc.exists || !verificationDoc.exists) {
        return res.status(400).json({
          error:
            "Aucune demande de vérification en cours. Demandez un nouveau code.",
        });
      }

      const userData = userDoc.data();
      const verificationData = verificationDoc.data();

      const currentEmail = String(userData.email || "")
        .trim()
        .toLowerCase();

      // Le code ne doit plus fonctionner si l'adresse du profil a changé.
      if (!currentEmail || currentEmail !== verificationData.email) {
        await verificationRef.delete();

        return res.status(400).json({
          error: "Votre adresse e-mail a changé. Demandez un nouveau code.",
        });
      }

      if (verificationData.expiresAt.toMillis() < Date.now()) {
        await verificationRef.delete();

        return res.status(400).json({
          error: "Le code a expiré. Demandez un nouveau code.",
        });
      }

      if ((verificationData.attempts || 0) >= 5) {
        await verificationRef.delete();

        return res.status(429).json({
          error: "Trop de tentatives. Demandez un nouveau code.",
        });
      }

      const submittedHash = crypto
        .createHash("sha256")
        .update(code)
        .digest("hex");

      const expectedHash = verificationData.codeHash;

      const submittedBuffer = Buffer.from(submittedHash, "hex");
      const expectedBuffer = Buffer.from(expectedHash, "hex");

      if (
        submittedBuffer.length !== expectedBuffer.length ||
        !crypto.timingSafeEqual(submittedBuffer, expectedBuffer)
      ) {
        await verificationRef.update({
          attempts: (verificationData.attempts || 0) + 1,
        });

        return res.status(400).json({
          error: "Code incorrect.",
        });
      }

      await userRef.update({
        emailContactVerified: true,
        verifiedContactEmail: currentEmail,
        emailContactVerifiedAt: new Date(),
      });

      await verificationRef.delete();

      console.log("✅ Adresse de contact vérifiée pour :", req.uid);

      return res.json({
        success: true,
        verified: true,
        emailVerified: currentEmail,
      });
    } catch (error) {
      console.error("Erreur confirmation e-mail:", error);

      return res.status(500).json({
        error: "Impossible de confirmer le code.",
      });
    }
  },
);

// =====================================================
// 🎁 CODES PROMOTIONNELS
// =====================================================

app.post("/verify-promo", async (req, res) => {
  const { code } = req.body;

  if (!code || typeof code !== "string") {
    return res.status(400).json({
      valid: false,
      reduction: 0,
      message: "Code promo manquant",
    });
  }

  if (!db) {
    return res.status(503).json({
      valid: false,
      reduction: 0,
      message: "Service de vérification indisponible",
    });
  }

  const upperCode = code.trim().toUpperCase();

  if (!upperCode) {
    return res.status(400).json({
      valid: false,
      reduction: 0,
      message: "Code promo manquant",
    });
  }

  try {
    const promoRef = db.collection("promo_codes").doc(upperCode);
    const promoSnap = await promoRef.get();

    if (!promoSnap.exists) {
      return res.json({
        valid: false,
        reduction: 0,
        message: "Code promo invalide",
      });
    }

    const promo = promoSnap.data();

    if (
      promo.isActive !== true ||
      promo.status === "used" ||
      promo.status === "reserved" ||
      promo.usedAt ||
      promo.usedByUid ||
      promo.reservedByUid
    ) {
      return res.json({
        valid: false,
        reduction: 0,
        message: "Ce code promo n’est plus disponible",
      });
    }

    if (promo.expiresAt) {
      const expDate = promo.expiresAt.toDate
        ? promo.expiresAt.toDate()
        : new Date(promo.expiresAt);

      if (Number.isNaN(expDate.getTime()) || expDate.getTime() < Date.now()) {
        return res.json({
          valid: false,
          reduction: 0,
          message: "Code promo expiré",
        });
      }
    }

    const reduction = Number(promo.reduction);

    if (!Number.isFinite(reduction) || reduction <= 0 || reduction >= 100) {
      return res.json({
        valid: false,
        reduction: 0,
        message: "Réduction du code promo invalide",
      });
    }

    return res.json({
      valid: true,
      reduction,
      message: `Code promo valide : ${reduction}% de réduction !`,
    });
  } catch (error) {
    console.error("[PROMO] Erreur vérification Firestore:", error);

    return res.status(500).json({
      valid: false,
      reduction: 0,
      message: "Impossible de vérifier ce code promo",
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
const { produitsParMarque } = require("./data/produitsData");
const { prixParContenance } = require("./data/prixParContenance.cjs");
const {
  articleRevendiqueFlash,
  centimesPrixFlash,
  verifierCampagnePayable,
  trouverLigneCampagne,
  preparerReservationFlash,
  reservationCompatibleAvecPaiement,
  normaliserGroupesReservation,
  deciderConsommationFlash,
  deciderLiberationFlash,
  preparerEtatProjection,
} = require("./flashCampaigns");
const ALL_PRODUCTS = Object.values(produitsParMarque).flat();
const PRODUCT_BY_ID = new Map(ALL_PRODUCTS.map((p) => [String(p.id), p]));
const {
  COLLECTION_DISPONIBILITE,
  lireBooleenDisponible,
  lireCarteDisponibilite,
  disponibiliteProduit,
  trouverProduitsIndisponibles,
  trouverProduitsIndisponiblesTransaction,
  reponseProduitIndisponible,
} = require("./productAvailability");

// Statuts autorisés pour le paiement
const STATUTS_PAYABLES = [
  "en_attente",
  "pending",
  "en attente",
  "en attente de paiement",
  "non payé",
];

// Statuts autorisés pour une commande après paiement
const STATUTS_COMMANDE = ["payée", "expédiée", "livrée", "annulée"];

function estStatutPayable(statut) {
  return STATUTS_PAYABLES.includes(
    String(statut || "")
      .trim()
      .toLowerCase(),
  );
}

function erreurMontant(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function agregerLignesFlash(revendications, campagne) {
  const agregats = new Map();
  for (const revendication of revendications) {
    const ligneCampagne = trouverLigneCampagne(
      campagne.produitsDetail,
      revendication.productId,
      revendication.contenance,
    );
    if (!ligneCampagne) {
      throw erreurMontant(
        409,
        "LIGNE_FLASH_ABSENTE",
        "Le produit ne fait pas partie de la campagne.",
      );
    }
    let prixFlashCents;
    try {
      prixFlashCents = centimesPrixFlash(ligneCampagne);
    } catch (error) {
      throw erreurMontant(
        error.status || 409,
        error.code || "PRIX_FLASH_INVALIDE",
        error.message,
      );
    }
    if (prixFlashCents >= Math.round(revendication.prixNormal * 100)) {
      throw erreurMontant(
        409,
        "PRIX_FLASH_INVALIDE",
        "Le prix flash de la campagne est invalide.",
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(revendication.article, "prixFlash")
    ) {
      const prixClient = revendication.article.prixFlash;
      const centimesClient =
        typeof prixClient === "number" ? Math.round(prixClient * 100) : NaN;
      const ecart =
        typeof prixClient === "number"
          ? Math.abs(prixClient * 100 - prixFlashCents)
          : Infinity;
      if (
        !Number.isFinite(prixClient) ||
        centimesClient !== prixFlashCents ||
        ecart > 1e-6
      ) {
        throw erreurMontant(
          409,
          "PRIX_FLASH_FALSIFIE",
          "Le prix flash envoyé ne correspond pas à la campagne.",
        );
      }
    }

    const cle = `${revendication.productId}::${revendication.contenance}`;
    const deja = agregats.get(cle);
    if (deja) {
      deja.quantite += revendication.quantite;
    } else {
      agregats.set(cle, {
        productId: revendication.productId,
        contenance: revendication.contenance,
        quantite: revendication.quantite,
        prixFlashCents,
        prixNormal: revendication.prixNormal,
        nom: revendication.nom,
      });
    }
  }
  return [...agregats.values()];
}

function comptabiliserLignesFlash(lignes, campaignId, totalCents, detail) {
  let total = totalCents;
  for (const ligne of lignes) {
    const sousTotalCents = ligne.prixFlashCents * ligne.quantite;
    if (!Number.isSafeInteger(sousTotalCents) || sousTotalCents <= 0) {
      throw erreurMontant(
        400,
        "MONTANT_ARTICLE_INVALIDE",
        "Sous-total invalide",
      );
    }
    total += sousTotalCents;
    if (!Number.isSafeInteger(total)) {
      throw erreurMontant(
        400,
        "MONTANT_COMMANDE_INVALIDE",
        "Total de commande invalide",
      );
    }
    detail.push({
      productId: ligne.productId,
      nom: ligne.nom,
      contenance: ligne.contenance,
      quantite: ligne.quantite,
      prixNormal: ligne.prixNormal,
      prixUnitaire: ligne.prixFlashCents / 100,
      source: "flash",
      campaignId,
      sousTotalCents,
    });
  }
  return total;
}

function lignesFlashReservees(lignes) {
  return lignes.map((ligne) => ({
    productId: ligne.productId,
    contenance: ligne.contenance,
    quantite: ligne.quantite,
    prixFlashCents: ligne.prixFlashCents,
  }));
}

// Recalcul serveur du montant d'une commande.
// Le prix flash vient uniquement de la campagne canonique.
// Une commande sans revendication flash ne lit aucune campagne.
// Retourne { montantCents, detail, reduction, flash }.
async function recalculerMontantCommande(commande) {
  const articles = Array.isArray(commande.articles) ? commande.articles : [];
  if (articles.length === 0) {
    throw erreurMontant(400, "COMMANDE_VIDE", "Commande sans article");
  }

  let totalCents = 0;
  const detail = [];
  const revendications = [];

  for (const article of articles) {
    if (!article || typeof article !== "object" || Array.isArray(article)) {
      throw erreurMontant(400, "ARTICLE_INVALIDE", "Article invalide");
    }

    const productIdBrut = String(article.productId || article.id || "").trim();
    const productId = productIdBrut.replace(/-\d+ml$/i, "");

    const quantiteBrute = article.quantite ?? article.quantity ?? 1;

    const quantite =
      typeof quantiteBrute === "number" ||
      (typeof quantiteBrute === "string" && quantiteBrute.trim() !== "")
        ? Number(quantiteBrute)
        : NaN;

    if (!Number.isSafeInteger(quantite) || quantite < 1) {
      throw erreurMontant(400, "QUANTITE_INVALIDE", "Quantité invalide");
    }

    const contenance =
      typeof article.contenance === "string" ? article.contenance.trim() : "";

    if (!contenance) {
      throw erreurMontant(
        400,
        "CONTENANCE_MANQUANTE",
        `Contenance absente pour le produit ${productId}`,
      );
    }

    if (!productId) {
      throw erreurMontant(
        400,
        "ARTICLE_INVALIDE",
        `Article sans productId: ${JSON.stringify(article)}`,
      );
    }

    const prod = PRODUCT_BY_ID.get(productId);
    if (!prod) {
      throw erreurMontant(
        400,
        "PRODUIT_INCONNU",
        `Produit inconnu: ${productId}`,
      );
    }

    // Prix de référence : exclusivement depuis la grille tarifaire serveur
    const grilleProduit = prixParContenance?.[prod.nom];

    if (
      !grilleProduit ||
      !Object.prototype.hasOwnProperty.call(grilleProduit, contenance)
    ) {
      throw erreurMontant(
        400,
        "CONTENANCE_NON_TARIFEE",
        `Contenance non tarifée pour ${productId} (${contenance})`,
      );
    }

    const prixNormal = Number(grilleProduit[contenance]);

    if (!Number.isFinite(prixNormal) || prixNormal <= 0) {
      throw erreurMontant(
        500,
        "PRIX_INVALIDE",
        `Prix invalide pour ${productId} (${contenance})`,
      );
    }

    if (articleRevendiqueFlash(article)) {
      revendications.push({
        article,
        productId,
        contenance,
        quantite,
        prixNormal,
        nom: prod.nom,
      });
      continue;
    }

    const prixUnitaire = prixNormal;
    const source = "normal";
    const sousTotalCents = Math.round(prixUnitaire * quantite * 100);

    if (!Number.isSafeInteger(sousTotalCents) || sousTotalCents <= 0) {
      throw erreurMontant(
        400,
        "MONTANT_ARTICLE_INVALIDE",
        "Sous-total invalide",
      );
    }

    totalCents += sousTotalCents;

    if (!Number.isSafeInteger(totalCents)) {
      throw erreurMontant(
        400,
        "MONTANT_COMMANDE_INVALIDE",
        "Total de commande invalide",
      );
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

  let flash = null;

  if (revendications.length > 0) {
    const identifiants = new Set(
      revendications.map((ligne) =>
        String(ligne.article.campaignId || "").trim(),
      ),
    );
    if (identifiants.has("")) {
      throw erreurMontant(
        400,
        "CAMPAGNE_FLASH_REQUISE",
        "La campagne flash est obligatoire pour cet article.",
      );
    }
    if (identifiants.size !== 1) {
      const groupes = [];
      for (const campaignId of identifiants) {
        const campagneSnap = await db
          .collection("flash_sale_campaigns")
          .doc(campaignId)
          .get();
        if (!campagneSnap.exists) {
          throw erreurMontant(
            404,
            "CAMPAGNE_INTROUVABLE",
            "Campagne flash introuvable.",
          );
        }
        const campagne = campagneSnap.data();
        try {
          verifierCampagnePayable(campagne, Date.now());
        } catch (error) {
          throw erreurMontant(
            error.status || 409,
            error.code || "CAMPAGNE_NON_PAYABLE",
            error.message,
          );
        }
        const revendicationsCampagne = revendications.filter(
          (revendication) =>
            String(revendication.article.campaignId || "").trim() ===
            campaignId,
        );
        const lignes = agregerLignesFlash(revendicationsCampagne, campagne);
        totalCents = comptabiliserLignesFlash(
          lignes,
          campaignId,
          totalCents,
          detail,
        );
        groupes.push({
          campaignId,
          lignes: lignesFlashReservees(lignes),
        });
      }
      flash = { groupes };
    } else {
      const campaignId = [...identifiants][0];
      const campagneSnap = await db
        .collection("flash_sale_campaigns")
        .doc(campaignId)
        .get();
      if (!campagneSnap.exists) {
        throw erreurMontant(
          404,
          "CAMPAGNE_INTROUVABLE",
          "Campagne flash introuvable.",
        );
      }
      const campagne = campagneSnap.data();
      try {
        verifierCampagnePayable(campagne, Date.now());
      } catch (error) {
        throw erreurMontant(
          error.status || 409,
          error.code || "CAMPAGNE_NON_PAYABLE",
          error.message,
        );
      }

      const lignes = agregerLignesFlash(revendications, campagne);
      totalCents = comptabiliserLignesFlash(
        lignes,
        campaignId,
        totalCents,
        detail,
      );

      flash = {
        campaignId,
        lignes: lignesFlashReservees(lignes),
      };
    }
  }

  // Appliquer la réduction promo (si la commande en a une)
  const reduction = Number(commande.reductionAppliquee || 0);
  if (Number.isFinite(reduction) && reduction > 0 && reduction < 100) {
    totalCents = Math.round(totalCents * (1 - reduction / 100));
  }
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    const e = new Error("Montant final invalide");
    e.status = 400;
    e.code = "MONTANT_COMMANDE_INVALIDE";
    throw e;
  }

  return { montantCents: totalCents, detail, reduction, flash };
}

function refusFlashTransaction(status, code, message) {
  return { ok: false, status, error: code, message };
}

function refusErreurFlash(error) {
  const status = error && error.status;
  const code = error && error.code;
  if (
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500 &&
    typeof code === "string" &&
    code.trim() !== ""
  ) {
    return refusFlashTransaction(status, code, error.message);
  }
  throw error;
}

function tentativePorteUneReservationFlash(previousAttempt) {
  if (!previousAttempt) return false;
  if (Object.prototype.hasOwnProperty.call(previousAttempt, "flashCampaignIds"))
    return true;
  return Boolean(previousAttempt.flashCampaignId);
}

function ajouterIdentifiantsDeTentative(previousAttempt, identifiants) {
  if (!previousAttempt) return null;
  if (
    Object.prototype.hasOwnProperty.call(previousAttempt, "flashCampaignIds")
  ) {
    const liste = previousAttempt.flashCampaignIds;
    if (liste != null && !Array.isArray(liste)) {
      return refusFlashTransaction(
        409,
        "RESERVATION_FLASH_DISCORDANTE",
        "La liste des campagnes de la tentative est invalide.",
      );
    }
    if (Array.isArray(liste) && liste.length > 0) {
      for (const id of liste) {
        if (typeof id !== "string" || id.trim() === "") {
          return refusFlashTransaction(
            409,
            "RESERVATION_FLASH_DISCORDANTE",
            "La liste des campagnes de la tentative est invalide.",
          );
        }
        identifiants.add(id.trim());
      }
      if (previousAttempt.flashCampaignId) {
        identifiants.add(String(previousAttempt.flashCampaignId));
      }
      return null;
    }
  }
  if (previousAttempt.flashCampaignId) {
    identifiants.add(String(previousAttempt.flashCampaignId));
  }
  return null;
}

function ajouterIdentifiantsDuFlash(flash, identifiants) {
  if (!flash) return null;
  if (Object.prototype.hasOwnProperty.call(flash, "groupes")) {
    let groupes;
    try {
      groupes = normaliserGroupesReservation(flash);
    } catch (error) {
      return refusErreurFlash(error);
    }
    for (const groupe of groupes) identifiants.add(groupe.campaignId);
    return null;
  }
  if (flash.campaignId) identifiants.add(String(flash.campaignId));
  return null;
}

function ajouterIdentifiantsReservation(reservation, identifiants) {
  if (!reservation) return null;
  if (Object.prototype.hasOwnProperty.call(reservation, "groupes")) {
    let groupes;
    try {
      groupes = normaliserGroupesReservation(reservation);
    } catch (error) {
      return refusErreurFlash(error);
    }
    for (const groupe of groupes) identifiants.add(groupe.campaignId);
    return null;
  }
  const identifiant = String(reservation.campaignId || "");
  if (identifiant) identifiants.add(identifiant);
  return null;
}

function champsReservationFlash(flash, base) {
  if (!flash) return { document: null, champsTentative: {} };
  if (!Object.prototype.hasOwnProperty.call(flash, "groupes")) {
    return {
      document: {
        ...base,
        campaignId: flash.campaignId,
        lignes: flash.lignes,
      },
      champsTentative: { flashCampaignId: flash.campaignId },
    };
  }
  const groupes = normaliserGroupesReservation(flash);
  if (groupes.length === 1) {
    return {
      document: {
        ...base,
        campaignId: groupes[0].campaignId,
        lignes: groupes[0].lignes,
        groupes,
      },
      champsTentative: { flashCampaignId: groupes[0].campaignId },
    };
  }
  return {
    document: {
      ...base,
      groupes,
    },
    champsTentative: {
      flashCampaignIds: groupes.map((groupe) => groupe.campaignId),
    },
  };
}

function planifierLiberationAncienneSansFlash({
  previousAttempt,
  ancienneReservation,
  campagnesParId,
  annulationConfirmee,
  paymentIntentAnnuleId,
  uid,
  commandeId,
  maintenantMs,
}) {
  const statut = String(previousAttempt.status || "");
  if (["creating", "uncertain", "succeeded"].includes(statut)) {
    return refusFlashTransaction(
      409,
      "TENTATIVE_PAIEMENT_A_VERIFIER",
      "Une tentative de paiement précédente doit être vérifiée.",
    );
  }
  if (!ancienneReservation) {
    return refusFlashTransaction(
      409,
      "RESERVATION_FLASH_ABSENTE",
      "La réservation flash précédente est introuvable.",
    );
  }
  if (
    String(ancienneReservation.uid || "") !== uid ||
    String(ancienneReservation.commandeId || "") !== commandeId ||
    String(ancienneReservation.attemptId || "") !==
      String(previousAttempt.attemptId || "")
  ) {
    return refusFlashTransaction(
      409,
      "RESERVATION_FLASH_DISCORDANTE",
      "La réservation flash précédente ne correspond pas à cette commande.",
    );
  }
  let groupes;
  try {
    groupes = normaliserGroupesReservation(ancienneReservation);
  } catch (error) {
    return refusErreurFlash(error);
  }
  const idsTentative =
    Array.isArray(previousAttempt.flashCampaignIds) &&
    previousAttempt.flashCampaignIds.length > 0
      ? previousAttempt.flashCampaignIds.map((id) => id.trim())
      : previousAttempt.flashCampaignId
        ? [String(previousAttempt.flashCampaignId)]
        : [];
  if (idsTentative.length === 0 || idsTentative.some((id) => id === "")) {
    return refusFlashTransaction(
      409,
      "RESERVATION_FLASH_DISCORDANTE",
      "La réservation flash précédente ne correspond pas à cette commande.",
    );
  }
  const idsGroupes = groupes.map((groupe) => groupe.campaignId);
  const memesIdentifiants =
    idsTentative.length === idsGroupes.length &&
    [...idsTentative]
      .sort()
      .every((id, index) => id === [...idsGroupes].sort()[index]);
  if (!memesIdentifiants) {
    return refusFlashTransaction(
      409,
      "RESERVATION_FLASH_DISCORDANTE",
      "La réservation flash précédente ne correspond pas à cette commande.",
    );
  }
  if (ancienneReservation.status === "consumed") {
    return refusFlashTransaction(
      409,
      "RESERVATION_DEJA_CONSOMMEE",
      "La réservation flash précédente est déjà consommée.",
    );
  }
  if (ancienneReservation.status === "released") {
    return { ok: true, plan: { campagnes: [], liberer: false, creer: false } };
  }
  if (ancienneReservation.status !== "reserved") {
    return refusFlashTransaction(
      409,
      "RESERVATION_FLASH_DISCORDANTE",
      "L’ancienne réservation flash est dans un état inconnu.",
    );
  }
  if (!annulationConfirmee) {
    return refusFlashTransaction(
      409,
      "ANCIENNE_RESERVATION_A_VERIFIER",
      "L’ancienne réservation ne peut pas être libérée sans annulation Stripe confirmée.",
    );
  }
  if (
    ancienneReservation.paymentIntentId &&
    String(ancienneReservation.paymentIntentId) !==
      String(paymentIntentAnnuleId || "")
  ) {
    return refusFlashTransaction(
      409,
      "RESERVATION_FLASH_DISCORDANTE",
      "Le paiement annulé ne correspond pas à l’ancienne réservation.",
    );
  }
  for (const groupe of groupes) {
    const campagne = campagnesParId[groupe.campaignId];
    if (!campagne || String(campagne.campaignId || "") !== groupe.campaignId) {
      return refusFlashTransaction(
        409,
        "CAMPAGNE_NON_PAYABLE",
        "La campagne de l’ancienne réservation est introuvable.",
      );
    }
  }
  const unGroupe = groupes.length === 1;
  const decision = deciderLiberationFlash({
    reservation: ancienneReservation,
    campagne: unGroupe ? campagnesParId[groupes[0].campaignId] : null,
    campagnesParId,
    uid,
    commandeId,
    attemptId: String(previousAttempt.attemptId || ""),
    paymentIntentId:
      ancienneReservation.paymentIntentId || paymentIntentAnnuleId || "",
    montantIntent: ancienneReservation.montantCents,
    currency: ancienneReservation.currency,
    identiteVerifiee: true,
    absencePaymentIntentProuvee:
      !ancienneReservation.paymentIntentId && !paymentIntentAnnuleId,
    campaignIdAttendu: unGroupe ? groupes[0].campaignId : undefined,
    documentCampaignId: unGroupe ? groupes[0].campaignId : "",
    maintenantMs,
  });
  if (decision.action !== "liberer") {
    return refusFlashTransaction(
      409,
      decision.reason || "LIBERATION_FLASH_NON_PROUVEE",
      decision.reason || "La libération de l’ancienne réservation est refusée.",
    );
  }
  const identifiantsPlan = new Set(
    (decision.campagnes || []).map((entree) => entree && entree.campaignId),
  );
  const complet =
    Array.isArray(decision.campagnes) &&
    decision.campagnes.length === groupes.length &&
    identifiantsPlan.size === groupes.length &&
    groupes.every((groupe) => identifiantsPlan.has(groupe.campaignId));
  if (!complet) {
    return refusFlashTransaction(
      409,
      "LIBERATION_FLASH_NON_PROUVEE",
      "Plan de libération flash incomplet.",
    );
  }
  return {
    ok: true,
    plan: {
      campagnes: decision.campagnes,
      liberer: true,
      creer: false,
    },
  };
}

async function lireReservationFlash({
  transaction,
  db,
  recalcul,
  previousAttempt,
  attemptId,
  annulationConfirmee,
  paymentIntentAnnuleId,
  uid,
  commandeId,
  maintenantMs,
}) {
  const flash = recalcul && recalcul.flash ? recalcul.flash : null;
  const identifiants = new Set();
  const refusTentative = ajouterIdentifiantsDeTentative(
    previousAttempt,
    identifiants,
  );
  if (refusTentative) return refusTentative;
  const refusFlash = ajouterIdentifiantsDuFlash(flash, identifiants);
  if (refusFlash) return refusFlash;

  let ancienneReservationRef = null;
  let ancienneReservationSnap = null;
  if (tentativePorteUneReservationFlash(previousAttempt)) {
    ancienneReservationRef = db
      .collection("flash_sale_reservations")
      .doc(String(previousAttempt.attemptId));
    ancienneReservationSnap = await transaction.get(ancienneReservationRef);
  }
  const ancienneReservation = ancienneReservationSnap?.exists
    ? ancienneReservationSnap.data()
    : null;
  const refusAncienne = ajouterIdentifiantsReservation(
    ancienneReservation,
    identifiants,
  );
  if (refusAncienne) return refusAncienne;

  const nouvelleReservationRef = flash
    ? db.collection("flash_sale_reservations").doc(attemptId)
    : null;
  let nouvelleReservationSnap = null;
  if (nouvelleReservationRef) {
    nouvelleReservationSnap =
      nouvelleReservationRef.path === ancienneReservationRef?.path
        ? ancienneReservationSnap
        : await transaction.get(nouvelleReservationRef);
  }

  const campagnesParId = {};
  for (const campaignId of identifiants) {
    const snap = await transaction.get(
      db.collection("flash_sale_campaigns").doc(campaignId),
    );
    campagnesParId[campaignId] = snap.exists ? snap.data() : null;
  }

  const ancienneAGroupes = Boolean(
    ancienneReservation &&
    Object.prototype.hasOwnProperty.call(ancienneReservation, "groupes"),
  );
  const tentativeAPlusieursIdentifiants = Boolean(
    previousAttempt &&
    Array.isArray(previousAttempt.flashCampaignIds) &&
    previousAttempt.flashCampaignIds.length > 0,
  );
  if (!flash && (tentativeAPlusieursIdentifiants || ancienneAGroupes)) {
    const liberation = planifierLiberationAncienneSansFlash({
      previousAttempt,
      ancienneReservation,
      campagnesParId,
      annulationConfirmee,
      paymentIntentAnnuleId,
      uid,
      commandeId,
      maintenantMs,
    });
    if (!liberation.ok) return liberation;
    const projections = await lireProjectionsReservation(
      transaction,
      db,
      liberation.plan,
      campagnesParId,
      maintenantMs,
    );
    return {
      ok: true,
      plan: liberation.plan,
      flash: null,
      ancienneReservationRef,
      nouvelleReservationRef: null,
      champsTentative: {},
      campagnesParId,
      projections,
    };
  }

  const flashHistorique = Boolean(
    flash && !Object.prototype.hasOwnProperty.call(flash, "groupes"),
  );
  const reservationHistorique = Boolean(
    ancienneReservation &&
    !Object.prototype.hasOwnProperty.call(ancienneReservation, "groupes"),
  );
  const listeTentative = Boolean(
    previousAttempt &&
    Array.isArray(previousAttempt.flashCampaignIds) &&
    previousAttempt.flashCampaignIds.length > 0,
  );
  const plan =
    flash ||
    (previousAttempt && previousAttempt.flashCampaignId) ||
    listeTentative
      ? preparerReservationFlash({
          flash,
          campagnesParId,
          campagneNouvelle: flashHistorique
            ? campagnesParId[String(flash.campaignId)] || null
            : null,
          nouvelleReservationExiste: Boolean(nouvelleReservationSnap?.exists),
          ancienneReservation,
          campagneAncienne: reservationHistorique
            ? campagnesParId[String(ancienneReservation.campaignId || "")] ||
              null
            : null,
          annulationConfirmee,
          paymentIntentAnnuleId,
          previousAttempt,
          uid,
          commandeId,
          maintenantMs,
        })
      : { ok: true, campagnes: [], liberer: false, creer: false };

  if (!plan.ok) return plan;
  const projections = await lireProjectionsReservation(
    transaction,
    db,
    plan,
    campagnesParId,
    maintenantMs,
  );
  return {
    ok: true,
    plan,
    flash,
    ancienneReservationRef,
    nouvelleReservationRef,
    champsTentative: champsReservationFlash(flash, {}).champsTentative,
    campagnesParId,
    projections,
  };
}

function majQuotaFlashReservation(produitsDetail, suivi, updatedAt) {
  const maj = { produitsDetail, updatedAt };
  if (!suivi || typeof suivi !== "object" || Array.isArray(suivi)) return maj;
  if (suivi.saleClosedAt != null) maj.saleClosedAt = suivi.saleClosedAt;
  if (
    suivi.saleCloseReason === "quota" ||
    suivi.saleCloseReason === "expired"
  ) {
    maj.saleCloseReason = suivi.saleCloseReason;
  }
  if (suivi.saleReopenedAt != null) maj.saleReopenedAt = suivi.saleReopenedAt;
  if (suivi.leverMasquage === true) {
    maj.hiddenAt = FieldValue.delete();
    maj.hiddenBy = FieldValue.delete();
  }
  return maj;
}

async function lireProjectionsReservation(
  transaction,
  db,
  plan,
  campagnesParId,
  maintenantMs,
) {
  const projections = {};
  for (const entree of plan.campagnes || []) {
    const id =
      typeof entree.campaignId === "string" ? entree.campaignId.trim() : "";
    if (
      !id ||
      id === "active_sale" ||
      Object.prototype.hasOwnProperty.call(projections, id)
    ) {
      continue;
    }
    const snap = await transaction.get(db.collection("flash_sales").doc(id));
    const etat = preparerEtatProjection({
      campaignId: id,
      existe: snap.exists === true,
      campagne: campagnesParId[id],
      produitsDetail: entree.produitsDetail,
      suivi: entree.suivi || null,
      maintenantMs,
      mode: "reserver",
    });
    if (etat) projections[id] = etat;
  }
  return projections;
}

function ecrireProjectionsReservation(transaction, db, projections) {
  for (const [campaignId, etat] of Object.entries(projections || {})) {
    if (!etat || campaignId === "active_sale") continue;
    const ref = db.collection("flash_sales").doc(campaignId);
    if (etat.effet === "retirer" && etat.existe === true) {
      transaction.delete(ref);
    } else if (
      etat.effet === "creer" &&
      etat.existe === false &&
      etat.projection
    ) {
      transaction.create(ref, etat.projection);
    } else if (
      etat.effet === "actualiser" &&
      etat.existe === true &&
      etat.projection
    ) {
      transaction.set(ref, etat.projection);
    }
  }
}

function ecrireReservationFlash({
  transaction,
  db,
  planLecture,
  maintenant,
  paymentIntentAnnuleId,
  uid,
  commandeId,
  attemptId,
  montantCents,
}) {
  const plan = planLecture.plan;
  for (const maj of plan.campagnes || []) {
    transaction.update(
      db.collection("flash_sale_campaigns").doc(maj.campaignId),
      majQuotaFlashReservation(maj.produitsDetail, maj.suivi, maintenant),
    );
  }
  ecrireProjectionsReservation(transaction, db, planLecture.projections);
  if (plan.liberer && planLecture.ancienneReservationRef) {
    transaction.update(planLecture.ancienneReservationRef, {
      status: "released",
      paymentIntentId: paymentIntentAnnuleId,
      releasedAt: maintenant,
      updatedAt: maintenant,
    });
  }
  if (plan.creer && planLecture.nouvelleReservationRef) {
    const { document } = champsReservationFlash(planLecture.flash, {
      uid,
      commandeId,
      attemptId,
      paymentIntentId: null,
      montantCents,
      currency: "eur",
      status: "reserved",
      createdAt: maintenant,
      updatedAt: maintenant,
    });
    transaction.create(planLecture.nouvelleReservationRef, document);
  }
}

const LONGUEUR_MAX_GUEST_ORDER_ID = 200;
const NOMBRE_MAX_ARTICLES_MIGRATION = 100;
const ESSAIS_MAX_MIGRATION_INVITEE = 2;
const CLES_INTERDITES_MIGRATION = new Set([
  "userId",
  "ownerUid",
  "uid",
  "stripePaymentIntentId",
  "stripePaymentStatus",
  "datePaiement",
  "anonymeInvite",
  "temp",
  "guestOrderId",
  "commandeId",
]);

function empreinteGuestOrderId(guestOrderId) {
  return crypto.createHash("sha256").update(guestOrderId, "utf8").digest("hex");
}

function creationDejaExistante(error) {
  return (
    error?.code === 6 ||
    error?.code === "already-exists" ||
    error?.code === "ALREADY_EXISTS"
  );
}

function identifiantCommandeSur(valeur) {
  if (typeof valeur !== "string") return false;
  const identifiant = valeur.trim();
  if (!identifiant || identifiant.length > LONGUEUR_MAX_GUEST_ORDER_ID)
    return false;
  if (identifiant.includes("/") || identifiant === "." || identifiant === "..")
    return false;
  if (/^__.*__$/.test(identifiant)) return false;
  return true;
}

function nouvelIdentifiantCommandeMigree() {
  return `CMD-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
}

function copierSansChampsInterdits(valeur) {
  if (!valeur || typeof valeur !== "object" || Array.isArray(valeur))
    return null;
  const copie = {};
  for (const [cle, contenu] of Object.entries(valeur)) {
    if (!CLES_INTERDITES_MIGRATION.has(cle)) copie[cle] = contenu;
  }
  return JSON.parse(JSON.stringify(copie));
}

function validerMigrationInvitee(corps) {
  if (!corps || typeof corps !== "object" || Array.isArray(corps)) {
    return { ok: false, message: "Corps de requête invalide" };
  }

  const guestOrderId =
    typeof corps.guestOrderId === "string" ? corps.guestOrderId.trim() : "";
  if (!guestOrderId || guestOrderId.length > LONGUEUR_MAX_GUEST_ORDER_ID) {
    return { ok: false, message: "guestOrderId invalide" };
  }

  const commande = corps.commande;
  if (!commande || typeof commande !== "object" || Array.isArray(commande)) {
    return { ok: false, message: "Commande invalide" };
  }
  if (!estStatutPayable(commande.statut)) {
    return { ok: false, message: "Statut non payable" };
  }
  if (
    !Array.isArray(commande.articles) ||
    commande.articles.length === 0 ||
    commande.articles.length > NOMBRE_MAX_ARTICLES_MIGRATION
  ) {
    return { ok: false, message: "Articles invalides" };
  }

  let articles;
  try {
    articles = commande.articles.map((article) =>
      copierSansChampsInterdits(article),
    );
  } catch {
    return { ok: false, message: "Articles invalides" };
  }
  if (articles.some((article) => article === null)) {
    return { ok: false, message: "Articles invalides" };
  }

  if (
    typeof commande.total !== "number" ||
    !Number.isFinite(commande.total) ||
    commande.total <= 0
  ) {
    return { ok: false, message: "Total invalide" };
  }

  return {
    ok: true,
    guestOrderId,
    statut: String(commande.statut).trim().toLowerCase(),
    articles,
    total: commande.total,
    commande,
  };
}

function documentCommandeMigree({ commandeId, uid, guestOrderId, migration }) {
  const source = migration.commande;
  const document = {
    id: commandeId,
    userId: uid,
    guestOrderId,
    temp: false,
    statut: migration.statut,
    articles: migration.articles,
    total: migration.total,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };

  if (typeof source.date === "string" && source.date.trim()) {
    document.date = source.date.trim();
  }
  if (typeof source.provenance === "string" && source.provenance.trim()) {
    document.provenance = source.provenance.trim();
  }
  if (typeof source.codePromo === "string" && source.codePromo.trim()) {
    document.codePromo = source.codePromo.trim();
  }
  if (
    typeof source.reductionAppliquee === "number" &&
    Number.isFinite(source.reductionAppliquee)
  ) {
    document.reductionAppliquee = source.reductionAppliquee;
  }
  if (
    typeof source.montantReduction === "number" &&
    Number.isFinite(source.montantReduction)
  ) {
    document.montantReduction = source.montantReduction;
  }

  const adresse = copierSansChampsInterdits(source.adresseLivraison);
  if (adresse) document.adresseLivraison = adresse;

  const snapshot = source.clientSnapshot;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    document.clientSnapshot = {
      prenom: typeof snapshot.prenom === "string" ? snapshot.prenom : "",
      nom: typeof snapshot.nom === "string" ? snapshot.nom : "",
      email: typeof snapshot.email === "string" ? snapshot.email : "",
      telephone:
        typeof snapshot.telephone === "string" ? snapshot.telephone : "",
    };
  }

  return document;
}

function decisionHistoriqueMigration(documents, uid) {
  const autres = documents.filter(
    (document) => String(document.get("userId") || "") !== uid,
  );
  const notres = documents.filter(
    (document) => String(document.get("userId") || "") === uid,
  );

  if (autres.length > 0) {
    return { http: 409, body: { error: "ATTRIBUTION_AUTRE_COMPTE" } };
  }
  if (notres.length > 1) {
    return { http: 409, body: { error: "ATTRIBUTION_AMBIGUE" } };
  }
  if (notres.length === 1) {
    return { action: "lier", commandeId: notres[0].id };
  }
  return { action: "creer" };
}

async function executerMigrationInvitee(uid, migration) {
  const guestOrderId = migration.guestOrderId;
  const attributionRef = db
    .collection("attributions_commandes_invitees")
    .doc(empreinteGuestOrderId(guestOrderId));

  for (let essai = 0; essai < ESSAIS_MAX_MIGRATION_INVITEE; essai += 1) {
    try {
      return await db.runTransaction(async (transaction) => {
        const indexSessionRef = db
          .collection("commandes_sessions_invitees")
          .doc(empreinteGuestOrderId(guestOrderId));
        const indexSessionSnap = await transaction.get(indexSessionRef);
        if (indexSessionSnap.exists) {
          return { http: 409, body: { error: "COMMANDE_SESSION_INVITEE" } };
        }

        const attributionSnap = await transaction.get(attributionRef);
        const attribution = attributionSnap.exists
          ? attributionSnap.data() || {}
          : null;
        let commandeIdInscrit = null;
        let commandeDesignee = null;

        if (attribution && identifiantCommandeSur(attribution.commandeId)) {
          commandeIdInscrit = attribution.commandeId.trim();
          commandeDesignee = await transaction.get(
            db.collection("commandes").doc(commandeIdInscrit),
          );
        }

        const historique = await transaction.get(
          db.collection("commandes").where("guestOrderId", "==", guestOrderId),
        );
        const documents = historique.docs;
        const autres = documents.filter(
          (document) => String(document.get("userId") || "") !== uid,
        );

        if (attribution) {
          if (
            typeof attribution.guestSessionId === "string" &&
            attribution.guestSessionId.trim()
          ) {
            return { http: 409, body: { error: "COMMANDE_SESSION_INVITEE" } };
          }
          if (
            typeof attribution.guestOrderId !== "string" ||
            typeof attribution.uid !== "string"
          ) {
            return { http: 500, body: { error: "Erreur interne" } };
          }
          if (attribution.guestOrderId !== guestOrderId) {
            return { http: 409, body: { error: "ATTRIBUTION_COLLISION" } };
          }
          if (attribution.uid !== uid || !commandeIdInscrit) {
            return attribution.uid === uid
              ? { http: 500, body: { error: "Erreur interne" } }
              : { http: 409, body: { error: "ATTRIBUTION_AUTRE_COMPTE" } };
          }
          if (autres.length > 0) {
            return { http: 409, body: { error: "ATTRIBUTION_AUTRE_COMPTE" } };
          }
          if (commandeDesignee?.exists) {
            if (String(commandeDesignee.get("userId") || "") !== uid) {
              return { http: 409, body: { error: "ATTRIBUTION_AUTRE_COMPTE" } };
            }
            if (
              String(commandeDesignee.get("guestOrderId") || "") !==
              guestOrderId
            ) {
              return { http: 500, body: { error: "Erreur interne" } };
            }
            return {
              http: 200,
              body: {
                resultat: "existante",
                guestOrderId,
                commandeId: commandeDesignee.id,
              },
            };
          }

          const notres = documents.filter(
            (document) => String(document.get("userId") || "") === uid,
          );
          if (notres.length > 0) {
            return { http: 409, body: { error: "ATTRIBUTION_AMBIGUE" } };
          }

          transaction.create(
            db.collection("commandes").doc(commandeIdInscrit),
            documentCommandeMigree({
              commandeId: commandeIdInscrit,
              uid,
              guestOrderId,
              migration,
            }),
          );
          return {
            http: 201,
            body: {
              resultat: "creee",
              guestOrderId,
              commandeId: commandeIdInscrit,
            },
          };
        }

        const decision = decisionHistoriqueMigration(documents, uid);
        if (decision.http) return decision;

        if (decision.action === "lier") {
          transaction.create(attributionRef, {
            guestOrderId,
            uid,
            commandeId: decision.commandeId,
            createdAt: FieldValue.serverTimestamp(),
          });
          return {
            http: 200,
            body: {
              resultat: "existante",
              guestOrderId,
              commandeId: decision.commandeId,
            },
          };
        }

        const commandeId = nouvelIdentifiantCommandeMigree();
        const commandeRef = db.collection("commandes").doc(commandeId);
        transaction.create(attributionRef, {
          guestOrderId,
          uid,
          commandeId,
          createdAt: FieldValue.serverTimestamp(),
        });
        transaction.create(
          commandeRef,
          documentCommandeMigree({
            commandeId,
            uid,
            guestOrderId,
            migration,
          }),
        );
        return {
          http: 201,
          body: { resultat: "creee", guestOrderId, commandeId },
        };
      });
    } catch (error) {
      if (
        creationDejaExistante(error) &&
        essai < ESSAIS_MAX_MIGRATION_INVITEE - 1
      ) {
        continue;
      }
      throw error;
    }
  }

  const erreur = new Error("Migration invitée non résolue");
  erreur.code = "MIGRATION_NON_RESOLUE";
  throw erreur;
}

app.post("/commandes/migration-invitee", requireUser, async (req, res) => {
  return res.status(410).json({
    error: "MIGRATION_INVITEE_FERMEE",
  });
});

const { creerModuleSessionsInvitees } = require("./guestSessions");
moduleSessionsInvitees = creerModuleSessionsInvitees({
  db,
  FieldValue,
  crypto,
  requireUser,
  recalculerMontantCommande,
  trouverProduitsIndisponibles,
  trouverProduitsIndisponiblesTransaction,
  verifierCampagnePayable,
  productById: PRODUCT_BY_ID,
  reponseProduitIndisponible,
});
moduleSessionsInvitees.enregistrerRoutes(app);

async function attendre(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function initialiserGenerationAvecPreuveAuth(uid, creationTime) {
  let autoriserOrphelinSansPreuve = false;
  for (let essai = 0; essai < 30; essai += 1) {
    let claimsAuth = await lireClaimsAuthGeneration(uid);
    if (String(claimsAuth.creationTime || "") !== String(creationTime || "")) {
      const error = new Error("IDENTITE_INCOMPLETE");
      error.code = "IDENTITE_INCOMPLETE";
      throw error;
    }
    if (autoriserOrphelinSansPreuve) {
      claimsAuth = await lireClaimsAuthGeneration(uid);
    }
    const resultat = await moduleSessionsInvitees.initialiserGenerationCompte({
      uid,
      creationTime,
      claimGenerationAuth: claimsAuth.generation,
      claimIncarnationAuth: claimsAuth.incarnation,
      autoriserOrphelinSansPreuve:
        autoriserOrphelinSansPreuve && !claimsAuth.generation,
    });
    if (resultat.attentePreuve !== true) return resultat;
    const claimsRelus = await lireClaimsAuthGeneration(uid);
    if (
      claimsRelus.generation &&
      claimsRelus.generation === String(resultat.generation || "")
    ) {
      continue;
    }
    if (essai === 24) autoriserOrphelinSansPreuve = true;
    await attendre(100);
  }
  const error = new Error("GENERATION_INITIALISATION_EN_COURS");
  error.code = "GENERATION_INITIALISATION_EN_COURS";
  throw error;
}

async function confirmerGenerationAvantClaim(
  uid,
  generationAttendue,
  incarnationAttendue,
  creationTime,
) {
  const identite = await lireIdentiteAuth(uid);
  if (
    !identite.present ||
    String(identite.creationTime || "") !== String(creationTime || "")
  ) {
    const error = new Error("IDENTITE_INCOMPLETE");
    error.code = "IDENTITE_INCOMPLETE";
    throw error;
  }
  const generationActive =
    await moduleSessionsInvitees.lireGenerationActive(uid);
  if (
    !generationActive ||
    generationActive.etat !== "active" ||
    String(generationActive.generation) !== String(generationAttendue) ||
    String(generationActive.incarnation || "") !==
      String(incarnationAttendue || "")
  ) {
    const error = new Error("GENERATION_INCOHERENTE");
    error.code = "GENERATION_INCOHERENTE";
    throw error;
  }
  return generationActive;
}

app.post("/account/generation", requireUser, async (req, res) => {
  try {
    if (!db || !adminAuth || !moduleSessionsInvitees) {
      return res.status(503).json({ error: "GENERATION_INDISPONIBLE" });
    }
    if (!authentificationFraiche(req.authTime)) {
      return res.status(401).json({
        error: "Authentification fraîche requise.",
        code: "REAUTH_REQUIRED",
      });
    }

    const identite = await lireIdentiteAuth(req.uid);
    if (!identite.present || !identite.creationTime) {
      return res.status(401).json({
        error: "Identité du compte indisponible.",
        code: "IDENTITE_INCOMPLETE",
      });
    }
    const preuve = preuveDatesIdentite(req.authTime, identite.creationTime);
    if (!preuve.ok) {
      return res.status(409).json({
        error: "La preuve d'identité est insuffisante.",
        code: preuve.code,
      });
    }

    const claimsAuthAvant = await lireClaimsAuthGeneration(req.uid);
    if (claimsJetonContredisentAuth(req, claimsAuthAvant)) {
      return res.status(403).json({
        error: "Le jeton ne correspond pas aux claims Auth actuels.",
        code: "CLAIM_GENERATION_INVALIDE",
      });
    }

    let resultat;
    try {
      resultat = await initialiserGenerationAvecPreuveAuth(
        req.uid,
        identite.creationTime,
      );
    } catch (generationError) {
      const code =
        generationError && generationError.code
          ? generationError.code
          : "GENERATION_INDISPONIBLE";
      return res.status(409).json({
        error: "Initialisation de génération refusée.",
        code,
      });
    }

    if (
      resultat.creee !== true &&
      req.missodoraGeneration &&
      req.missodoraGeneration !== resultat.generation
    ) {
      return res.status(403).json({
        error: "Le jeton ne correspond pas à la génération active.",
        code: "CLAIM_GENERATION_INVALIDE",
      });
    }
    if (
      resultat.creee !== true &&
      req.missodoraIncarnation &&
      resultat.incarnation &&
      req.missodoraIncarnation !== resultat.incarnation
    ) {
      return res.status(403).json({
        error: "Le jeton ne correspond pas à l'incarnation active.",
        code: "CLAIM_INCARNATION_INVALIDE",
      });
    }

    try {
      await confirmerGenerationAvantClaim(
        req.uid,
        resultat.generation,
        resultat.incarnation,
        identite.creationTime,
      );
      await ecrireClaimGeneration(req.uid, resultat.generation, {
        incarnation: resultat.incarnation,
        simulerEchec:
          isIsolatedTest &&
          String(req.get("x-missodora-test-echec-claim-generation") || "") ===
            "1",
      });
      await confirmerGenerationAvantClaim(
        req.uid,
        resultat.generation,
        resultat.incarnation,
        identite.creationTime,
      );
      if (
        isIsolatedTest &&
        String(req.get("x-missodora-test-echec-claim-ecrit") || "") === "1"
      ) {
        const erreurClaimEcrit = new Error("ECHEC_CLAIM_ECRIT_TEST");
        erreurClaimEcrit.code = "CLAIM_ECRIT_INDISPONIBLE";
        throw erreurClaimEcrit;
      }
      await moduleSessionsInvitees.marquerClaimGenerationEcrit(
        req.uid,
        resultat.generation,
      );
    } catch (claimError) {
      console.error("[GENERATION] Claim impossible", req.uid, claimError);
      return res.status(503).json({
        error: "La génération existe, mais le claim n'a pas pu être écrit.",
        code: "CLAIM_GENERATION_INDISPONIBLE",
        generationCreee: true,
      });
    }

    if (
      isIsolatedTest &&
      String(req.get("x-missodora-test-perdre-reponse-apres-claim") || "") ===
        "1"
    ) {
      return res.status(503).json({
        error: "Reponse perdue apres ecriture du claim.",
        code: "CLAIM_GENERATION_INDISPONIBLE",
        generationCreee: true,
      });
    }

    return res.status(resultat.creee ? 201 : 200).json({
      resultat: resultat.creee ? "initialisee" : "existante",
      etat: resultat.etat,
      claimARenouveler: true,
    });
  } catch (error) {
    console.error("[GENERATION] Initialisation impossible", error);
    return res.status(500).json({ error: "Erreur interne" });
  }
});

app.post("/account/generation/restaurer", requireUser, async (req, res) => {
  try {
    if (!db || !adminAuth || !moduleSessionsInvitees) {
      return res.status(503).json({ error: "GENERATION_INDISPONIBLE" });
    }

    const identite = await lireIdentiteAuth(req.uid);
    if (!identite.present || !identite.creationTime) {
      return res.status(401).json({
        error: "Identité du compte indisponible.",
        code: "IDENTITE_INCOMPLETE",
      });
    }

    const claimsAuth = await lireClaimsAuthGeneration(req.uid);
    if (claimsJetonContredisentAuth(req, claimsAuth)) {
      return res.status(403).json({
        error: "Le jeton ne correspond pas aux claims Auth actuels.",
        code: "CLAIM_GENERATION_INVALIDE",
      });
    }

    let generationActive;
    try {
      generationActive = await moduleSessionsInvitees.lireGenerationActive(
        req.uid,
      );
    } catch (generationError) {
      const code =
        generationError && generationError.code
          ? generationError.code
          : "GENERATION_INDISPONIBLE";
      return res.status(409).json({
        error: "Restauration de génération refusée.",
        code,
      });
    }
    if (!generationActive) {
      return res.status(403).json({
        error: "Aucune génération active à restaurer.",
        code: "GENERATION_ABSENTE",
      });
    }
    if (generationActive.etat === "suppression_en_cours") {
      return res.status(409).json({
        error: "Restauration de génération refusée.",
        code: "GENERATION_SUPPRESSION_EN_COURS",
      });
    }
    if (generationActive.etat !== "active") {
      return res.status(409).json({
        error: "Restauration de génération refusée.",
        code: "GENERATION_NON_ACTIVE",
      });
    }
    if (!preuveAuthGeneration(generationActive, claimsAuth)) {
      return res.status(403).json({
        error:
          "La preuve Auth actuelle est insuffisante pour restaurer cette génération.",
        code: "PREUVE_AUTH_ABSENTE",
      });
    }
    if (
      req.missodoraGeneration &&
      req.missodoraGeneration !== generationActive.generation
    ) {
      return res.status(403).json({
        error: "Le jeton ne correspond pas à la génération active.",
        code: "CLAIM_GENERATION_INVALIDE",
      });
    }
    if (
      req.missodoraIncarnation &&
      generationActive.incarnation &&
      req.missodoraIncarnation !== generationActive.incarnation
    ) {
      return res.status(403).json({
        error: "Le jeton ne correspond pas à l'incarnation active.",
        code: "CLAIM_INCARNATION_INVALIDE",
      });
    }

    try {
      await confirmerGenerationAvantClaim(
        req.uid,
        generationActive.generation,
        generationActive.incarnation,
        identite.creationTime,
      );
      await ecrireClaimGeneration(req.uid, generationActive.generation, {
        incarnation: generationActive.incarnation,
      });
      await confirmerGenerationAvantClaim(
        req.uid,
        generationActive.generation,
        generationActive.incarnation,
        identite.creationTime,
      );
    } catch (claimError) {
      console.error(
        "[GENERATION] Restauration de claim impossible",
        req.uid,
        claimError,
      );
      return res.status(503).json({
        error: "La génération existe, mais le claim n'a pas pu être restauré.",
        code: "CLAIM_GENERATION_INDISPONIBLE",
      });
    }

    return res.status(200).json({
      resultat: "restauree",
      etat: "active",
      claimARenouveler: true,
    });
  } catch (error) {
    console.error("[GENERATION] Restauration impossible", error);
    return res.status(500).json({ error: "Erreur interne" });
  }
});

function refusActualisationPrix(status, error, message) {
  return { ok: false, status, error, message };
}

function paiementIncompatibleAvecActualisation(commande) {
  const statut = String(commande?.statut || "")
    .trim()
    .toLowerCase();
  if (
    statut === "payée" ||
    statut === "payee" ||
    commande?.datePaiement ||
    commande?.stripePaymentStatus === "succeeded"
  ) {
    return refusActualisationPrix(
      409,
      "COMMANDE_DEJA_PAYEE",
      "Cette commande a déjà été payée.",
    );
  }
  if (
    commande?.stripePaymentIntentId ||
    commande?.stripePaymentStatus ||
    commande?.paymentCreationLock ||
    commande?.paymentCreationAttempt
  ) {
    return refusActualisationPrix(
      409,
      "PAIEMENT_DEJA_ENGAGE",
      "Un paiement est déjà engagé pour cette commande.",
    );
  }
  if (!estStatutPayable(commande?.statut)) {
    return refusActualisationPrix(
      409,
      "COMMANDE_NON_PAYABLE",
      "Cette commande n’est pas payable.",
    );
  }
  return null;
}

function preparerArticlesPrixFlash(commande, campagnesParId, maintenantMs) {
  for (const campagne of campagnesParId.values()) {
    try {
      verifierCampagnePayable(campagne, maintenantMs);
    } catch (error) {
      throw erreurMontant(
        error.status || 409,
        error.code || "CAMPAGNE_NON_PAYABLE",
        error.message,
      );
    }
  }

  const source = Array.isArray(commande.articles) ? commande.articles : [];
  const articles = [];
  let totalCents = 0;

  for (const article of source) {
    if (!article || typeof article !== "object" || Array.isArray(article)) {
      throw erreurMontant(400, "ARTICLE_INVALIDE", "Article invalide");
    }

    const productId = String(article.productId || article.id || "")
      .trim()
      .replace(/-\d+ml$/i, "");
    const quantiteBrute = article.quantite ?? article.quantity ?? 1;
    const quantite =
      typeof quantiteBrute === "number" ||
      (typeof quantiteBrute === "string" && quantiteBrute.trim() !== "")
        ? Number(quantiteBrute)
        : NaN;
    if (!Number.isSafeInteger(quantite) || quantite < 1) {
      throw erreurMontant(400, "QUANTITE_INVALIDE", "Quantité invalide");
    }

    const contenance =
      typeof article.contenance === "string" ? article.contenance.trim() : "";
    if (!contenance) {
      throw erreurMontant(
        400,
        "CONTENANCE_MANQUANTE",
        `Contenance absente pour le produit ${productId}`,
      );
    }
    if (!productId) {
      throw erreurMontant(400, "ARTICLE_INVALIDE", "Article sans productId");
    }

    const produit = PRODUCT_BY_ID.get(productId);
    if (!produit) {
      throw erreurMontant(
        400,
        "PRODUIT_INCONNU",
        `Produit inconnu: ${productId}`,
      );
    }
    const grille = prixParContenance?.[produit.nom];
    if (!grille || !Object.prototype.hasOwnProperty.call(grille, contenance)) {
      throw erreurMontant(
        400,
        "CONTENANCE_NON_TARIFEE",
        `Contenance non tarifée pour ${productId} (${contenance})`,
      );
    }
    const prixNormal = Number(grille[contenance]);
    if (!Number.isFinite(prixNormal) || prixNormal <= 0) {
      throw erreurMontant(
        500,
        "PRIX_INVALIDE",
        `Prix invalide pour ${productId} (${contenance})`,
      );
    }

    if (articleRevendiqueFlash(article)) {
      const campaignId = String(article.campaignId || "").trim();
      const campagne = campagnesParId.get(campaignId);
      const ligne = trouverLigneCampagne(
        campagne?.produitsDetail,
        productId,
        contenance,
      );
      if (!ligne) {
        throw erreurMontant(
          409,
          "LIGNE_FLASH_ABSENTE",
          "Le produit ne fait pas partie de la campagne.",
        );
      }
      let prixFlashCents;
      try {
        prixFlashCents = centimesPrixFlash(ligne);
      } catch (error) {
        throw erreurMontant(
          error.status || 409,
          error.code || "PRIX_FLASH_INVALIDE",
          error.message,
        );
      }
      if (prixFlashCents >= Math.round(prixNormal * 100)) {
        throw erreurMontant(
          409,
          "PRIX_FLASH_INVALIDE",
          "Le prix flash de la campagne est invalide.",
        );
      }
      const sousTotalCents = prixFlashCents * quantite;
      if (!Number.isSafeInteger(sousTotalCents) || sousTotalCents <= 0) {
        throw erreurMontant(
          400,
          "MONTANT_ARTICLE_INVALIDE",
          "Sous-total invalide",
        );
      }
      totalCents += sousTotalCents;
      articles.push({
        ...article,
        prix: ligne.prixFlash,
        prixFlash: ligne.prixFlash,
      });
    } else {
      const sousTotalCents = Math.round(prixNormal * quantite * 100);
      if (!Number.isSafeInteger(sousTotalCents) || sousTotalCents <= 0) {
        throw erreurMontant(
          400,
          "MONTANT_ARTICLE_INVALIDE",
          "Sous-total invalide",
        );
      }
      totalCents += sousTotalCents;
      articles.push(article);
    }

    if (!Number.isSafeInteger(totalCents)) {
      throw erreurMontant(
        400,
        "MONTANT_COMMANDE_INVALIDE",
        "Total de commande invalide",
      );
    }
  }

  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    throw erreurMontant(
      400,
      "MONTANT_COMMANDE_INVALIDE",
      "Montant final invalide",
    );
  }

  return { articles, totalCents };
}

async function actualiserPrixFlashCommande(uid, commandeId) {
  let commandeRef = db.collection("commandes").doc(String(commandeId));
  let commandeSnap = await commandeRef.get();

  if (!commandeSnap.exists) {
    const recherche = await db
      .collection("commandes")
      .where("guestOrderId", "==", String(commandeId))
      .where("userId", "==", uid)
      .limit(1)
      .get();
    if (recherche.empty) {
      return refusActualisationPrix(
        404,
        "COMMANDE_INTROUVABLE",
        "Cette commande est introuvable.",
      );
    }
    commandeSnap = recherche.docs[0];
    commandeRef = commandeSnap.ref;
  }

  const maintenantMs = Date.now();

  return db.runTransaction(async (transaction) => {
    const fraiche = await transaction.get(commandeRef);
    if (!fraiche.exists) {
      return refusActualisationPrix(
        404,
        "COMMANDE_INTROUVABLE",
        "Cette commande est introuvable.",
      );
    }

    const commande = fraiche.data() || {};
    if (String(commande.userId || "") !== String(uid)) {
      return refusActualisationPrix(
        403,
        "COMMANDE_NON_AUTORISEE",
        "Cette commande ne vous appartient pas.",
      );
    }

    const incompatible = paiementIncompatibleAvecActualisation(commande);
    if (incompatible) return incompatible;

    const articles = Array.isArray(commande.articles) ? commande.articles : [];
    if (articles.length === 0) {
      return refusActualisationPrix(
        400,
        "COMMANDE_VIDE",
        "Commande sans article",
      );
    }

    const identifiants = new Set();
    for (const article of articles) {
      if (!articleRevendiqueFlash(article)) continue;
      const campaignId = String(article?.campaignId || "").trim();
      if (!campaignId) {
        return refusActualisationPrix(
          400,
          "CAMPAGNE_FLASH_REQUISE",
          "La campagne flash est obligatoire pour cet article.",
        );
      }
      identifiants.add(campaignId);
    }
    if (identifiants.size === 0) {
      return refusActualisationPrix(
        400,
        "AUCUNE_LIGNE_FLASH",
        "Cette commande ne contient aucune vente flash à actualiser.",
      );
    }

    const campagnesParId = new Map();
    for (const campaignId of identifiants) {
      const campagneSnap = await transaction.get(
        db.collection("flash_sale_campaigns").doc(campaignId),
      );
      if (!campagneSnap.exists) {
        return refusActualisationPrix(
          404,
          "CAMPAGNE_INTROUVABLE",
          "Campagne flash introuvable.",
        );
      }
      campagnesParId.set(campaignId, campagneSnap.data());
    }

    let preparation;
    try {
      preparation = preparerArticlesPrixFlash(
        { ...commande, articles },
        campagnesParId,
        maintenantMs,
      );
    } catch (error) {
      return refusActualisationPrix(
        error.status || 400,
        error.code || "ACTUALISATION_IMPOSSIBLE",
        error.message,
      );
    }

    const total = Number((preparation.totalCents / 100).toFixed(2));
    transaction.update(commandeRef, {
      articles: preparation.articles,
      total,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      ok: true,
      commandeId: commandeRef.id,
      articles: preparation.articles,
      total,
      totalCents: preparation.totalCents,
      codePromo:
        typeof commande.codePromo === "string" ? commande.codePromo : null,
      reductionAppliquee: Number(commande.reductionAppliquee || 0),
    };
  });
}

app.post(
  "/commandes/actualiser-prix-flash",
  requireUser,
  requireGenerationActive,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({
          error: "Base de données indisponible",
        });
      }

      const commandeId =
        typeof req.body?.commandeId === "string"
          ? req.body.commandeId.trim()
          : "";
      if (!commandeId) {
        return res.status(400).json({
          error: "COMMANDE_ID_REQUIRED",
          message: "Identifiant de commande obligatoire.",
        });
      }

      const resultat = await actualiserPrixFlashCommande(req.uid, commandeId);
      if (!resultat.ok) {
        return res.status(resultat.status).json({
          error: resultat.error,
          message: resultat.message,
        });
      }

      return res.status(200).json({
        success: true,
        confirmationRequise: true,
        message:
          "Les prix flash ont été actualisés. Confirmez à nouveau le montant avant de payer.",
        commandeId: resultat.commandeId,
        articles: resultat.articles,
        total: resultat.total,
        totalCents: resultat.totalCents,
        codePromo: resultat.codePromo,
        reductionAppliquee: resultat.reductionAppliquee,
      });
    } catch (error) {
      console.error("[ACTUALISER PRIX FLASH] Erreur interne");
      return res.status(500).json({
        error: "Erreur interne",
      });
    }
  },
);

app.post(
  "/create-payment-intent",
  requireUser,
  requireGenerationActive,
  async (req, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({
          error: "Stripe non configuré sur le serveur",
        });
      }

      if (!db) {
        return res.status(503).json({
          error: "Base de données indisponible",
        });
      }

      // Vérifier le profil du client connecté
      const userDoc = await db.collection("users").doc(req.uid).get();

      if (!userDoc.exists) {
        return res.status(403).json({
          error: "Profil utilisateur introuvable. Veuillez vous reconnecter.",
        });
      }

      const userData = userDoc.data();

      const email = String(userData.email || "")
        .trim()
        .toLowerCase();

      const verifiedEmail = String(userData.verifiedContactEmail || "")
        .trim()
        .toLowerCase();

      // Vérification obligatoire de l'adresse de contact MissOdora
      const emailVerified =
        userData.emailContactVerified === true &&
        email !== "" &&
        email === verifiedEmail;

      if (!emailVerified) {
        return res.status(403).json({
          error: "EMAIL_NOT_VERIFIED",
          message:
            "Veuillez vérifier votre adresse e-mail de contact avant de procéder au paiement.",
        });
      }

      const { commandeId, expectedAmount, codePromo } = req.body;
      console.log("📥 /create-payment-intent reçu:", {
        uid: req.uid,
        commandeId,
        expectedAmount,
        codePromo,
      });

      const codePromoNormalise =
        typeof codePromo === "string" ? codePromo.trim().toUpperCase() : "";

      let reductionPromo = 0;
      let promoData = null;

      if (codePromoNormalise) {
        const promoRef = db.collection("promo_codes").doc(codePromoNormalise);
        const promoSnap = await promoRef.get();

        if (!promoSnap.exists) {
          return res.status(400).json({
            error: "CODE_PROMO_INVALIDE",
            message: "Ce code promo est invalide.",
          });
        }

        promoData = promoSnap.data();

        if (
          promoData.isActive !== true ||
          promoData.status === "used" ||
          promoData.usedAt ||
          promoData.usedByUid
        ) {
          return res.status(400).json({
            error: "CODE_PROMO_INDISPONIBLE",
            message: "Ce code promo n’est plus disponible.",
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
              error: "CODE_PROMO_EXPIRE",
              message: "Ce code promo est expiré.",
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
            error: "REDUCTION_PROMO_INVALIDE",
            message: "La réduction de ce code promo est invalide.",
          });
        }
      }
      console.log("🎁 Promo backend:", {
        codePromoNormalise: codePromoNormalise || null,
        reductionPromo,
      });

      if (!commandeId || typeof commandeId !== "string" || !commandeId.trim()) {
        return res.status(400).json({
          error: "COMMANDE_ID_REQUIRED",
          message: "Identifiant de commande obligatoire.",
        });
      }

      // =====================================================
      // MODE SÉCURISÉ : recalcul serveur obligatoire
      // =====================================================

      if (commandeId) {
        // 1) Chercher par ID Firestore direct (commandes normales)
        let commandeRef = db.collection("commandes").doc(String(commandeId));
        let commandeSnap = await commandeRef.get();

        // 2) Si non trouvée, chercher par guestOrderId (commandes invité migrées)
        if (!commandeSnap.exists) {
          const q = db
            .collection("commandes")
            .where("guestOrderId", "==", String(commandeId))
            .where("userId", "==", req.uid)
            .limit(1);

          const snapshot = await q.get();

          if (!snapshot.empty) {
            commandeSnap = snapshot.docs[0];
            commandeRef = commandeSnap.ref;
          }
        }

        if (!commandeSnap.exists) {
          return res.status(404).json({
            error: "COMMANDE_INTROUVABLE",
            message: "Cette commande est introuvable.",
          });
        }
        const commande = commandeSnap.data();

        // La commande doit appartenir au client authentifié
        if (String(commande.userId || "") !== req.uid) {
          return res.status(403).json({
            error: "COMMANDE_NON_AUTORISEE",
            message: "Cette commande ne vous appartient pas.",
          });
        }

        const generationCommande = String(commande.generationCompte || "");
        const tentativeExistante = commande.paymentCreationAttempt || {};
        if (
          !/^[a-f0-9]{64}$/.test(String(req.missodoraGeneration || "")) ||
          !/^[a-f0-9]{64}$/.test(String(req.missodoraIncarnation || "")) ||
          generationCommande !== String(req.missodoraGeneration) ||
          (tentativeExistante.attemptId &&
            (String(tentativeExistante.generation || "") !==
              String(req.missodoraGeneration) ||
              String(tentativeExistante.incarnation || "") !==
                String(req.missodoraIncarnation)))
        ) {
          return res
            .status(409)
            .json({ error: "GENERATION_COMMANDE_INCOHERENTE" });
        }

        // La commande doit être payante (statut en attente)
        if (!estStatutPayable(commande.statut)) {
          return res.status(409).json({
            error: "COMMANDE_NON_PAYABLE",
            message: `Cette commande n'est pas dans un état payable (statut: ${commande.statut || "inconnu"}).`,
          });
        }

        // Recalcul serveur
        let recalcul;
        try {
          recalcul = await recalculerMontantCommande({
            ...commande,
            codePromo: codePromoNormalise || null,
            reductionAppliquee: reductionPromo,
          });
        } catch (e) {
          return res.status(e.status || 400).json({
            error: e.code || "RECALCUL_IMPOSSIBLE",
            message: e.message,
          });
        }

        // Comparer avec le montant attendu côté client (si fourni)
        const expected = Number(expectedAmount);
        if (Number.isFinite(expected) && expected > 0) {
          const ecart = Math.abs(recalcul.montantCents - expected);
          if (ecart > 1) {
            return res.status(409).json({
              error: "MONTANT_MODIFIE",
              message:
                "Le prix de votre commande a changé. Vérifiez le nouveau montant avant de payer.",
              montantRecalcule: recalcul.montantCents,
              montantAttendu: expected,
              detail: recalcul.detail,
              reduction: recalcul.reduction,
            });
          }
        }

        // =====================================================
        // 🔐 VÉRIFIER ET RÉUTILISER LE PAYMENTINTENT EXISTANT
        // =====================================================

        let annulationStripeConfirmee = false;
        let paymentIntentAnnuleId = null;

        if (commande.stripePaymentIntentId) {
          const ancienIntent = await lirePaymentIntentStripe(
            commande.stripePaymentIntentId,
            scenarioStripe(req),
          );

          // Vérifier l'identité de la commande et du client
          if (
            ancienIntent.metadata?.uid !== req.uid ||
            ancienIntent.metadata?.commandeId !== commandeRef.id ||
            ancienIntent.currency !== "eur"
          ) {
            return res.status(409).json({
              error: "PAYMENT_INTENT_INCOHERENT",
              message:
                "Le paiement associé à cette commande doit être vérifié.",
            });
          }

          // Un paiement réussi ne doit jamais être remplacé
          // Vérifier le lien entre le PaymentIntent et la tentative Firestore
          const tentativePaiement = commande.paymentCreationAttempt || null;
          const attemptIdStripe = String(
            ancienIntent.metadata?.attemptId || "",
          );
          const attemptIdFirestore = String(tentativePaiement?.attemptId || "");

          if (attemptIdStripe) {
            const statutTentative = String(tentativePaiement?.status || "");
            const repriseApresAnnulationConfirmee =
              ancienIntent.status === "canceled" &&
              statutTentative === "canceled";
            if (
              !tentativePaiement ||
              attemptIdFirestore !== attemptIdStripe ||
              String(tentativePaiement.paymentIntentId || "") !==
                ancienIntent.id ||
              (statutTentative !== "created" &&
                !repriseApresAnnulationConfirmee) ||
              Number(tentativePaiement.amountCents) !== ancienIntent.amount ||
              commande.paymentCreationLock
            ) {
              return res.status(409).json({
                error: "PAYMENT_INTENT_TENTATIVE_INCOHERENTE",
                message:
                  "Le paiement précédent doit être vérifié avant de recommencer.",
              });
            }
          } else if (tentativePaiement || commande.paymentCreationLock) {
            // Refuser un ancien PaymentIntent mélangé avec le nouveau système
            return res.status(409).json({
              error: "PAYMENT_INTENT_TENTATIVE_INCOHERENTE",
              message:
                "Le paiement précédent doit être vérifié avant de recommencer.",
            });
          }
          if (ancienIntent.status === "succeeded") {
            return res.status(409).json({
              error: "COMMANDE_DEJA_PAYEE",
              message: "Cette commande a déjà été payée.",
              paymentIntentId: ancienIntent.id,
            });
          }

          // Un paiement en cours ne doit jamais être remplacé
          if (ancienIntent.status === "processing") {
            return res.status(409).json({
              error: "PAIEMENT_EN_COURS",
              message: "Votre paiement est en cours de traitement.",
            });
          }

          // Vérifier que le PaymentIntent correspond aussi au code promo demandé.
          const ancienCodePromo = String(
            tentativePaiement?.codePromo ?? commande.codePromo ?? "",
          )
            .trim()
            .toUpperCase();

          const ancienneReduction = Number(
            tentativePaiement?.reductionAppliquee ??
              commande.reductionAppliquee ??
              0,
          );

          const memeCodePromo =
            ancienCodePromo === codePromoNormalise &&
            ancienneReduction === reductionPromo;

          let parametresPaiementIdentiques =
            ancienIntent.amount === recalcul.montantCents && memeCodePromo;

          if (parametresPaiementIdentiques && recalcul.flash) {
            const reservationExistante = await db
              .collection("flash_sale_reservations")
              .doc(attemptIdFirestore)
              .get();
            const attenduReservation = {
              uid: req.uid,
              commandeId: commandeRef.id,
              attemptId: attemptIdFirestore,
              paymentIntentId: ancienIntent.id,
              montantCents: recalcul.montantCents,
            };
            if (
              Object.prototype.hasOwnProperty.call(recalcul.flash, "groupes")
            ) {
              attenduReservation.groupes = recalcul.flash.groupes;
            } else {
              attenduReservation.campaignId = recalcul.flash.campaignId;
              attenduReservation.lignes = recalcul.flash.lignes;
            }
            const compatible = reservationCompatibleAvecPaiement(
              reservationExistante.exists ? reservationExistante.data() : null,
              attenduReservation,
            );
            if (!compatible) {
              parametresPaiementIdentiques = false;
            }
          } else if (recalcul.flash && !attemptIdStripe) {
            return res.status(409).json({
              error: "RESERVATION_FLASH_ABSENTE",
              message:
                "Le paiement flash précédent n’a pas de réservation de quota.",
            });
          }

          // Un PaymentIntent annulé peut toujours être remplacé.
          if (ancienIntent.status === "canceled") {
            annulationStripeConfirmee = true;
            paymentIntentAnnuleId = ancienIntent.id;
          } else if (!parametresPaiementIdentiques) {
            // Annulation uniquement si aucun moyen de paiement n'est associé
            // et que Stripe attend encore un moyen de paiement.
            if (
              ancienIntent.status === "requires_payment_method" &&
              !ancienIntent.payment_method
            ) {
              console.log("Ancien PaymentIntent à remplacer :", {
                paymentIntentId: ancienIntent.id,
                ancienMontant: ancienIntent.amount,
                nouveauMontant: recalcul.montantCents,
                ancienCodePromo,
                nouveauCodePromo: codePromoNormalise,
              });

              const intentAnnule = await annulerPaymentIntentStripe(
                ancienIntent.id,
              );

              if (intentAnnule.status !== "canceled") {
                return res.status(409).json({
                  error: "ANNULATION_PAIEMENT_NON_CONFIRMEE",
                  message:
                    "L’annulation du paiement précédent n’a pas été confirmée par Stripe.",
                });
              }

              annulationStripeConfirmee = true;
              paymentIntentAnnuleId = intentAnnule.id;
              console.log(
                "Ancien PaymentIntent annulé et confirmé :",
                intentAnnule.id,
              );
            } else {
              return res.status(409).json({
                error: "PAYMENT_INTENT_MODIFIE",
                message:
                  "Le paiement précédent doit être vérifié avant de modifier le montant ou le code promotionnel.",
              });
            }
          } else {
            // Même montant et même code promo : réutilisation autorisée.
            if (
              [
                "requires_payment_method",
                "requires_confirmation",
                "requires_action",
              ].includes(ancienIntent.status)
            ) {
              console.log("Réutilisation du PaymentIntent existant :", {
                commandeId: commandeRef.id,
                paymentIntentId: ancienIntent.id,
                status: ancienIntent.status,
              });

              return res.json({
                clientSecret: ancienIntent.client_secret,
                paymentIntentId: ancienIntent.id,
                montantRecalcule: recalcul.montantCents,
              });
            }

            return res.status(409).json({
              error: "PAYMENT_INTENT_NON_REUTILISABLE",
              message:
                "Le paiement précédent doit être vérifié avant de recommencer.",
            });
          }
        }

        try {
          const indisponibles = await trouverProduitsIndisponibles(
            db,
            commande.articles,
            PRODUCT_BY_ID,
          );
          if (indisponibles.length > 0) {
            return res
              .status(409)
              .json(reponseProduitIndisponible(indisponibles));
          }
        } catch (error) {
          console.error(
            "[DISPONIBILITE] Vérification avant création impossible:",
            error,
          );
          return res.status(503).json({
            error: "DISPONIBILITE_INDISPONIBLE",
            message:
              "La disponibilité des produits n’a pas pu être vérifiée. Aucun paiement n’a été lancé.",
          });
        }

        const attemptId = crypto.randomUUID();
        const idempotencyKey = `missodora-${attemptId}`;

        console.log("🔐 Réservation du paiement:", {
          uid: req.uid,
          commandeId: commandeRef.id,
          attemptId,
          montantCents: recalcul.montantCents,
        });

        // 1. Réserver la commande AVANT tout appel à Stripe.
        const reservation = await db.runTransaction(async (transaction) => {
          const currentSnap = await transaction.get(commandeRef);
          const generationActiveSnap = await transaction.get(
            db.collection("generations_actives").doc(req.uid),
          );

          if (!currentSnap.exists) {
            return {
              ok: false,
              status: 404,
              error: "COMMANDE_INTROUVABLE",
              message: "Cette commande est introuvable.",
            };
          }

          const current = currentSnap.data();
          const generationActive = generationActiveSnap.exists
            ? generationActiveSnap.data()
            : null;
          const generationAttendue = String(req.missodoraGeneration || "");
          const incarnationAttendue = String(req.missodoraIncarnation || "");

          if (
            !generationActive ||
            generationActive.etat !== "active" ||
            generationActive.claimEcrit !== true ||
            !/^[a-f0-9]{64}$/.test(generationAttendue) ||
            !/^[a-f0-9]{64}$/.test(incarnationAttendue) ||
            String(generationActive.generation || "") !== generationAttendue ||
            String(generationActive.incarnation || "") !==
              incarnationAttendue ||
            String(current.generationCompte || "") !== generationAttendue
          ) {
            return {
              ok: false,
              status: 409,
              error: "GENERATION_COMMANDE_INCOHERENTE",
              message:
                "Cette commande appartient à une autre génération de compte.",
            };
          }

          if (String(current.userId || "") !== req.uid) {
            return {
              ok: false,
              status: 403,
              error: "COMMANDE_NON_AUTORISEE",
              message: "Cette commande ne vous appartient pas.",
            };
          }

          if (!estStatutPayable(current.statut)) {
            return {
              ok: false,
              status: 409,
              error: "COMMANDE_NON_PAYABLE",
              message: "Cette commande ne peut plus être payée.",
            };
          }

          // Vérifier qu'aucun autre paiement n'a été réservé.
          const lock = current.paymentCreationLock || {};
          const expiration = lock.expiresAt;

          let expirationMs = 0;

          if (expiration && typeof expiration.toMillis === "function") {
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
              error: "PAIEMENT_DEJA_EN_PREPARATION",
              message: "Un paiement est déjà en cours de préparation.",
            };
          }

          const previousAttempt = current.paymentCreationAttempt || {};
          const previousStatus = String(previousAttempt.status || "");

          // Ne jamais relancer aveuglément une tentative incertaine.
          if (["creating", "uncertain", "succeeded"].includes(previousStatus)) {
            return {
              ok: false,
              status: 409,
              error: "TENTATIVE_PAIEMENT_A_VERIFIER",
              message:
                "Une tentative de paiement précédente doit être vérifiée.",
            };
          }

          // Une tentative créée ne peut être remplacée que si son ancien
          // PaymentIntent a été vérifié et annulé par le contrôle précédent.
          if (
            previousStatus === "created" &&
            (!current.stripePaymentIntentId ||
              String(current.stripePaymentIntentId) !==
                String(commande.stripePaymentIntentId || ""))
          ) {
            return {
              ok: false,
              status: 409,
              error: "ANCIEN_PAIEMENT_A_VERIFIER",
              message: "Le paiement précédent doit être vérifié.",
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
              error: "COMMANDE_MODIFIEE",
              message:
                "La commande a changé. Veuillez actualiser avant de payer.",
            };
          }

          // Vérifier que le PaymentIntent n'a pas changé entre-temps.
          if (
            String(current.stripePaymentIntentId || "") !==
            String(commande.stripePaymentIntentId || "")
          ) {
            return {
              ok: false,
              status: 409,
              error: "PAIEMENT_MODIFIE",
              message:
                "Le paiement de cette commande a changé. Veuillez réessayer.",
            };
          }

          const remplacementApresAnnulation =
            annulationStripeConfirmee === true &&
            paymentIntentAnnuleId &&
            String(current.stripePaymentIntentId || "") ===
              String(paymentIntentAnnuleId) &&
            String(previousAttempt.paymentIntentId || "") ===
              String(paymentIntentAnnuleId) &&
            String(previousAttempt.attemptId || "") &&
            ["canceled", "created"].includes(previousStatus)
              ? {
                  ancienPaymentIntentId: String(paymentIntentAnnuleId),
                  ancienAttemptId: String(previousAttempt.attemptId),
                }
              : null;

          if (
            annulationStripeConfirmee === true &&
            !remplacementApresAnnulation
          ) {
            return {
              ok: false,
              status: 409,
              error: "ANCIEN_PAIEMENT_A_VERIFIER",
              message: "Le paiement précédent doit être vérifié.",
            };
          }

          try {
            const indisponiblesTransaction =
              await trouverProduitsIndisponiblesTransaction(
                transaction,
                db,
                current.articles,
                PRODUCT_BY_ID,
              );
            if (indisponiblesTransaction.length > 0) {
              return {
                ok: false,
                status: 409,
                ...reponseProduitIndisponible(indisponiblesTransaction),
              };
            }
          } catch (error) {
            console.error(
              "[DISPONIBILITE] Lecture transaction impossible:",
              error,
            );
            return {
              ok: false,
              status: 503,
              error: "DISPONIBILITE_INDISPONIBLE",
              message:
                "La disponibilité des produits n’a pas pu être vérifiée. Aucun paiement n’a été lancé.",
            };
          }

          // Vérifier et réserver le code promo dans la même transaction
          // que la commande, afin d'empêcher toute utilisation concurrente.

          const ancienCodePromoTransaction = String(
            previousAttempt.codePromo ?? current.codePromo ?? "",
          )
            .trim()
            .toUpperCase();

          const ancienPromoRef = ancienCodePromoTransaction
            ? db.collection("promo_codes").doc(ancienCodePromoTransaction)
            : null;

          const nouveauPromoRef = codePromoNormalise
            ? db.collection("promo_codes").doc(codePromoNormalise)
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

          const planLecture = await lireReservationFlash({
            transaction,
            db,
            recalcul,
            previousAttempt,
            attemptId,
            annulationConfirmee: annulationStripeConfirmee,
            paymentIntentAnnuleId,
            uid: req.uid,
            commandeId: commandeRef.id,
            maintenantMs: Date.now(),
          });
          if (!planLecture.ok) {
            return {
              ok: false,
              status: planLecture.status || 409,
              error: planLecture.error,
              message: planLecture.message,
            };
          }

          // Vérifier le nouveau code demandé.
          if (codePromoNormalise) {
            if (!nouvellePromoSnap || !nouvellePromoSnap.exists) {
              return {
                ok: false,
                status: 400,
                error: "CODE_PROMO_INVALIDE",
                message: "Ce code promo est invalide.",
              };
            }

            const promoCourante = nouvellePromoSnap.data();

            if (
              promoCourante.isActive !== true ||
              promoCourante.status === "used" ||
              promoCourante.status === "disabled" ||
              promoCourante.usedAt ||
              promoCourante.usedByUid
            ) {
              return {
                ok: false,
                status: 409,
                error: "CODE_PROMO_INDISPONIBLE",
                message: "Ce code promo n’est plus disponible.",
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
                  error: "CODE_PROMO_EXPIRE",
                  message: "Ce code promo est expiré.",
                };
              }
            }

            if (Number(promoCourante.reduction) !== reductionPromo) {
              return {
                ok: false,
                status: 409,
                error: "REDUCTION_PROMO_MODIFIEE",
                message:
                  "La réduction de ce code a changé. Veuillez réessayer.",
              };
            }

            const promoDejaReserve =
              promoCourante.status === "reserved" ||
              !!promoCourante.reservedByUid ||
              !!promoCourante.reservedCommandeId ||
              !!promoCourante.reservedAttemptId ||
              !!promoCourante.reservedPaymentIntentId;

            const reprisePromoAnnulee =
              previousStatus === "canceled" &&
              annulationStripeConfirmee === true;
            const reservationPrecedenteCorrespond =
              (previousStatus === "created" || reprisePromoAnnulee) &&
              String(promoCourante.reservedByUid || "") === req.uid &&
              String(promoCourante.reservedCommandeId || "") ===
                commandeRef.id &&
              String(promoCourante.reservedAttemptId || "") ===
                String(previousAttempt.attemptId || "");

            if (promoDejaReserve && !reservationPrecedenteCorrespond) {
              return {
                ok: false,
                status: 409,
                error: "CODE_PROMO_DEJA_RESERVE",
                message:
                  "Ce code promo est déjà réservé par un autre paiement.",
              };
            }
          }

          // Libérer l'ancien code uniquement si sa réservation appartient
          // bien à cette commande et à la tentative précédemment annulée.
          const anciennePromo = anciennePromoSnap?.exists
            ? anciennePromoSnap.data()
            : null;

          const ancienneReservationCorrespond =
            (previousStatus === "created" ||
              (previousStatus === "canceled" &&
                annulationStripeConfirmee === true)) &&
            anciennePromo &&
            anciennePromo.status === "reserved" &&
            String(anciennePromo.reservedByUid || "") === req.uid &&
            String(anciennePromo.reservedCommandeId || "") === commandeRef.id &&
            String(anciennePromo.reservedAttemptId || "") ===
              String(previousAttempt.attemptId || "");

          if (
            ancienPromoRef &&
            ancienCodePromoTransaction !== codePromoNormalise &&
            ancienneReservationCorrespond
          ) {
            transaction.update(ancienPromoRef, {
              status: "active",
              isActive: true,
              reservedByUid: null,
              reservedCommandeId: null,
              reservedAttemptId: null,
              reservedPaymentIntentId: null,
              reservedAt: null,
              updatedAt: new Date(),
            });
          }

          // Réserver le nouveau code pour cette tentative.
          if (codePromoNormalise) {
            transaction.update(nouveauPromoRef, {
              status: "reserved",
              reservedByUid: req.uid,
              reservedCommandeId: commandeRef.id,
              reservedAttemptId: attemptId,
              reservedPaymentIntentId: null,
              reservedAt: new Date(),
              updatedAt: new Date(),
            });
          }

          const maintenant = new Date();

          ecrireReservationFlash({
            transaction,
            db,
            planLecture,
            maintenant,
            paymentIntentAnnuleId,
            uid: req.uid,
            commandeId: commandeRef.id,
            attemptId,
            montantCents: recalcul.montantCents,
          });

          const tentativeCreation = {
            attemptId,
            idempotencyKey,
            amountCents: recalcul.montantCents,
            codePromo: codePromoNormalise || null,
            reductionAppliquee: reductionPromo,
            status: "creating",
            generation: generationAttendue,
            incarnation: incarnationAttendue,
            createdAt: maintenant,
            updatedAt: maintenant,
            ...planLecture.champsTentative,
          };

          const miseAJourReservation = {
            paymentCreationAttempt: tentativeCreation,
            paymentCreationLock: {
              attemptId,
              createdAt: maintenant,
              expiresAt: new Date(Date.now() + 2 * 60 * 1000),
            },
            montantRecalcule: recalcul.montantCents,
            detailFacturation: recalcul.detail,
            codePromo: codePromoNormalise || null,
            reductionAppliquee: reductionPromo,
            updatedAt: maintenant,
          };

          if (remplacementApresAnnulation) {
            miseAJourReservation.previousStripePaymentIntentId =
              remplacementApresAnnulation.ancienPaymentIntentId;
            miseAJourReservation.previousPaymentAttemptId =
              remplacementApresAnnulation.ancienAttemptId;
          }

          transaction.update(commandeRef, miseAJourReservation);

          return { ok: true, remplacementApresAnnulation };
        });

        if (!reservation.ok) {
          return res.status(reservation.status).json({
            error: reservation.error,
            message: reservation.message,
            paymentIntentCreated: false,
          });
        }

        // 2. La réservation est enregistrée : on peut appeler Stripe.
        let paymentIntent;
        const scenarioPaiement = scenarioStripe(req);

        try {
          paymentIntent = await creerPaymentIntentStripe(
            {
              amount: recalcul.montantCents,
              currency: "eur",
              automatic_payment_methods: { enabled: true },
              metadata: {
                uid: req.uid,
                commandeId: commandeRef.id,
                attemptId,
                generation: req.missodoraGeneration,
                incarnation: req.missodoraIncarnation,
                integration_check: "accept_a_payment",
              },
            },
            idempotencyKey,
            scenarioPaiement,
          );
        } catch (stripeError) {
          // Une réservation n'est libérée que si Stripe prouve qu'aucun
          // PaymentIntent n'existe pas. Tout résultat ambigu reste réservé.
          const absenceProuvee =
            creationStripeDefinitivementAbsente(stripeError);
          try {
            await db.runTransaction((transaction) =>
              transactionEchecCreationStripe({
                transaction,
                db,
                commandeRef,
                attemptId,
                uid: req.uid,
                stripeError,
                absenceProuvee,
              }),
            );
          } catch (firestoreError) {
            console.error(
              "Impossible de qualifier la tentative après erreur Stripe:",
              firestoreError.message,
            );
          }

          throw stripeError;
        }

        if (stripeSimule && scenarioPaiement === "pause-avant-finalisation") {
          const debutAttente = Date.now();
          while (Date.now() - debutAttente < 8000) {
            const reservationEnAttente = await db
              .collection("flash_sale_reservations")
              .doc(attemptId)
              .get();
            if (
              reservationEnAttente.exists &&
              reservationEnAttente.data().status === "consumed"
            ) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }

        // 3. Enregistrer le PaymentIntent sans écraser un webhook
        // qui aurait déjà confirmé le paiement.
        let finalisation;
        try {
          finalisation = await db.runTransaction((transaction) =>
            transactionFinaliserCreationPaymentIntent({
              transaction,
              db,
              commandeRef,
              attemptId,
              paymentIntent,
              uid: req.uid,
              generation: req.missodoraGeneration,
              incarnation: req.missodoraIncarnation,
              codePromoNormalise,
              montantCents: recalcul.montantCents,
              detailFacturation: recalcul.detail,
              reductionPromo,
              remplacementApresAnnulation:
                reservation.remplacementApresAnnulation || null,
            }),
          );

          if (!finalisation.ok) {
            console.error(
              "PaymentIntent créé mais enregistrement Firestore non confirmé:",
              paymentIntent.id,
              attemptId,
            );

            return res.status(409).json({
              error: "PAYMENT_INTENT_CREATED_BUT_NOT_SAVED",
              message:
                "Le paiement doit être vérifié avant toute nouvelle tentative.",
            });
          }
        } catch (error) {
          if (error?.code === "PROMO_RESERVATION_INCONSISTENT") {
            try {
              const intentAnnule = await annulerPaymentIntentStripe(
                paymentIntent.id,
              );
              if (intentAnnule.status !== "canceled") {
                console.error(
                  "Annulation du PaymentIntent non confirmée :",
                  intentAnnule.id,
                  intentAnnule.status,
                );
                return res.status(409).json({
                  error: "ANNULATION_PAYMENT_INTENT_NON_CONFIRMEE",
                  message:
                    "Le paiement est bloqué et doit être vérifié avant toute nouvelle tentative.",
                });
              }
              console.log(
                "PaymentIntent annulé après anomalie de réservation promo :",
                intentAnnule.id,
              );
            } catch (erreurAnnulation) {
              console.error(
                "Impossible de confirmer l’annulation après anomalie promo :",
                erreurAnnulation,
              );
              return res.status(409).json({
                error: "ANNULATION_PAYMENT_INTENT_NON_CONFIRMEE",
                message:
                  "Le paiement est bloqué et doit être vérifié avant toute nouvelle tentative.",
              });
            }
            return res.status(409).json({
              error: "PROMO_RESERVATION_NON_CONFIRMEE",
              message:
                "La réservation du code promo a échoué. Aucun paiement ne peut continuer.",
            });
          }
          console.error("❌ Erreur création PaymentIntent:", error);
          return res
            .status(500)
            .json({ error: "Impossible de créer le paiement" });
        }

        console.log("✅ PaymentIntent enregistré:", {
          commandeId: commandeRef.id,
          paymentIntentId: paymentIntent.id,
          attemptId,
          status: finalisation.alreadyPaid ? "succeeded" : "created",
        });

        return res.json({
          clientSecret: paymentIntent.client_secret,
          paymentIntentId: paymentIntent.id,
          montantRecalcule: recalcul.montantCents,
          alreadyPaid: Boolean(finalisation.alreadyPaid),
        });
      }
    } catch (error) {
      console.error("❌ Erreur création PaymentIntent:", error);

      return res.status(500).json({
        error: "Impossible de créer le paiement",
      });
    }
  },
);

// =====================================================
app.post(
  "/recover-payment-intent",
  requireUser,
  requireGenerationActive,
  async (req, res) => {
    let commandeRef = null;
    let recoveryToken = null;

    const libererVerrou = async () => {
      if (!commandeRef || !recoveryToken || !db) return;

      try {
        await db.runTransaction(async (transaction) => {
          const snap = await transaction.get(commandeRef);
          if (!snap.exists) return;

          const lock = snap.data().paymentRecoveryLock || {};
          if (lock.token === recoveryToken) {
            transaction.update(commandeRef, {
              paymentRecoveryLock: FieldValue.delete(),
              updatedAt: new Date(),
            });
          }
        });
      } catch (error) {
        console.error(
          "[PAYMENT RECOVERY] Libération verrou impossible:",
          error,
        );
      }
    };

    try {
      if (!stripe || !db) {
        return res.status(503).json({ error: "SERVICE_PAIEMENT_INDISPONIBLE" });
      }

      const commandeId = String(req.body?.commandeId || "").trim();

      if (!commandeId) {
        return res
          .status(400)
          .json({ error: "PARAMETRES_RECUPERATION_INVALIDES" });
      }

      const userDoc = await db.collection("users").doc(req.uid).get();
      if (!userDoc.exists) {
        return res.status(403).json({ error: "UTILISATEUR_INCONNU" });
      }

      const userData = userDoc.data();
      const email = String(userData.email || "")
        .trim()
        .toLowerCase();
      const verifiedEmail = String(userData.verifiedContactEmail || "")
        .trim()
        .toLowerCase();
      const emailVerified =
        userData.emailContactVerified === true &&
        email !== "" &&
        email === verifiedEmail;

      if (!emailVerified) {
        return res.status(403).json({ error: "EMAIL_NOT_VERIFIED" });
      }

      commandeRef = db.collection("commandes").doc(commandeId);
      let commandeSnap = await commandeRef.get();

      if (!commandeSnap.exists) {
        const query = await db
          .collection("commandes")
          .where("guestOrderId", "==", commandeId)
          .where("userId", "==", req.uid)
          .limit(1)
          .get();

        if (!query.empty) {
          commandeSnap = query.docs[0];
          commandeRef = commandeSnap.ref;
        }
      }

      if (!commandeSnap.exists) {
        return res.status(404).json({ error: "COMMANDE_INTROUVABLE" });
      }

      const commande = commandeSnap.data();

      if (String(commande.userId || "") !== req.uid) {
        return res.status(403).json({ error: "COMMANDE_NON_AUTORISEE" });
      }

      if (!estStatutPayable(commande.statut)) {
        return res.status(409).json({ error: "COMMANDE_NON_PAYABLE" });
      }

      const attempt = commande.paymentCreationAttempt || {};
      const generationAttendue = String(req.missodoraGeneration || "");
      const incarnationAttendue = String(req.missodoraIncarnation || "");
      if (
        !/^[a-f0-9]{64}$/.test(generationAttendue) ||
        !/^[a-f0-9]{64}$/.test(incarnationAttendue) ||
        String(commande.generationCompte || "") !== generationAttendue ||
        String(attempt.generation || "") !== generationAttendue ||
        String(attempt.incarnation || "") !== incarnationAttendue
      ) {
        return res
          .status(409)
          .json({ error: "GENERATION_TENTATIVE_PAIEMENT_INCOHERENTE" });
      }

      const attemptId = String(attempt.attemptId || "").trim();
      if (!attemptId) {
        return res
          .status(409)
          .json({ error: "TENTATIVE_PAIEMENT_INTROUVABLE" });
      }

      if (!["uncertain", "created"].includes(String(attempt.status || ""))) {
        return res.status(409).json({
          error: "STATUT_TENTATIVE_NON_RECUPERABLE",
          status: attempt.status || null,
        });
      }

      const montantCents = Number(attempt.amountCents);
      const idempotencyKey = String(attempt.idempotencyKey || "").trim();
      const idEnregistre = String(attempt.paymentIntentId || "").trim();
      const idCommande = String(commande.stripePaymentIntentId || "").trim();

      if (!Number.isSafeInteger(montantCents) || montantCents <= 0) {
        return res.status(409).json({ error: "MONTANT_TENTATIVE_INVALIDE" });
      }

      if (idEnregistre && idCommande && idEnregistre !== idCommande) {
        return res.status(409).json({ error: "PAYMENT_INTENT_IDS_DIVERGENTS" });
      }

      const paymentIntentId = idEnregistre || idCommande;

      if (attempt.status === "created" && !paymentIntentId) {
        return res.status(409).json({ error: "RECUPERATION_MANUELLE_REQUISE" });
      }

      if (!paymentIntentId) {
        const createdAt = attempt.createdAt?.toDate
          ? attempt.createdAt.toDate()
          : new Date(attempt.createdAt);

        const ageMs = Date.now() - createdAt.getTime();

        if (
          !idempotencyKey ||
          !Number.isFinite(ageMs) ||
          ageMs < 0 ||
          ageMs >= 23 * 60 * 60 * 1000
        ) {
          return res.status(409).json({
            error: "RECUPERATION_MANUELLE_REQUISE",
          });
        }
      }

      recoveryToken = crypto.randomUUID();

      const verrouAcquis = await db.runTransaction(async (transaction) => {
        const snap = await transaction.get(commandeRef);
        const generationActiveSnap = await transaction.get(
          db.collection("generations_actives").doc(req.uid),
        );
        if (!snap.exists) return false;

        const latest = snap.data();
        const latestAttempt = latest.paymentCreationAttempt || {};
        const generationActive = generationActiveSnap.exists
          ? generationActiveSnap.data()
          : null;

        if (
          !generationActive ||
          generationActive.etat !== "active" ||
          generationActive.claimEcrit !== true ||
          String(generationActive.generation || "") !== generationAttendue ||
          String(generationActive.incarnation || "") !== incarnationAttendue ||
          String(latest.generationCompte || "") !== generationAttendue ||
          String(latestAttempt.generation || "") !== generationAttendue ||
          String(latestAttempt.incarnation || "") !== incarnationAttendue ||
          String(latest.userId || "") !== req.uid ||
          latestAttempt.attemptId !== attemptId ||
          !["uncertain", "created"].includes(
            String(latestAttempt.status || ""),
          ) ||
          Number(latestAttempt.amountCents) !== montantCents ||
          String(latestAttempt.idempotencyKey || "").trim() !==
            idempotencyKey ||
          (latestAttempt.status === "created" &&
            (String(latestAttempt.paymentIntentId || "") !== paymentIntentId ||
              String(latest.stripePaymentIntentId || "") !== paymentIntentId))
        ) {
          return false;
        }

        const lock = latest.paymentRecoveryLock || {};
        const expiration = lock.expiresAt?.toDate
          ? lock.expiresAt.toDate().getTime()
          : new Date(lock.expiresAt || 0).getTime();

        if (
          lock.token &&
          Number.isFinite(expiration) &&
          expiration > Date.now()
        ) {
          return false;
        }

        transaction.update(commandeRef, {
          paymentRecoveryLock: {
            token: recoveryToken,
            attemptId,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
          },
          updatedAt: new Date(),
        });

        return true;
      });

      if (!verrouAcquis) {
        recoveryToken = null;
        return res
          .status(409)
          .json({ error: "RECUPERATION_DEJA_EN_COURS_OU_TENTATIVE_MODIFIEE" });
      }

      const scenario = scenarioStripe(req);
      let paymentIntent;

      if (paymentIntentId) {
        paymentIntent = await lirePaymentIntentStripe(
          paymentIntentId,
          scenario,
        );
      } else {
        paymentIntent = await creerPaymentIntentStripe(
          {
            amount: montantCents,
            currency: "eur",
            automatic_payment_methods: { enabled: true },
            metadata: {
              uid: req.uid,
              commandeId: commandeRef.id,
              attemptId,
              generation: generationAttendue,
              incarnation: incarnationAttendue,
              integration_check: "accept_a_payment",
            },
          },
          idempotencyKey,
          scenario,
        );
      }

      if (
        !paymentIntent ||
        !paymentIntent.id ||
        Number(paymentIntent.amount) !== montantCents ||
        String(paymentIntent.currency || "").toLowerCase() !== "eur" ||
        String(paymentIntent.metadata?.uid || "") !== req.uid ||
        String(paymentIntent.metadata?.commandeId || "") !== commandeRef.id ||
        String(paymentIntent.metadata?.attemptId || "") !== attemptId ||
        String(paymentIntent.metadata?.generation || "") !==
          generationAttendue ||
        String(paymentIntent.metadata?.incarnation || "") !==
          incarnationAttendue ||
        (paymentIntentId && paymentIntent.id !== paymentIntentId)
      ) {
        return res
          .status(409)
          .json({ error: "PAYMENT_INTENT_INCOHERENT_RECUPERATION_BLOQUEE" });
      }

      const statutStripe = String(paymentIntent.status || "");

      if (statutStripe === "canceled") {
        return res.status(409).json({
          error: "PAYMENT_INTENT_ANNULE_VERIFICATION_REQUISE",
          status: statutStripe,
        });
      }

      const statutsAvecSecret = [
        "requires_payment_method",
        "requires_confirmation",
        "requires_action",
      ];

      if (
        !statutsAvecSecret.includes(statutStripe) &&
        statutStripe !== "processing" &&
        statutStripe !== "succeeded"
      ) {
        return res.status(409).json({
          error: "STATUT_STRIPE_NON_RECUPERABLE",
          status: statutStripe,
        });
      }

      if (
        statutsAvecSecret.includes(statutStripe) &&
        typeof paymentIntent.client_secret !== "string"
      ) {
        return res.status(409).json({ error: "CLIENT_SECRET_ABSENT" });
      }

      let finalisation;
      try {
        finalisation = await db.runTransaction(async (transaction) => {
          const snap = await transaction.get(commandeRef);
          const generationActiveSnap = await transaction.get(
            db.collection("generations_actives").doc(req.uid),
          );
          if (!snap.exists) return { ok: false, code: "COMMANDE_INTROUVABLE" };

          const latest = snap.data();
          const generationActive = generationActiveSnap.exists
            ? generationActiveSnap.data()
            : null;
          if (
            !generationActive ||
            generationActive.etat !== "active" ||
            generationActive.claimEcrit !== true ||
            String(generationActive.generation || "") !== generationAttendue ||
            String(generationActive.incarnation || "") !==
              incarnationAttendue ||
            String(latest.generationCompte || "") !== generationAttendue
          ) {
            return { ok: false, code: "GENERATION_ACTIVE_MODIFIEE" };
          }
          const lock = latest.paymentRecoveryLock || {};

          if (lock.token !== recoveryToken || lock.attemptId !== attemptId) {
            return { ok: false, code: "VERROU_RECUPERATION_PERDU" };
          }

          const latestAttempt = latest.paymentCreationAttempt || {};

          if (
            latestAttempt.attemptId !== attemptId ||
            String(latestAttempt.generation || "") !== generationAttendue ||
            String(latestAttempt.incarnation || "") !== incarnationAttendue ||
            !["uncertain", "created", "succeeded"].includes(
              String(latestAttempt.status || ""),
            )
          ) {
            return {
              ok: false,
              code: "TENTATIVE_MODIFIEE_PENDANT_RECUPERATION",
            };
          }

          const resultat = await transactionFinaliserCreationPaymentIntent({
            transaction,
            db,
            commandeRef,
            attemptId,
            paymentIntent,
            uid: req.uid,
            generation: generationAttendue,
            incarnation: incarnationAttendue,
            codePromoNormalise: attempt.codePromo || null,
            montantCents,
            detailFacturation: latest.detailFacturation,
            reductionPromo: attempt.reductionAppliquee || 0,
            autoriserTentativeCreated: true,
          });

          transaction.update(commandeRef, {
            paymentRecoveryLock: FieldValue.delete(),
            updatedAt: new Date(),
          });

          return resultat;
        });
      } catch (error) {
        if (error?.code === "PROMO_RESERVATION_INCONSISTENT") {
          return res.status(409).json({
            error: "PROMO_RESERVATION_NON_CONFIRMEE",
            manualReview: true,
          });
        }
        console.error("[PAYMENT RECOVERY] Erreur:", error);
        return res.status(503).json({
          error: "RECUPERATION_PAIEMENT_INDISPONIBLE",
          manualReview: true,
        });
      }

      recoveryToken = null;

      if (!finalisation?.ok) {
        return res.status(409).json({
          error: finalisation?.code || "FINALISATION_RECUPERATION_REFUSEE",
          manualReview: true,
        });
      }

      if (finalisation.alreadyPaid || statutStripe === "succeeded") {
        return res.json({
          paymentIntentId: paymentIntent.id,
          montantRecalcule: montantCents,
          alreadyPaid: Boolean(finalisation.alreadyPaid),
          status: finalisation.alreadyPaid ? "alreadyPaid" : "processing",
          recovered: true,
        });
      }

      if (statutStripe === "processing") {
        return res.json({
          paymentIntentId: paymentIntent.id,
          montantRecalcule: montantCents,
          alreadyPaid: false,
          status: "processing",
          recovered: true,
        });
      }

      return res.json({
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        montantRecalcule: montantCents,
        alreadyPaid: false,
        status: "recovered",
        recovered: true,
      });
    } catch (error) {
      console.error("[PAYMENT RECOVERY] Erreur:", error);
      return res.status(503).json({
        error: "RECUPERATION_PAIEMENT_INDISPONIBLE",
        manualReview: true,
      });
    } finally {
      await libererVerrou();
    }
  },
);

// 💳 TEST STRIPE
// =====================================================

app.get("/test-stripe", requireAdmin, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({
        status: "ERROR",
        error: "Stripe non configuré",
      });
    }

    const balance = await stripe.balance.retrieve();

    return res.json({
      status: "SUCCESS",
      message: "Connexion Stripe OK",
      balance,
    });
  } catch (error) {
    return res.status(500).json({
      status: "ERROR",
      error: error.message,
    });
  }
});

// =====================================================
// 👑 ESPACE ADMINISTRATEUR
// =====================================================

// 📋 LISTE DES UTILISATEURS
app.get("/admin/users", requireAdmin, async (req, res) => {
  try {
    // Vérifier Firestore avant de récupérer les utilisateurs
    if (!db) {
      return res.status(503).json({
        error: "Base de données Firestore indisponible",
      });
    }

    const pageToken = req.query.pageToken || undefined;

    const result = await adminAuth.listUsers(1000, pageToken);

    // Récupérer également les profils Firestore
    const users = await Promise.all(
      result.users.map(async (user) => {
        let profileData = {};

        try {
          const profileDoc = await db.collection("users").doc(user.uid).get();

          if (profileDoc.exists) {
            profileData = profileDoc.data();
          }
        } catch (profileError) {
          console.error(
            "Erreur lecture profil Firestore:",
            user.uid,
            profileError.message,
          );
        }

        const contactEmail = String(profileData.email || "")
          .trim()
          .toLowerCase();

        const verifiedContactEmail = String(
          profileData.verifiedContactEmail || "",
        )
          .trim()
          .toLowerCase();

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
            contactEmail !== "" &&
            contactEmail === verifiedContactEmail,

          contactEmail: profileData.email || null,
          verifiedContactEmail: profileData.verifiedContactEmail || null,
          emailContactVerifiedAt: profileData.emailContactVerifiedAt || null,

          creationTime: user.metadata.creationTime,
          lastSignInTime: user.metadata.lastSignInTime,
          isAdmin: user.customClaims?.admin === true,
        };
      }),
    );

    return res.json({
      success: true,
      users,
      nextPageToken: result.pageToken || null,
    });
  } catch (error) {
    console.error("Erreur liste utilisateurs:", error);

    return res.status(500).json({
      error: "Impossible de récupérer les utilisateurs",
    });
  }
});

// 🔒 BLOQUER UN COMPTE CLIENT
app.post("/admin/users/:uid/block", requireAdmin, async (req, res) => {
  try {
    const uid = req.params.uid;

    if (!uid || uid === req.adminUid) {
      return res.status(400).json({
        error: "Action impossible sur ce compte",
      });
    }

    const user = await adminAuth.getUser(uid);

    if (
      uid === "RjXNXKxqjUfOdzeR5rD1pvFYLkL2" ||
      user.customClaims?.admin === true
    ) {
      return res.status(403).json({
        error: "Action impossible sur un compte administrateur",
      });
    }

    await adminAuth.updateUser(uid, {
      disabled: true,
    });

    await adminAuth.revokeRefreshTokens(uid);
      await logAdminAction(db, {
      actorUid: req.adminUid,
      action: "block_user",
      targetId: uid,
      before: { disabled: user.disabled },
      after: { disabled: true },
    });

    console.log("🔒 Compte client bloqué:", uid);

    return res.json({
      success: true,
      message: "Compte bloqué avec succès",
      uid,
    });
  } catch (error) {
    console.error("Erreur blocage utilisateur:", error);

    return res.status(error.code === "auth/user-not-found" ? 404 : 500).json({
      error: "Impossible de bloquer ce compte",
    });
  }
});

// 🔓 DÉBLOQUER UN COMPTE CLIENT
app.post("/admin/users/:uid/unblock", requireAdmin, async (req, res) => {
  try {
    const uid = req.params.uid;

    if (!uid || uid === req.adminUid) {
      return res.status(400).json({
        error: "Action impossible sur ce compte",
      });
    }

    const user = await adminAuth.getUser(uid);

    if (
      uid === "RjXNXKxqjUfOdzeR5rD1pvFYLkL2" ||
      user.customClaims?.admin === true
    ) {
      return res.status(403).json({
        error: "Action impossible sur un compte administrateur",
      });
    }

    await adminAuth.updateUser(uid, {
      disabled: false,
    });
        await logAdminAction(db, {
      actorUid: req.adminUid,
      action: "unblock_user",
      targetId: uid,
      before: { disabled: user.disabled },
      after: { disabled: false },
    });

    console.log("🔓 Compte client débloqué:", uid);

    return res.json({
      success: true,
      message: "Compte débloqué avec succès",
      uid,
    });
  } catch (error) {
    console.error("Erreur déblocage utilisateur:", error);

    return res.status(error.code === "auth/user-not-found" ? 404 : 500).json({
      error: "Impossible de débloquer ce compte",
    });
  }
});

// =====================================================
// 📦 COMMANDES D'UN CLIENT (ADMIN)
// =====================================================

async function refuserCurseurEtranger(uid, id) {
  const curseurDoc = await db.collection("commandes").doc(id).get();
  if (curseurDoc.exists && !commandeDuClient(curseurDoc.data(), uid))
    return true;
  return false;
}

async function pageCommandesClientTriee(uid, curseur) {
  const orders = [];
  const dejaVus = new Set();
  let nextCursor = null;
  let phase = curseur.phase;

  const ajouter = (docSnap) => {
    if (dejaVus.has(docSnap.id)) return;
    const ligne = formaterCommandeClient(docSnap, uid);
    if (!ligne) return;
    dejaVus.add(docSnap.id);
    orders.push(ligne);
  };

  if (phase === "dated") {
    let requete = db
      .collection("commandes")
      .where("userId", "==", uid)
      .orderBy("createdAt", "desc")
      .orderBy(FieldPath.documentId(), "desc")
      .limit(TAILLE_PAGE_COMMANDES_CLIENT);
    if (curseur.id) {
      if (await refuserCurseurEtranger(uid, curseur.id)) return { erreur: 400 };
      if (curseur.createdAt && curseur.createdAt.kind === "opaque") {
        const curseurDoc = await db
          .collection("commandes")
          .doc(curseur.id)
          .get();
        if (!curseurDoc.exists) {
          const error = new Error("Curseur opaque sans document");
          error.secours = true;
          throw error;
        }
        requete = requete.startAfter(curseurDoc);
      } else {
        const position = valeurCurseurDate(curseur.createdAt);
        if (
          position === undefined &&
          !(curseur.createdAt && curseur.createdAt.kind === "null")
        ) {
          return { erreur: 400 };
        }
        requete = requete.startAfter(position, curseur.id);
      }
    }
    const snapshot = await requete.get();
    for (const docSnap of snapshot.docs) ajouter(docSnap);
    if (snapshot.size === TAILLE_PAGE_COMMANDES_CLIENT) {
      const dernier = snapshot.docs[snapshot.docs.length - 1];
      const createdAt = decrireDateCurseur(dernier.get("createdAt"));
      if (createdAt) {
        nextCursor = encoderCurseurCommandesClient({
          phase: "dated",
          id: dernier.id,
          createdAt,
        });
      }
    } else {
      phase = "undated";
    }
  }

  if (
    phase === "undated" &&
    !nextCursor &&
    orders.length < TAILLE_PAGE_COMMANDES_CLIENT
  ) {
    if (
      curseur.phase === "undated" &&
      (await refuserCurseurEtranger(uid, curseur.id))
    ) {
      return { erreur: 400 };
    }
    let dernierId = curseur.phase === "undated" ? curseur.id : null;
    let epuise = false;
    let balayages = 0;
    while (orders.length < TAILLE_PAGE_COMMANDES_CLIENT && balayages < 40) {
      balayages += 1;
      let requete = db
        .collection("commandes")
        .where("userId", "==", uid)
        .orderBy(FieldPath.documentId())
        .limit(TAILLE_PAGE_COMMANDES_CLIENT);
      if (dernierId) requete = requete.startAfter(dernierId);
      const snapshot = await requete.get();
      if (snapshot.empty) {
        epuise = true;
        break;
      }
      for (const docSnap of snapshot.docs) {
        dernierId = docSnap.id;
        if (champDatePresent(docSnap.data())) continue;
        ajouter(docSnap);
        if (orders.length >= TAILLE_PAGE_COMMANDES_CLIENT) break;
      }
      if (orders.length >= TAILLE_PAGE_COMMANDES_CLIENT) break;
      if (snapshot.size < TAILLE_PAGE_COMMANDES_CLIENT) {
        epuise = true;
        break;
      }
    }
    if (!epuise && dernierId) {
      nextCursor = encoderCurseurCommandesClient({
        phase: "undated",
        id: dernierId,
      });
    }
  }

  return { orders, nextCursor };
}

async function pageCommandesClientSecours(uid, curseur) {
  if (curseur.id && (await refuserCurseurEtranger(uid, curseur.id)))
    return { erreur: 400 };
  const documents = [];
  let dernierId = null;
  for (let balayage = 0; balayage < 200; balayage += 1) {
    let requete = db
      .collection("commandes")
      .where("userId", "==", uid)
      .orderBy(FieldPath.documentId())
      .limit(TAILLE_PAGE_COMMANDES_CLIENT);
    if (dernierId) requete = requete.startAfter(dernierId);
    const snapshot = await requete.get();
    if (snapshot.empty) break;
    documents.push(...snapshot.docs);
    dernierId = snapshot.docs[snapshot.docs.length - 1].id;
    if (snapshot.size < TAILLE_PAGE_COMMANDES_CLIENT) break;
    if (balayage === 199) {
      const error = new Error("Trop de commandes pour le parcours de secours");
      throw error;
    }
  }

  const avecDate = documents.filter((docSnap) =>
    champDatePresent(docSnap.data()),
  );
  const sansDate = documents.filter(
    (docSnap) => !champDatePresent(docSnap.data()),
  );
  avecDate.sort(comparerDatesCommandes);
  sansDate.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const tries = avecDate.concat(sansDate);

  let debut = 0;
  if (curseur.id) {
    const index = tries.findIndex((docSnap) => docSnap.id === curseur.id);
    if (index >= 0) {
      debut = index + 1;
    } else if (
      curseur.phase === "dated" &&
      curseur.createdAt &&
      curseur.createdAt.kind !== "opaque"
    ) {
      const fictif = {
        id: curseur.id,
        get(champ) {
          if (champ !== "createdAt") return undefined;
          return valeurCurseurDate(curseur.createdAt);
        },
      };
      debut = tries.findIndex(
        (docSnap) => comparerDatesCommandes(fictif, docSnap) < 0,
      );
      if (debut < 0) debut = tries.length;
    }
  }

  const page = tries.slice(debut, debut + TAILLE_PAGE_COMMANDES_CLIENT);
  const orders = [];
  const dejaVus = new Set();
  for (const docSnap of page) {
    if (dejaVus.has(docSnap.id)) continue;
    const ligne = formaterCommandeClient(docSnap, uid);
    if (!ligne) continue;
    dejaVus.add(ligne.id);
    orders.push(ligne);
  }
  let nextCursor = null;
  if (debut + page.length < tries.length && page.length > 0) {
    const dernier = page[page.length - 1];
    nextCursor = champDatePresent(dernier.data())
      ? encoderCurseurCommandesClient({
          phase: "dated",
          id: dernier.id,
          createdAt: decrireDateCurseur(dernier.get("createdAt")) || {
            kind: "opaque",
          },
        })
      : encoderCurseurCommandesClient({ phase: "undated", id: dernier.id });
  }
  return { orders, nextCursor };
}

app.get("/admin/users/:uid/orders", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const uid = identifiantClientAdmin(req.params.uid);
    if (!uid) {
      return res.status(400).json({ error: "Identifiant client invalide" });
    }

    const curseur = decoderCurseurCommandesClient(req.query.cursor);
    if (req.query.cursor && !curseur) {
      return res.status(400).json({ error: "Curseur de pagination invalide" });
    }

    let page;
    try {
      page = await pageCommandesClientTriee(uid, curseur);
    } catch (error) {
      if (requeteRefuseeFauteIndex(error)) throw error;
      console.error(
        "Tri des commandes client indisponible, parcours de secours:",
        error,
      );
      page = await pageCommandesClientSecours(uid, curseur);
    }
    if (page.erreur) {
      return res
        .status(page.erreur)
        .json({ error: "Curseur de pagination invalide" });
    }

    return res.json({
      success: true,
      userId: uid,
      orders: page.orders,
      count: page.orders.length,
      nextCursor: page.nextCursor,
    });
  } catch (error) {
    console.error("Erreur commandes client admin:", error);
    return res
      .status(500)
      .json({ error: "Impossible de récupérer les commandes du client" });
  }
});

// =====================================================
// 📦 LISTE DE TOUTES LES COMMANDES (ADMIN)
// =====================================================

app.get("/admin/orders", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(limitRaw, 1), 200)
      : 100;

    const statutFilter = String(req.query.statut || "")
      .trim()
      .toLowerCase();
    const searchFilter = String(req.query.search || "")
      .trim()
      .toLowerCase();

    let curseurDate = null;
    if (req.query.cursor) {
      try {
        const decode = Buffer.from(String(req.query.cursor), "base64url").toString("utf8");
        const d = new Date(decode);
        if (!Number.isNaN(d.getTime())) {
          curseurDate = d;
        }
      } catch (_) {
        return res.status(400).json({ error: "Curseur de pagination invalide" });
      }
      if (!curseurDate) {
        return res.status(400).json({ error: "Curseur de pagination invalide" });
      }
    }

    const fetchLimit = limit + 1;

    let q = db.collection("commandes");
    if (statutFilter) {
      q = q.where("statut", "==", statutFilter);
    }
    q = q.orderBy("createdAt", "desc");

    if (curseurDate) {
      q = q.startAfter(curseurDate);
    }

    const searchLimit = searchFilter ? Math.min(fetchLimit * 5, 500) : fetchLimit;
    q = q.limit(searchLimit);

    const snapshot = await q.get();

    const clientsParCommande = new Map();
    await Promise.all(
      snapshot.docs.map(async (docSnap) => {
        const data = docSnap.data();
        const client = await getCommandeClientInfo(data);
        clientsParCommande.set(docSnap.id, client);
      }),
    );

    let orders = snapshot.docs
      .map((docSnap) => {
        const data = docSnap.data();
        const client = clientsParCommande.get(docSnap.id) || {};
        return {
          id: docSnap.id,
          userId: data.userId || null,
          clientEmail: client.email || null,
          clientName: client.displayName || null,
          clientDisabled: client.disabled,
          statut: data.statut || "inconnu",
          total: Number(data.total || 0),
          montantRecalcule: Number(data.montantRecalcule || 0),
          reductionAppliquee: Number(data.reductionAppliquee || 0),
          codePromo: data.codePromo || null,
          articlesCount: Array.isArray(data.articles)
            ? data.articles.length
            : 0,
          articles: Array.isArray(data.articles) ? data.articles : [],
          adresseLivraison: data.adresseLivraison || null,
          stripePaymentStatus: data.stripePaymentStatus || null,
          datePaiement: toISO(data.datePaiement),
          createdAt: toISO(data.createdAt),
          updatedAt: toISO(data.updatedAt),
        };
      })
      .filter((o) => {
        if (!searchFilter) return true;
        return (
          (o.clientEmail || "").toLowerCase().includes(searchFilter) ||
          (o.clientName || "").toLowerCase().includes(searchFilter) ||
          o.id.toLowerCase().includes(searchFilter) ||
          (o.userId || "").toLowerCase().includes(searchFilter)
        );
      });

    let nextCursor = null;
    if (orders.length > limit) {
      orders = orders.slice(0, limit);
      const dernier = orders[orders.length - 1];
      if (dernier && dernier.createdAt) {
        nextCursor = Buffer.from(String(dernier.createdAt), "utf8").toString("base64url");
      }
    } else if (snapshot.docs.length === searchLimit && searchFilter) {
      const dernierDoc = snapshot.docs[snapshot.docs.length - 1];
      const dernierData = dernierDoc.data();
      const dernierDate = dernierData.createdAt;
      if (dernierDate && typeof dernierDate.toDate === "function") {
        nextCursor = Buffer.from(
          dernierDate.toDate().toISOString(),
          "utf8",
        ).toString("base64url");
      }
    }

    return res.json({
      success: true,
      orders,
      count: orders.length,
      nextCursor,
    });
  } catch (error) {
    console.error("Erreur liste commandes admin:", error);
    return res
      .status(500)
      .json({ error: "Impossible de récupérer les commandes" });
  }
});
// =====================================================
// 📦 DÉTAIL D'UNE COMMANDE (ADMIN)
// =====================================================

app.get("/admin/orders/:id", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const orderId = String(req.params.id || "").trim();
    if (!orderId) {
      return res.status(400).json({ error: "ID commande requis" });
    }

    const docSnap = await db.collection("commandes").doc(orderId).get();
    if (!docSnap.exists) {
      return res.status(404).json({ error: "Commande introuvable" });
    }

    const data = docSnap.data();

    const client = await getCommandeClientInfo(data);

    return res.json({
      success: true,
      order: {
        id: docSnap.id,
        userId: data.userId || null,
        client,
        statut: data.statut || "inconnu",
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
        updatedAt: toISO(data.updatedAt),
      },
    });
  } catch (error) {
    console.error("Erreur détail commande admin:", error);
    return res.status(500).json({ error: "Impossible de charger la commande" });
  }
});

// =====================================================
// ❤️ SANTÉ DU SERVEUR
// =====================================================

app.put("/admin/orders/:id/status", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const commandeId = String(req.params.id || "").trim();
    const nouveauStatut = String(req.body?.statut || "")
      .trim()
      .toLowerCase();

    if (!commandeId) {
      return res.status(400).json({ error: "ID commande requis" });
    }

    if (!STATUTS_COMMANDE.includes(nouveauStatut)) {
      return res.status(400).json({
        error: "Statut invalide",
        statutsAutorises: STATUTS_COMMANDE,
      });
    }

    const commandeRef = db.collection("commandes").doc(commandeId);
    const commandeSnap = await commandeRef.get();

    if (!commandeSnap.exists) {
      return res.status(404).json({ error: "Commande introuvable" });
    }

    const commande = commandeSnap.data();
    const ancienStatut = String(commande.statut || "")
      .trim()
      .toLowerCase();

    if (ancienStatut === "annulée") {
      return res.status(409).json({
        error: "Une commande annulée ne peut plus changer de statut.",
      });
    }

    if (
      nouveauStatut === "annulée" &&
      ["expédiée", "livrée"].includes(ancienStatut)
    ) {
      return res.status(409).json({
        error: "Une commande expédiée ou livrée ne peut pas être annulée.",
      });
    }

        await commandeRef.update({
      statut: nouveauStatut,
      statutModifiePar: req.adminUid,
      statutModifieLe: new Date(),
    });

    await logAdminAction(db, {
      actorUid: req.adminUid,
      action: "change_order_status",
      targetId: commandeId,
      before: { statut: ancienStatut },
      after: { statut: nouveauStatut },
    });

    console.log(
      `[ADMIN] Commande ${commandeId} : ${ancienStatut} → ${nouveauStatut} (par ${req.adminUid})`,
    );

    return res.json({
      success: true,
      commandeId,
      ancienStatut,
      nouveauStatut,
    });
  } catch (error) {
    console.error("[ADMIN] Erreur changement statut commande:", error);
    return res
      .status(500)
      .json({ error: "Impossible de modifier le statut de la commande" });
  }
});

// =====================================================
// 🎁 GESTION DES CODES PROMO (ADMIN)
// =====================================================

app.get("/admin/promos", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const snapshot = await db
      .collection("promo_codes")
      .orderBy("code", "asc")
      .get();
    const promos = snapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }));

    return res.json({ success: true, promos });
  } catch (error) {
    console.error("[ADMIN] Erreur liste promos:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les codes promo" });
  }
});

app.post("/admin/promos", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const code = String(req.body?.code || "")
      .trim()
      .toUpperCase();
    const reduction = Number(req.body?.reduction);
    const expiresAt = req.body?.expiresAt ? new Date(req.body.expiresAt) : null;

    if (!code || code.length < 3 || code.length > 30) {
      return res.status(400).json({
        error: "Code invalide (3 à 30 caractères)",
      });
    }

    if (!Number.isFinite(reduction) || reduction <= 0 || reduction >= 100) {
      return res.status(400).json({
        error: "Réduction invalide (entre 1 et 99)",
      });
    }

    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      return res.status(400).json({
        error: "Date d’expiration invalide",
      });
    }

    const docRef = db.collection("promo_codes").doc(code);

    const created = await db.runTransaction(async (transaction) => {
      const existing = await transaction.get(docRef);

      if (existing.exists) {
        return false;
      }

      transaction.create(docRef, {
        code,
        reduction,
        isActive: true,
        status: "active",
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
        error:
          "Ce code existe déjà. Supprimez-le manuellement avant de le recréer.",
      });
    }

    await logAdminAction(db, {
      actorUid: req.adminUid,
      action: "create_promo",
      targetId: code,
      before: null,
      after: { code, reduction, expiresAt, isActive: true, status: "active" },
    });

    console.log(`[ADMIN] Code promo créé : ${code} (${reduction}%)`);

    return res.status(201).json({
      success: true,
      code,
      reduction,
    });
  } catch (error) {
    console.error("[ADMIN] Erreur création promo:", error);

    return res.status(500).json({
      error: "Impossible de créer le code promo",
    });
  }
});

// =====================================================
// 🔒 DÉSACTIVATION D'UN CODE PROMO (ADMIN)
// =====================================================

app.post("/admin/promos/:code/disable", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const code = String(req.params.code || "")
      .trim()
      .toUpperCase();

    if (!code) {
      return res.status(400).json({ error: "Code requis" });
    }

    const docRef = db.collection("promo_codes").doc(code);

    const result = await db.runTransaction(async (transaction) => {
      const docSnap = await transaction.get(docRef);

      if (!docSnap.exists) {
        return "not_found";
      }

      const promo = docSnap.data();

      const estReserve =
        promo.status === "reserved" ||
        !!promo.reservedByUid ||
        !!promo.reservedCommandeId ||
        !!promo.reservedAttemptId ||
        !!promo.reservedPaymentIntentId;

      if (estReserve) {
        return "reserved";
      }

      if (promo.status === "used" || promo.usedAt || promo.usedByUid) {
        return "used";
      }

      transaction.update(docRef, {
        isActive: false,
        status: "disabled",
        updatedAt: new Date(),
      });

      return "disabled";
    });

    if (result === "not_found") {
      return res.status(404).json({ error: "Code promo introuvable" });
    }

    if (result === "reserved") {
      return res.status(409).json({
        error: "Ce code est réservé à un paiement en cours.",
      });
    }

        if (result === "used") {
      return res.status(409).json({
        error: "Ce code a déjà été utilisé.",
      });
    }

    await logAdminAction(db, {
      actorUid: req.adminUid,
      action: "disable_promo",
      targetId: code,
      before: { isActive: true, status: "active" },
      after: { isActive: false, status: "disabled" },
    });

    console.log(`[ADMIN] Code promo désactivé : ${code}`);

    return res.json({
      success: true,
      code,
      disabled: true,
    });
  } catch (error) {
    console.error("[ADMIN] Erreur désactivation promo:", error);

    return res.status(500).json({
      error: "Impossible de désactiver le code promo",
    });
  }
});

// =====================================================
// 🗑️ SUPPRESSION MANUELLE D'UN CODE PROMO (ADMIN)
// =====================================================

app.delete("/admin/promos/:code", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const code = String(req.params.code || "")
      .trim()
      .toUpperCase();

    if (!code) {
      return res.status(400).json({ error: "Code requis" });
    }

    const docRef = db.collection("promo_codes").doc(code);

    const result = await db.runTransaction(async (transaction) => {
      const docSnap = await transaction.get(docRef);

      if (!docSnap.exists) {
        return "not_found";
      }

      const promo = docSnap.data();

      const estReserve =
        promo.status === "reserved" ||
        !!promo.reservedByUid ||
        !!promo.reservedCommandeId ||
        !!promo.reservedAttemptId ||
        !!promo.reservedPaymentIntentId;

      if (estReserve) {
        return "reserved";
      }

      transaction.delete(docRef);

      return "deleted";
    });

    if (result === "not_found") {
      return res.status(404).json({
        error: "Code promo introuvable",
      });
    }

        if (result === "reserved") {
      return res.status(409).json({
        error:
          "Impossible de supprimer ce code : un paiement est encore en cours.",
      });
    }

    await logAdminAction(db, {
      actorUid: req.adminUid,
      action: "delete_promo",
      targetId: code,
      before: null,
      after: null,
      meta: { note: "suppression définitive" },
    });

    console.log(`[ADMIN] Code promo supprimé définitivement : ${code}`);

    return res.json({
      success: true,
      code,
      deleted: true,
    });
  } catch (error) {
    console.error("[ADMIN] Erreur suppression promo:", error);

    return res.status(500).json({
      error: "Impossible de supprimer le code promo",
    });
  }
});

// =====================================================
// ⚡ GESTION DES VENTES FLASH (ADMIN)
// =====================================================

app.get("/admin/flash-sale", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const docSnap = await db.collection("flash_sales").doc("active_sale").get();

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
    console.error("[ADMIN] Erreur lecture vente flash:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger la vente flash" });
  }
});

const {
  creerCampagneBrouillon,
  archiverCampagne,
  publierCampagneBrouillon,
  retirerProjectionFlash,
  listerCampagnes,
  lireCampagne,
  retirerCampagneHistorique,
  classerCampagne,
  reconcilierCampagnesExpirees,
  reponseReconciliationExpiree,
  reconcilierProjectionsPubliques,
  reponseReconciliationProjections,
  reponsePublicationFlashDesactivee,
} = require("./flashCampaigns");

function envoyerResultatCampagne(res, error) {
  const status = Number.isInteger(error.status) ? error.status : 500;

  if (status >= 500) {
    console.error("[ADMIN] Erreur campagne flash:", error);
  }

  return res.status(status).json({
    error: error.code || "CAMPAGNE_FLASH_IMPOSSIBLE",
    message:
      status >= 500 ? "Impossible de traiter la campagne flash" : error.message,
  });
}

// Publication volontairement coupée : le paiement ne réserve pas encore les quotas.
app.post("/admin/flash-sale", requireAdmin, (req, res) => {
  const reponse = reponsePublicationFlashDesactivee();
  return res.status(reponse.status).json(reponse.body);
});

app.post("/admin/flash-campaigns", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

        const campagne = await creerCampagneBrouillon({
      db,
      adminUid: req.adminUid,
      produitsDetail: req.body?.produitsDetail,
      dureeHeures: req.body?.dureeHeures,
    });

    await logAdminAction(db, {
      actorUid: req.adminUid,
      action: "create_flash_campaign",
      targetId: campagne.campaignId,
      before: null,
      after: {
        status: campagne.status,
        published: campagne.published,
        dureeHeures: campagne.dureeHeures,
        produitsCount: campagne.produitsDetail?.length ?? 0,
      },
    });

    return res.status(201).json({
      success: true,
      published: false,
      status: "draft",
      campagne,
    });
  } catch (error) {
    return envoyerResultatCampagne(res, error);
  }
});

function presenterCampagneFlash(campagne, maintenantMs) {
  const presentation = classerCampagne(campagne, maintenantMs);
  return {
    ...campagne,
    presentation: {
      espace: presentation.espace,
      libelle: presentation.libelle,
    },
  };
}

app.get("/admin/flash-campaigns", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const maintenantMs = Date.now();
    const campagnes = await listerCampagnes({
      db,
      adminUid: req.adminUid,
    });

    return res.json({
      success: true,
      campagnes: campagnes.map((campagne) =>
        presenterCampagneFlash(campagne, maintenantMs),
      ),
    });
  } catch (error) {
    return envoyerResultatCampagne(res, error);
  }
});

app.post(
  "/admin/flash-campaigns/reconcile-expired",
  requireAdmin,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

            const resultat = await reconcilierCampagnesExpirees({
        db,
        adminUid: req.adminUid,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "reconcile_expired_flash_campaigns",
        targetId: null,
        before: null,
        after: {
         examinees: resultat.examinees ?? 0,
         fermees: resultat.fermees ?? 0,
         erreurs: Array.isArray(resultat.erreurs) ? resultat.erreurs.length : 0,
},
      });

      const reponse = reponseReconciliationExpiree(resultat);

      return res.status(reponse.status).json(reponse.body);
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  },
);

app.get(
  "/admin/flash-campaigns/:campaignId",
  requireAdmin,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const maintenantMs = Date.now();
      const campagne = await lireCampagne({
        db,
        adminUid: req.adminUid,
        campaignId: req.params.campaignId,
      });

      return res.json({
        success: true,
        campagne: presenterCampagneFlash(campagne, maintenantMs),
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  },
);

app.post(
  "/admin/flash-campaigns/:campaignId/publish",
  requireAdmin,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

            const resultat = await publierCampagneBrouillon({
        db,
        adminUid: req.adminUid,
        campaignId: req.params.campaignId,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "publish_flash_campaign",
        targetId: req.params.campaignId,
        before: { status: "draft", published: false },
        after: { status: "active", published: true },
      });

      return res.json({
        success: true,
        published: true,
        status: "active",
        campagne: resultat.campagne,
        projection: resultat.projection,
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  },
);

app.post(
  "/admin/flash-campaigns/:campaignId/archive-historique",
  requireAdmin,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

            const resultat = await retirerCampagneHistorique({
        db,
        adminUid: req.adminUid,
        campaignId: req.params.campaignId,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "archive_flash_campaign_historique",
        targetId: req.params.campaignId,
        before: { historyArchived: false },
        after: { historyArchived: true },
        meta: { dejaArchivee: resultat.dejaArchivee },
      });

      return res.json({
        success: true,
        historyArchived: true,
        dejaArchivee: resultat.dejaArchivee,
        campagne: resultat.campagne,
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  },
);

app.post(
  "/admin/flash-campaigns/:campaignId/close",
  requireAdmin,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const resultat = await archiverCampagne({
        db,
        adminUid: req.adminUid,
        campaignId: req.params.campaignId,
      });

      return res.json({
        success: true,
        published: false,
        dejaFermee: resultat.dejaFermee,
        campagne: resultat.campagne,
      });
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  },
);

app.delete("/admin/flash-sale", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const resultat = await retirerProjectionFlash({
      db,
      adminUid: req.adminUid,
      campaignId:
        typeof req.query?.campaignId === "string"
          ? req.query.campaignId
          : req.body?.campaignId,
    });
    return res.json({ success: true, supprimee: resultat.supprimee });
  } catch (error) {
    return envoyerResultatCampagne(res, error);
  }
});

app.post(
  "/admin/flash-campaigns/reconcile-projections",
  requireAdmin,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

            const resultat = await reconcilierProjectionsPubliques({
        db,
        adminUid: req.adminUid,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "reconcile_flash_projections",
        targetId: null,
        before: null,
        after: {
          examinees: resultat.examinees,
          creees: resultat.creees,
          actualisees: resultat.actualisees,
          inchangees: resultat.inchangees,
          ignorees: resultat.ignorees,
          erreurs: Array.isArray(resultat.erreurs) ? resultat.erreurs.length : 0,
        },
      });

      const reponse = reponseReconciliationProjections(resultat);

      return res.status(reponse.status).json(reponse.body);
    } catch (error) {
      return envoyerResultatCampagne(res, error);
    }
  },
);

// =====================================================
// 📊 STATISTIQUES ADMIN
// =====================================================

app.get("/admin/stats", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const commandes = db.collection("commandes");

    // Agrégations Firestore : count() et sum() côté serveur.
    // Aucun document n'est chargé en mémoire.
    const [
      totalAgg,
      payeesAgg,
      expedieesAgg,
      livreesAgg,
      annuleesAgg,
      enAttenteAgg,
      caAgg,
      usersAgg,
    ] = await Promise.all([
      commandes.count().get(),
      commandes.where("statut", "==", "payée").count().get(),
      commandes.where("statut", "==", "expédiée").count().get(),
      commandes.where("statut", "==", "livrée").count().get(),
      commandes.where("statut", "==", "annulée").count().get(),
      commandes
        .where("statut", "not-in", ["payée", "expédiée", "livrée", "annulée"])
        .count()
        .get(),
      commandes
        .where("statut", "in", STATUTS_CHIFFRE_AFFAIRES)
        .aggregate({
          totalCA: require("firebase-admin/firestore").AggregateField.sum(
            "montantRecalcule",
          ),
        })
        .get(),
      db.collection("users").count().get(),
    ]);

    const chiffreAffaires = chiffreAffairesDepuisCumulCentimes(
      caAgg.data().totalCA,
    );

    return res.json({
      success: true,
      stats: {
        chiffreAffaires,
        commandesPayees: payeesAgg.data().count,
        commandesExpediees: expedieesAgg.data().count,
        commandesLivrees: livreesAgg.data().count,
        commandesAnnulees: annuleesAgg.data().count,
        commandesEnAttente: enAttenteAgg.data().count,
        totalCommandes: totalAgg.data().count,
        totalUtilisateurs: usersAgg.data().count,
      },
    });
  } catch (error) {
    console.error("[ADMIN] Erreur stats:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les statistiques" });
  }
});

app.get("/admin/products", requireAdmin, async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({ error: "Firestore indisponible" });
    }

    const carte = await lireCarteDisponibilite(db);
    const products = ALL_PRODUCTS.map((produit) => {
      const productId = String(produit.id);
      return {
        productId,
        nom: produit.nom || "",
        collection: produit.collection || "",
        disponible: disponibiliteProduit(carte, productId),
      };
    });

    return res.json({ products });
  } catch (error) {
    console.error("[ADMIN] Lecture disponibilité produits impossible:", error);
    return res
      .status(500)
      .json({ error: "Impossible de charger les produits" });
  }
});

app.post(
  "/admin/products/:productId/availability",
  requireAdmin,
  async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const productId = String(req.params.productId || "").trim();
      if (!productId || !PRODUCT_BY_ID.has(productId)) {
        return res.status(404).json({ error: "PRODUIT_INCONNU" });
      }

      const disponible = lireBooleenDisponible(req.body?.disponible);
      if (disponible === null) {
        return res.status(400).json({
          error: "DISPONIBILITE_INVALIDE",
          message: "Le champ disponible doit être true ou false.",
        });
      }

            const produit = PRODUCT_BY_ID.get(productId);
      await db.collection(COLLECTION_DISPONIBILITE).doc(productId).set({
        productId,
        disponible,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: req.adminUid,
      });

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "change_product_availability",
        targetId: productId,
        before: null,
        after: { disponible },
        meta: { nom: produit.nom || "" },
      });

      const enregistre = await db
        .collection(COLLECTION_DISPONIBILITE)
        .doc(productId)
        .get();
      const data = enregistre.exists ? enregistre.data() || {} : {};

      return res.json({
        productId,
        nom: produit.nom || "",
        disponible: data.disponible === true,
      });
    } catch (error) {
      console.error("[ADMIN] Écriture disponibilité impossible:", error);
      return res
        .status(500)
        .json({ error: "Impossible de modifier la disponibilité" });
    }
  },
);

app.get("/products/availability", async (req, res) => {
  try {
    if (!db) {
      return res.status(503).json({
        error: "DISPONIBILITE_INDISPONIBLE",
        message: "La disponibilité des produits est indisponible.",
      });
    }

    const carte = await lireCarteDisponibilite(db);
    const products = ALL_PRODUCTS.map((produit) => {
      const productId = String(produit.id);
      return {
        productId,
        disponible: disponibiliteProduit(carte, productId),
      };
    });

    return res.json({ products });
  } catch (error) {
    console.error("[DISPONIBILITE] Lecture publique impossible:", error);
    return res.status(503).json({
      error: "DISPONIBILITE_INDISPONIBLE",
      message: "La disponibilité des produits n’a pas pu être lue.",
    });
  }
});

app.get("/health", (req, res) => {
  res.json({
    status: "OK",
    timestamp: new Date().toISOString(),
    stripe: !!stripe,
    firebaseAdmin: !!adminAuth,
    port: PORT,
    environment: libelleEnvironnement(process.env),
    routes: [
      "/health",
      "/test-stripe",
      "/create-payment-intent",
      "/webhook/stripe",
      "/verify-promo",
      "/admin/users",
      "/admin/users/:uid/block",
      "/admin/users/:uid/unblock",
      "/profile/email-verification/request",
      "/profile/email-verification/confirm",
    ],
  });
});

// =====================================================
// 🏠 ACCUEIL SERVEUR
// =====================================================

app.get("/", (req, res) => {
  res.json({
    message: "Serveur MissOdora - Render",
    environment: libelleEnvironnement(process.env),
    endpoints: [
      "/health",
      "/test-stripe",
      "/create-payment-intent",
      "/webhook/stripe",
      "/verify-promo",
      "/admin/users",
      "/admin/users/:uid/block",
      "/admin/users/:uid/unblock",
      "/profile/email-verification/request",
      "/profile/email-verification/confirm",
    ],
  });
});

// =====================================================
// 🚀 DÉMARRAGE RENDER
// =====================================================

app.get("/staging/proxy-diagnostic", (req, res) => {
  const resultat = evaluerDiagnosticProxy({
    env: process.env,
    remoteAddress: req.socket?.remoteAddress,
    headers: req.headers,
  });
  return res.status(resultat.status).json(resultat.body);
});

async function demarrerEcoute() {
  try {
    await reprendreSuppressionsDurables();
  } catch (error) {
    console.error("[ACCOUNT DELETE] Reprise initiale impossible", error);
  }

  app.listen(PORT, isIsolatedTest ? "127.0.0.1" : "0.0.0.0", () => {
    console.log(`🚀 Server running on port ${PORT}`);

    if (isStaging) {
      console.log("Environnement: STAGING");
    }

    if (!isStaging) {
      console.log(
        "📍 URL Render: https://missodora-backend-server.onrender.com",
      );

      console.log(
        "📍 Health Check: https://missodora-backend-server.onrender.com/health",
      );
    }

    console.log("📋 Routes disponibles :");
    console.log("   POST /verify-promo");
    console.log("   POST /create-payment-intent");
    console.log("   GET  /health");
    console.log("   GET  /test-stripe");
    console.log("   GET  /");
    console.log("   GET  /admin/users");
    console.log("   POST /admin/users/:uid/block");
    console.log("   POST /admin/users/:uid/unblock");
  });
}

demarrerEcoute();

console.log("✅ Serveur Render démarré avec succès");
