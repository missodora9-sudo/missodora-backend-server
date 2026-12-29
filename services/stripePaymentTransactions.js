function creerServiceTransactionsPaiement({
  FieldValue,
  lirePaymentIntentStripe,
  classerErreurLectureStripe,
  stripeSimule,
  estStatutPayable,
  normaliserGroupesReservation,
  deciderConsommationFlash,
  deciderLiberationFlash,
  preparerEtatProjection,
}) {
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

  return {
    verifierPaymentIntentEvenement,
    transactionPaymentIntentSucceeded,
    transactionPaymentIntentCanceled,
    transactionEchecCreationStripe,
    transactionFinaliserCreationPaymentIntent,
    tentativeExigeConsommationFlash,
    conflitTransactionIndetermine,
    forcerConflitTransaction,
  };
}

module.exports = {
  creerServiceTransactionsPaiement,
};
