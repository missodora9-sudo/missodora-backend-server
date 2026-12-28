const Stripe = require("stripe");

function creerServiceStripe({ isStaging, stagingValidation, isIsolatedTest }) {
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

  return {
    stripe,
    secretWebhookStripe,
    stripeSimule,
    erreurStripeSimulee,
    creationStripeDefinitivementAbsente,
    scenarioStripe,
    creerPaymentIntentStripe,
    vuePaymentIntentSimule,
    lirePaymentIntentStripe,
    classerErreurLectureStripe,
    annulerPaymentIntentStripe,
  };
}

module.exports = {
  creerServiceStripe,
};
