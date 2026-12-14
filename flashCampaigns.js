// Campagnes de vente flash.
// La publication écrit la campagne et sa projection, jamais le stock physique.

const crypto = require('crypto');
const { produitsParMarque } = require('./data/produitsData');
const { prixParContenance } = require('./data/prixParContenance.cjs');

const PRODUITS = Object.values(produitsParMarque).flat();
const PRODUIT_PAR_ID = new Map(PRODUITS.map((produit) => [String(produit.id), produit]));

const STATUT_BROUILLON = 'draft';
const STATUT_FERMEE = 'closed';
const STATUT_ACTIVE = 'active';

function erreur(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function exigerAdminUid(adminUid) {
  if (typeof adminUid !== 'string' || adminUid.trim() === '') {
    throw erreur(403, 'ADMIN_REQUIS', 'Accès administrateur requis');
  }
  return adminUid.trim();
}

function enCentimes(montant) {
  if (typeof montant !== 'number' || !Number.isFinite(montant)) {
    return null;
  }
  const produit = montant * 100;
  const centimes = Math.round(produit);
  if (!Number.isSafeInteger(centimes) || Math.abs(produit - centimes) > 1e-6) {
    return null;
  }
  return centimes;
}

function validerDureeHeures(dureeHeures) {
  if (!Number.isSafeInteger(dureeHeures) || dureeHeures < 1 || dureeHeures > 168) {
    throw erreur(
      400,
      'DUREE_INVALIDE',
      'La durée doit être un nombre entier d\'heures, entre 1 et 168.'
    );
  }
  return dureeHeures;
}

function validerQuota(article) {
  if (Object.prototype.hasOwnProperty.call(article, 'stockLeft')) {
    throw erreur(
      400,
      'STOCK_LEFT_INTERDIT',
      'Le stock ne peut pas servir de quota. Indiquez un quota entier.'
    );
  }

  if (!Object.prototype.hasOwnProperty.call(article, 'quota')) {
    throw erreur(400, 'QUOTA_ABSENT', 'Le quota du produit est obligatoire.');
  }

  const quota = article.quota;
  if (typeof quota !== 'number' || !Number.isSafeInteger(quota) || quota < 0) {
    throw erreur(
      400,
      'QUOTA_INVALIDE',
      'Le quota doit être un nombre entier supérieur ou égal à zéro.'
    );
  }

  return quota;
}

function validerProduitsCampagne(produitsDetail) {
  if (!Array.isArray(produitsDetail)) {
    throw erreur(400, 'PRODUITS_INVALIDES', 'La liste des produits est invalide.');
  }

  if (produitsDetail.length === 0) {
    throw erreur(400, 'AUCUN_PRODUIT', 'Ajoutez au moins un produit.');
  }

  const vus = new Set();
  const produits = [];

  for (const article of produitsDetail) {
    if (!article || typeof article !== 'object' || Array.isArray(article)) {
      throw erreur(400, 'PRODUIT_INVALIDE', 'Un produit de la campagne est invalide.');
    }

    const productId = String(article.productId ?? '').trim();
    const produit = PRODUIT_PAR_ID.get(productId);
    if (!produit) {
      throw erreur(400, 'PRODUIT_INCONNU', `Produit inconnu : ${productId || '(vide)'}`);
    }

    const contenance = typeof article.contenance === 'string'
      ? article.contenance.trim()
      : '';
    if (!contenance) {
      throw erreur(400, 'CONTENANCE_MANQUANTE', `Contenance absente pour le produit ${productId}.`);
    }

    const grille = prixParContenance[produit.nom];
    if (!grille || !Object.prototype.hasOwnProperty.call(grille, contenance)) {
      throw erreur(
        400,
        'CONTENANCE_NON_TARIFEE',
        `Contenance non tarifée pour ${produit.nom} (${contenance}).`
      );
    }

    const prixNormal = Number(grille[contenance]);
    const centimesNormal = enCentimes(prixNormal);
    if (!Number.isFinite(prixNormal) || prixNormal <= 0 || centimesNormal === null || centimesNormal <= 0) {
      throw erreur(
        500,
        'PRIX_NORMAL_INVALIDE',
        `Prix officiel invalide pour ${produit.nom} (${contenance}).`
      );
    }

    const centimesFlash = enCentimes(article.prixFlash);
    if (centimesFlash === null || centimesFlash <= 0 || centimesFlash >= centimesNormal) {
      throw erreur(
        400,
        'PRIX_FLASH_INVALIDE',
        `Le prix flash de ${produit.nom} (${contenance}) doit être strictement inférieur au prix officiel.`
      );
    }

    const quotaInitial = validerQuota(article);
    const cle = `${productId}::${contenance}`;
    if (vus.has(cle)) {
      throw erreur(
        400,
        'PRODUIT_DUPLIQUE',
        `Le produit ${productId} (${contenance}) est déjà dans la campagne.`
      );
    }
    vus.add(cle);

    produits.push({
      productId,
      nom: produit.nom,
      contenance,
      prixNormal,
      prixFlash: centimesFlash / 100,
      quotaInitial,
      quantiteReservee: 0,
      quantiteConsommee: 0,
    });
  }

  return produits;
}

function calculerQuantiteDisponible(ligne) {
  return ligne.quotaInitial - ligne.quantiteReservee - ligne.quantiteConsommee;
}

function reponsePublicationFlashDesactivee() {
  return {
    status: 409,
    body: {
      error: 'PUBLICATION_FLASH_DESACTIVEE',
      message: 'La publication d\'une vente flash est désactivée tant que la réservation des quotas n\'est pas en place.',
    },
  };
}

// Prépare l'objet de projection, sans l'écrire.
function construireProjectionActiveSale(campagne) {
  if (!campagne || campagne.status !== STATUT_ACTIVE || campagne.published !== true) {
    throw erreur(
      409,
      'PROJECTION_REFUSEE',
      'Une campagne en brouillon ou fermée ne peut pas être publiée.'
    );
  }

  const produitsDetail = (Array.isArray(campagne.produitsDetail) ? campagne.produitsDetail : [])
    .map((ligne) => ({
      productId: ligne.productId,
      contenance: ligne.contenance,
      prixFlash: ligne.prixFlash,
      flashId: typeof ligne.flashId === 'string' ? ligne.flashId : null,
    }));

  return {
    campaignId: campagne.campaignId,
    endTimestamp: campagne.endTimestamp,
    produitsDetail,
  };
}

function cleProduitContenance(ligne) {
  const productId = String(ligne?.productId ?? '').trim();
  const contenance = typeof ligne?.contenance === 'string' ? ligne.contenance.trim() : '';
  if (!productId || !contenance) return '';
  return `${productId}::${contenance}`;
}

function combinaisonsProduit(campagne) {
  const lignes = Array.isArray(campagne?.produitsDetail) ? campagne.produitsDetail : [];
  return lignes.map(cleProduitContenance).filter(Boolean);
}

function campagneExpiree(campagne, instant) {
  const fin = campagne?.endTimestamp;
  return typeof fin === 'number' && Number.isFinite(fin) && fin <= instant;
}

async function creerCampagneBrouillon({
  db,
  adminUid,
  produitsDetail,
  dureeHeures,
  genererIdentifiant,
}) {
  const createdBy = exigerAdminUid(adminUid);
  const produitsValides = validerProduitsCampagne(produitsDetail);
  const duree = validerDureeHeures(dureeHeures);
  const nouvelIdentifiant = genererIdentifiant || (() => crypto.randomUUID());

  const campaignId = nouvelIdentifiant();
  const flashId = nouvelIdentifiant();
  const maintenant = new Date();

  const campagne = {
    campaignId,
    flashId,
    status: STATUT_BROUILLON,
    published: false,
    dureeHeures: duree,
    endTimestamp: null,
    produitsDetail: produitsValides.map((ligne) => ({
      ...ligne,
      flashId: nouvelIdentifiant(),
    })),
    createdAt: maintenant,
    createdBy,
    updatedAt: maintenant,
    closedAt: null,
    closedBy: null,
  };

  const ref = db.collection('flash_sale_campaigns').doc(campaignId);

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);

    if (snap.exists) {
      throw erreur(
        409,
        'CAMPAGNE_DEJA_EXISTANTE',
        'Cet identifiant de campagne existe déjà et ne peut pas être réutilisé.'
      );
    }

    transaction.create(ref, campagne);
  });

  return campagne;
}

async function archiverCampagne({ db, adminUid, campaignId }) {
  const closedBy = exigerAdminUid(adminUid);
  const id = typeof campaignId === 'string' ? campaignId.trim() : '';

  if (!id) {
    throw erreur(400, 'CAMPAGNE_ID_REQUIS', 'Identifiant de campagne obligatoire.');
  }

  const ref = db.collection('flash_sale_campaigns').doc(id);

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);

    if (!snap.exists) {
      throw erreur(404, 'CAMPAGNE_INTROUVABLE', 'Campagne introuvable.');
    }

    const campagne = snap.data();

    if (campagne.status === STATUT_FERMEE) {
      return { campagne, dejaFermee: true };
    }

    if (campagne.status !== STATUT_BROUILLON) {
      throw erreur(
        409,
        'STATUT_CAMPAGNE_NON_FERMABLE',
        'Seule une campagne en brouillon peut être archivée.'
      );
    }

    const maj = {
      status: STATUT_FERMEE,
      published: false,
      closedAt: new Date(),
      closedBy,
      updatedAt: new Date(),
    };

    transaction.update(ref, maj);

    return {
      campagne: { ...campagne, ...maj },
      dejaFermee: false,
    };
  });
}

function instantChoisi(maintenantMs) {
  if (maintenantMs === undefined) {
    return Date.now();
  }
  if (!Number.isSafeInteger(maintenantMs) || maintenantMs < 0) {
    throw erreur(400, 'DUREE_INVALIDE', 'Horodatage de publication illisible.');
  }
  return maintenantMs;
}

function campagneEstPayable(campagne, maintenantMs) {
  if (!campagne || typeof campagne !== 'object') {
    return false;
  }
  if (campagne.status !== STATUT_ACTIVE || campagne.published !== true) {
    return false;
  }
  const fin = Number(campagne.endTimestamp);
  if (!Number.isFinite(fin) || fin <= maintenantMs) {
    return false;
  }
  return Array.isArray(campagne.produitsDetail) && campagne.produitsDetail.length > 0;
}

async function publierCampagneBrouillon({
  db,
  adminUid,
  campaignId,
  maintenantMs,
}) {
  const publishedBy = exigerAdminUid(adminUid);
  const id = typeof campaignId === 'string' ? campaignId.trim() : '';

  if (!id) {
    throw erreur(400, 'CAMPAGNE_ID_REQUIS', 'Identifiant de campagne obligatoire.');
  }

  if (id === 'active_sale') {
    throw erreur(
      409,
      'IDENTIFIANT_RESERVE',
      'L\'identifiant active_sale est réservé et ne peut pas servir de campagne.'
    );
  }

  const campagnes = db.collection('flash_sale_campaigns');
  const ref = campagnes.doc(id);
  const requeteActives = campagnes.where('status', '==', STATUT_ACTIVE);
  const projectionRef = db.collection('flash_sales').doc(id);

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const activesSnap = await transaction.get(requeteActives);
    const projectionSnap = await transaction.get(projectionRef);
    const instant = instantChoisi(maintenantMs);

    if (!snap.exists) {
      throw erreur(404, 'CAMPAGNE_INTROUVABLE', 'Campagne introuvable.');
    }

    const campagne = snap.data();

    if (campagne.status === STATUT_FERMEE) {
      throw erreur(
        409,
        'CAMPAGNE_FERMEE_NON_PUBLIABLE',
        'Une campagne fermée ne peut pas être publiée.'
      );
    }

    if (campagne.status === STATUT_ACTIVE || campagne.published === true) {
      throw erreur(
        409,
        'CAMPAGNE_DEJA_PUBLIEE',
        'Cette campagne est déjà publiée.'
      );
    }

    if (campagne.status !== STATUT_BROUILLON) {
      throw erreur(
        409,
        'CAMPAGNE_NON_PUBLIABLE',
        'Seule une campagne en brouillon peut être publiée.'
      );
    }

    const combinaisonsNouvelles = new Set(combinaisonsProduit(campagne));
    for (const docSnap of activesSnap.docs) {
      if (docSnap.id === id) {
        continue;
      }
      const autre = docSnap.data() || {};
      if (autre.status !== STATUT_ACTIVE || autre.published !== true) {
        continue;
      }
      if (campagneExpiree(autre, instant)) {
        continue;
      }
      const occupee = combinaisonsProduit(autre).find((cle) => combinaisonsNouvelles.has(cle));
      if (occupee) {
        throw erreur(
          409,
          'COMBINAISON_DEJA_ACTIVE',
          'Cette combinaison produit et contenance est déjà proposée par une campagne active.'
        );
      }
    }

    const duree = validerDureeHeures(campagne.dureeHeures);
    const endTimestamp = instant + duree * 60 * 60 * 1000;
    if (!Number.isSafeInteger(endTimestamp)) {
      throw erreur(400, 'DUREE_INVALIDE', 'La date de fin de la campagne est illisible.');
    }

    if (!Array.isArray(campagne.produitsDetail) || campagne.produitsDetail.length === 0) {
      throw erreur(
        409,
        'CAMPAGNE_NON_PUBLIABLE',
        'Seule une campagne en brouillon peut être publiée.'
      );
    }

    const maj = {
      status: STATUT_ACTIVE,
      published: true,
      endTimestamp,
      publishedAt: new Date(instant),
      publishedBy,
      updatedAt: new Date(instant),
    };
    const projetee = {
      ...campagne,
      ...maj,
      campaignId: campagne.campaignId || id,
    };
    const projection = construireProjectionActiveSale(projetee);

    if (!projectionSnap || typeof projectionSnap.exists !== 'boolean') {
      throw erreur(500, 'PROJECTION_ILLISIBLE', 'Projection flash illisible.');
    }

    if (projectionSnap.exists) {
      throw erreur(
        409,
        'PROJECTION_DEJA_EXISTANTE',
        'Une projection existe déjà pour cette campagne.'
      );
    }

    transaction.update(ref, maj);
    transaction.create(projectionRef, projection);

    return { campagne: projetee, projection };
  });
}

async function retirerProjectionFlash({ db, adminUid, campaignId, maintenantMs }) {
  exigerAdminUid(adminUid);
  const id = typeof campaignId === 'string' ? campaignId.trim() : '';

  if (!id) {
    throw erreur(400, 'CAMPAGNE_ID_REQUIS', 'Identifiant de campagne obligatoire.');
  }

  if (id === 'active_sale') {
    throw erreur(
      409,
      'IDENTIFIANT_RESERVE',
      'La projection active_sale ne peut pas être supprimée.'
    );
  }

  const projectionRef = db.collection('flash_sales').doc(id);
  const campagneRef = db.collection('flash_sale_campaigns').doc(id);

  return db.runTransaction(async (transaction) => {
    const projectionSnap = await transaction.get(projectionRef);
    const campagneSnap = await transaction.get(campagneRef);
    const instant = instantChoisi(maintenantMs);

    if (!projectionSnap.exists) {
      return { supprimee: false };
    }

    const campagne = campagneSnap.exists ? campagneSnap.data() : null;
    if (
      campagne
      && campagne.status === STATUT_ACTIVE
      && campagne.published === true
      && !campagneExpiree(campagne, instant)
    ) {
      throw erreur(
        409,
        'PROJECTION_PROTEGEE',
        'Cette campagne flash est encore en cours. Sa projection ne peut pas être supprimée.'
      );
    }

    transaction.delete(projectionRef);
    return { supprimee: true };
  });
}

async function listerCampagnes({ db, adminUid }) {
  exigerAdminUid(adminUid);

  const snap = await db.collection('flash_sale_campaigns').get();
  return snap.docs.map((docSnap) => docSnap.data());
}

async function lireCampagne({ db, adminUid, campaignId }) {
  exigerAdminUid(adminUid);
  const id = typeof campaignId === 'string' ? campaignId.trim() : '';

  if (!id) {
    throw erreur(400, 'CAMPAGNE_ID_REQUIS', 'Identifiant de campagne obligatoire.');
  }

  const ref = db.collection('flash_sale_campaigns').doc(id);

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);

    if (!snap.exists) {
      throw erreur(404, 'CAMPAGNE_INTROUVABLE', 'Campagne introuvable.');
    }

    return snap.data();
  });
}

const RESERVATION_RESERVEE = 'reserved';
const RESERVATION_CONSOMMEE = 'consumed';
const RESERVATION_LIBEREE = 'released';

function articleRevendiqueFlash(article) {
  if (!article || typeof article !== 'object' || Array.isArray(article)) {
    return false;
  }
  if (article.estVenteFlash === true) return true;
  return typeof article.campaignId === 'string' && article.campaignId.trim() !== '';
}

function verifierCompteursLigne(ligne) {
  if (!ligne || typeof ligne !== 'object') {
    throw erreur(409, 'QUOTA_INVALIDE', 'Compteur de quota illisible.');
  }
  for (const champ of ['quotaInitial', 'quantiteReservee', 'quantiteConsommee']) {
    if (!Number.isSafeInteger(ligne[champ]) || ligne[champ] < 0) {
      throw erreur(409, 'QUOTA_INVALIDE', 'Les compteurs de quota doivent être des entiers positifs.');
    }
  }
  if (ligne.quantiteReservee + ligne.quantiteConsommee > ligne.quotaInitial) {
    throw erreur(409, 'QUOTA_DEPASSE', 'Les compteurs dépassent le quota de la campagne.');
  }
}

function centimesPrixFlash(ligne) {
  const centimes = enCentimes(Number(ligne?.prixFlash));
  if (centimes === null || centimes <= 0) {
    throw erreur(409, 'PRIX_FLASH_INVALIDE', 'Le prix flash de la campagne est invalide.');
  }
  return centimes;
}

function verifierCampagnePayable(campagne, maintenantMs) {
  if (!campagne || typeof campagne !== 'object') {
    throw erreur(404, 'CAMPAGNE_INTROUVABLE', 'Campagne flash introuvable.');
  }
  if (campagne.status !== 'active' || campagne.published !== true) {
    throw erreur(409, 'CAMPAGNE_NON_PAYABLE', 'Cette campagne flash n’est pas payable.');
  }
  const fin = Number(campagne.endTimestamp);
  if (!Number.isFinite(fin) || fin <= maintenantMs) {
    throw erreur(409, 'CAMPAGNE_EXPIREE', 'Cette campagne flash est terminée.');
  }
  if (!Array.isArray(campagne.produitsDetail) || campagne.produitsDetail.length === 0) {
    throw erreur(409, 'CAMPAGNE_NON_PAYABLE', 'Cette campagne flash ne contient aucun produit.');
  }
}

function trouverLigneCampagne(produitsDetail, productId, contenance) {
  return (produitsDetail || []).find((ligne) => (
    String(ligne.productId) === String(productId)
    && String(ligne.contenance) === String(contenance)
  )) || null;
}

function modifierCompteurs(produitsDetail, lignes, mode) {
  if (!Array.isArray(produitsDetail)) {
    throw erreur(409, 'QUOTA_INVALIDE', 'Compteurs de campagne illisibles.');
  }
  const copie = produitsDetail.map((ligne) => ({ ...ligne }));
  for (const demande of lignes || []) {
    const quantite = demande.quantite;
    if (!Number.isSafeInteger(quantite) || quantite < 1) {
      throw erreur(409, 'QUANTITE_INVALIDE', 'Quantité flash invalide.');
    }
    const ligne = trouverLigneCampagne(copie, demande.productId, demande.contenance);
    if (!ligne) {
      throw erreur(409, 'LIGNE_FLASH_ABSENTE', 'Le produit ne fait pas partie de la campagne.');
    }
    verifierCompteursLigne(ligne);
    let reservee = ligne.quantiteReservee;
    let consommee = ligne.quantiteConsommee;
    if (mode === 'reserver') reservee += quantite;
    if (mode === 'liberer') reservee -= quantite;
    if (mode === 'consommer') {
      reservee -= quantite;
      consommee += quantite;
    }
    if (
      !Number.isSafeInteger(reservee) || reservee < 0
      || !Number.isSafeInteger(consommee) || consommee < 0
      || reservee + consommee > ligne.quotaInitial
    ) {
      throw erreur(409, 'QUOTA_INSUFFISANT', 'Le quota flash est insuffisant.');
    }
    ligne.quantiteReservee = reservee;
    ligne.quantiteConsommee = consommee;
  }
  return copie;
}

function empreinteLignes(lignes) {
  return JSON.stringify(
    (lignes || [])
      .map((ligne) => ({
        productId: String(ligne.productId),
        contenance: String(ligne.contenance),
        quantite: ligne.quantite,
      }))
      .sort((a, b) => `${a.productId}${a.contenance}`.localeCompare(`${b.productId}${b.contenance}`))
  );
}

function echecReservation(status, code, message) {
  return { ok: false, status, error: code, message };
}

function identiteReservation(reservation, { uid, commandeId, attemptId }) {
  return Boolean(
    reservation
    && String(reservation.uid || '') === uid
    && String(reservation.commandeId || '') === commandeId
    && String(reservation.attemptId || '') === attemptId
    && reservation.currency === 'eur'
  );
}

function identifiantsEgaux(gauche, droite) {
  if (gauche.length !== droite.length) return false;
  const a = [...gauche].sort();
  const b = [...droite].sort();
  return a.every((valeur, index) => valeur === b[index]);
}

function identifiantsDeTentative(previousAttempt) {
  if (!previousAttempt) return null;
  if (Array.isArray(previousAttempt.flashCampaignIds) && previousAttempt.flashCampaignIds.length > 0) {
    const identifiants = [];
    for (const id of previousAttempt.flashCampaignIds) {
      if (typeof id !== 'string' || id.trim() === '') {
        throw erreur(
          409,
          'RESERVATION_FLASH_DISCORDANTE',
          'La liste des campagnes de la tentative est invalide.'
        );
      }
      identifiants.push(id.trim());
    }
    return identifiants;
  }
  if (previousAttempt.flashCampaignId) {
    return [String(previousAttempt.flashCampaignId)];
  }
  return null;
}

function campagneDejaLue(campagnesParId, campaignId) {
  if (!campagnesParId || typeof campagnesParId !== 'object' || Array.isArray(campagnesParId)) {
    return null;
  }
  if (!Object.prototype.hasOwnProperty.call(campagnesParId, campaignId)) {
    return null;
  }
  return campagnesParId[campaignId];
}

function echecPreparation(error) {
  const status = error && error.status;
  const code = error && error.code;
  if (
    Number.isInteger(status)
    && status >= 400
    && status < 500
    && typeof code === 'string'
    && code.trim() !== ''
  ) {
    return echecReservation(status, code, error.message);
  }
  throw error;
}

function preparerReservationGroupes({
  flash,
  campagnesParId,
  nouvelleReservationExiste,
  ancienneReservation,
  annulationConfirmee,
  paymentIntentAnnuleId,
  previousAttempt,
  uid,
  commandeId,
  maintenantMs,
}) {
  let groupesNouveaux;
  try {
    groupesNouveaux = normaliserGroupesReservation(flash);
  } catch (error) {
    return echecPreparation(error);
  }

  const campagnesMaj = new Map();
  let liberer = false;
  let idsTentative;
  try {
    idsTentative = identifiantsDeTentative(previousAttempt);
  } catch (error) {
    return echecPreparation(error);
  }

  if (idsTentative) {
    if (!ancienneReservation) {
      return echecReservation(
        409,
        'RESERVATION_FLASH_ABSENTE',
        'La réservation flash précédente est introuvable.'
      );
    }
    if (
      String(ancienneReservation.uid || '') !== uid
      || String(ancienneReservation.commandeId || '') !== commandeId
      || String(ancienneReservation.attemptId || '') !== String(previousAttempt.attemptId || '')
    ) {
      return echecReservation(
        409,
        'RESERVATION_FLASH_DISCORDANTE',
        'La réservation flash précédente ne correspond pas à cette commande.'
      );
    }
    let groupesAnciens;
    try {
      groupesAnciens = normaliserGroupesReservation(ancienneReservation);
    } catch (error) {
      return echecPreparation(error);
    }
    if (!identifiantsEgaux(idsTentative, groupesAnciens.map((groupe) => groupe.campaignId))) {
      return echecReservation(
        409,
        'RESERVATION_FLASH_DISCORDANTE',
        'La réservation flash précédente ne correspond pas à cette commande.'
      );
    }
    if (ancienneReservation.status === RESERVATION_CONSOMMEE) {
      return echecReservation(
        409,
        'RESERVATION_DEJA_CONSOMMEE',
        'La réservation flash précédente est déjà consommée.'
      );
    }
    if (ancienneReservation.status === RESERVATION_RESERVEE) {
      if (!annulationConfirmee) {
        return echecReservation(
          409,
          'ANCIENNE_RESERVATION_A_VERIFIER',
          'L’ancienne réservation ne peut pas être libérée sans annulation Stripe confirmée.'
        );
      }
      if (
        ancienneReservation.paymentIntentId
        && String(ancienneReservation.paymentIntentId) !== String(paymentIntentAnnuleId || '')
      ) {
        return echecReservation(
          409,
          'RESERVATION_FLASH_DISCORDANTE',
          'Le paiement annulé ne correspond pas à l’ancienne réservation.'
        );
      }
      try {
        for (const groupe of groupesAnciens) {
          const campagne = campagneDejaLue(campagnesParId, groupe.campaignId);
          if (!campagne || String(campagne.campaignId || '') !== groupe.campaignId) {
            return echecReservation(
              409,
              'CAMPAGNE_NON_PAYABLE',
              'La campagne de l’ancienne réservation est introuvable.'
            );
          }
          const base = campagnesMaj.get(groupe.campaignId) || campagne.produitsDetail;
          campagnesMaj.set(
            groupe.campaignId,
            modifierCompteurs(base, groupe.lignes, 'liberer')
          );
        }
        liberer = true;
      } catch (error) {
        return echecPreparation(error);
      }
    } else if (ancienneReservation.status !== RESERVATION_LIBEREE) {
      return echecReservation(
        409,
        'RESERVATION_FLASH_DISCORDANTE',
        'L’ancienne réservation flash est dans un état inconnu.'
      );
    }
  }

  if (nouvelleReservationExiste) {
    return echecReservation(
      409,
      'RESERVATION_DEJA_EXISTANTE',
      'Une réservation existe déjà pour cette tentative.'
    );
  }

  try {
    for (const groupe of groupesNouveaux) {
      const campagne = campagneDejaLue(campagnesParId, groupe.campaignId);
      try {
        verifierCampagnePayable(campagne, maintenantMs);
      } catch (error) {
        return echecPreparation(error);
      }
      if (!campagne || String(campagne.campaignId) !== String(groupe.campaignId)) {
        return echecReservation(409, 'CAMPAGNE_NON_PAYABLE', 'La campagne flash ne correspond pas au calcul.');
      }
      const base = campagnesMaj.get(groupe.campaignId) || campagne.produitsDetail;
      for (const ligne of groupe.lignes) {
        const ligneCampagne = trouverLigneCampagne(base, ligne.productId, ligne.contenance);
        if (!ligneCampagne || centimesPrixFlash(ligneCampagne) !== ligne.prixFlashCents) {
          return echecReservation(
            409,
            'PRIX_FLASH_MODIFIE',
            'Le prix flash a changé. Veuillez réessayer.'
          );
        }
      }
      campagnesMaj.set(groupe.campaignId, modifierCompteurs(base, groupe.lignes, 'reserver'));
    }
  } catch (error) {
    return echecPreparation(error);
  }

  return {
    ok: true,
    campagnes: [...campagnesMaj.entries()].map(([campaignId, produitsDetail]) => ({
      campaignId,
      produitsDetail,
    })),
    liberer,
    creer: true,
  };
}

function preparerReservationFlash({
  flash,
  campagneNouvelle,
  campagnesParId,
  nouvelleReservationExiste,
  ancienneReservation,
  campagneAncienne,
  annulationConfirmee,
  paymentIntentAnnuleId,
  previousAttempt,
  uid,
  commandeId,
  maintenantMs,
}) {
  if (flash && Object.prototype.hasOwnProperty.call(flash, 'groupes')) {
    return preparerReservationGroupes({
      flash,
      campagnesParId,
      nouvelleReservationExiste,
      ancienneReservation,
      annulationConfirmee,
      paymentIntentAnnuleId,
      previousAttempt,
      uid,
      commandeId,
      maintenantMs,
    });
  }

  const campagnesMaj = new Map();
  let liberer = false;

  if (previousAttempt && previousAttempt.flashCampaignId) {
    if (!ancienneReservation) {
      return echecReservation(
        409,
        'RESERVATION_FLASH_ABSENTE',
        'La réservation flash précédente est introuvable.'
      );
    }
    if (
      String(ancienneReservation.uid || '') !== uid
      || String(ancienneReservation.commandeId || '') !== commandeId
      || String(ancienneReservation.attemptId || '') !== String(previousAttempt.attemptId || '')
      || String(ancienneReservation.campaignId || '') !== String(previousAttempt.flashCampaignId)
    ) {
      return echecReservation(
        409,
        'RESERVATION_FLASH_DISCORDANTE',
        'La réservation flash précédente ne correspond pas à cette commande.'
      );
    }
    if (ancienneReservation.status === RESERVATION_CONSOMMEE) {
      return echecReservation(
        409,
        'RESERVATION_DEJA_CONSOMMEE',
        'La réservation flash précédente est déjà consommée.'
      );
    }
    if (ancienneReservation.status === RESERVATION_RESERVEE) {
      if (!annulationConfirmee) {
        return echecReservation(
          409,
          'ANCIENNE_RESERVATION_A_VERIFIER',
          'L’ancienne réservation ne peut pas être libérée sans annulation Stripe confirmée.'
        );
      }
      if (
        ancienneReservation.paymentIntentId
        && String(ancienneReservation.paymentIntentId) !== String(paymentIntentAnnuleId || '')
      ) {
        return echecReservation(
          409,
          'RESERVATION_FLASH_DISCORDANTE',
          'Le paiement annulé ne correspond pas à l’ancienne réservation.'
        );
      }
      if (
        !campagneAncienne
        || String(campagneAncienne.campaignId || '') !== String(ancienneReservation.campaignId)
      ) {
        return echecReservation(
          409,
          'CAMPAGNE_NON_PAYABLE',
          'La campagne de l’ancienne réservation est introuvable.'
        );
      }
      try {
        campagnesMaj.set(
          ancienneReservation.campaignId,
          modifierCompteurs(campagneAncienne.produitsDetail, ancienneReservation.lignes, 'liberer')
        );
        liberer = true;
      } catch (error) {
        return echecReservation(error.status || 409, error.code || 'QUOTA_INVALIDE', error.message);
      }
    } else if (ancienneReservation.status !== RESERVATION_LIBEREE) {
      return echecReservation(
        409,
        'RESERVATION_FLASH_DISCORDANTE',
        'L’ancienne réservation flash est dans un état inconnu.'
      );
    }
  }

  if (flash) {
    if (nouvelleReservationExiste) {
      return echecReservation(
        409,
        'RESERVATION_DEJA_EXISTANTE',
        'Une réservation existe déjà pour cette tentative.'
      );
    }
    try {
      verifierCampagnePayable(campagneNouvelle, maintenantMs);
    } catch (error) {
      return echecReservation(error.status || 409, error.code || 'CAMPAGNE_NON_PAYABLE', error.message);
    }
    if (!campagneNouvelle || String(campagneNouvelle.campaignId) !== String(flash.campaignId)) {
      return echecReservation(409, 'CAMPAGNE_NON_PAYABLE', 'La campagne flash ne correspond pas au calcul.');
    }
    const base = campagnesMaj.get(flash.campaignId) || campagneNouvelle.produitsDetail;
    try {
      for (const ligne of flash.lignes) {
        const ligneCampagne = trouverLigneCampagne(base, ligne.productId, ligne.contenance);
        if (!ligneCampagne || centimesPrixFlash(ligneCampagne) !== ligne.prixFlashCents) {
          return echecReservation(
            409,
            'PRIX_FLASH_MODIFIE',
            'Le prix flash a changé. Veuillez réessayer.'
          );
        }
      }
      campagnesMaj.set(flash.campaignId, modifierCompteurs(base, flash.lignes, 'reserver'));
    } catch (error) {
      return echecReservation(error.status || 409, error.code || 'QUOTA_INSUFFISANT', error.message);
    }
  }

  return {
    ok: true,
    campagnes: [...campagnesMaj.entries()].map(([campaignId, produitsDetail]) => ({
      campaignId,
      produitsDetail,
    })),
    liberer,
    creer: Boolean(flash),
  };
}

function reservationCompatibleAvecPaiement(reservation, attendu) {
  if (!reservation || reservation.status !== RESERVATION_RESERVEE) return false;
  const groupesEnregistres = Object.prototype.hasOwnProperty.call(reservation, 'groupes');
  const groupesAttendus = Boolean(attendu)
    && Object.prototype.hasOwnProperty.call(attendu, 'groupes');
  if (groupesEnregistres || groupesAttendus) {
    return reservationCompatibleAvecGroupes(reservation, attendu);
  }
  if (!identiteReservation(reservation, attendu)) return false;
  if (String(reservation.campaignId || '') !== String(attendu.campaignId || '')) return false;
  if (reservation.montantCents !== attendu.montantCents) return false;
  if (
    reservation.paymentIntentId
    && String(reservation.paymentIntentId) !== String(attendu.paymentIntentId || '')
  ) {
    return false;
  }
  return empreinteLignes(reservation.lignes) === empreinteLignes(attendu.lignes);
}

function identifiantCampagneReservation(valeur) {
  if (typeof valeur !== 'string') return '';
  return valeur.trim();
}

function normaliserLigneReservation(ligne) {
  if (!ligne || typeof ligne !== 'object' || Array.isArray(ligne)) {
    throw erreur(409, 'RESERVATION_LIGNE_ILLISIBLE', 'Ligne de réservation flash illisible.');
  }
  const productId = String(ligne.productId ?? '').trim();
  const contenance = typeof ligne.contenance === 'string' ? ligne.contenance.trim() : '';
  if (!productId || !contenance) {
    throw erreur(409, 'RESERVATION_LIGNE_ILLISIBLE', 'Ligne de réservation flash incomplète.');
  }
  if (!Number.isSafeInteger(ligne.quantite) || ligne.quantite < 1) {
    throw erreur(409, 'RESERVATION_LIGNE_ILLISIBLE', 'Quantité de réservation flash illisible.');
  }
  if (!Number.isSafeInteger(ligne.prixFlashCents) || ligne.prixFlashCents <= 0) {
    throw erreur(409, 'RESERVATION_LIGNE_ILLISIBLE', 'Prix flash de la réservation illisible.');
  }
  return {
    productId,
    contenance,
    quantite: ligne.quantite,
    prixFlashCents: ligne.prixFlashCents,
  };
}

function normaliserLignesReservation(lignes) {
  if (!Array.isArray(lignes) || lignes.length === 0) {
    throw erreur(409, 'RESERVATION_LIGNE_ILLISIBLE', 'La réservation flash ne contient aucune ligne.');
  }
  const vues = new Set();
  return lignes.map((ligne) => {
    const propre = normaliserLigneReservation(ligne);
    const cle = `${propre.productId}::${propre.contenance}`;
    if (vues.has(cle)) {
      throw erreur(
        409,
        'RESERVATION_LIGNE_DUPLIQUEE',
        'La même combinaison produit et contenance est répétée dans un groupe.'
      );
    }
    vues.add(cle);
    return propre;
  });
}

function groupeReservation(campaignId, lignes) {
  const id = identifiantCampagneReservation(campaignId);
  if (!id) {
    throw erreur(409, 'RESERVATION_CAMPAGNE_ABSENTE', 'Identifiant de campagne absent dans la réservation.');
  }
  return {
    campaignId: id,
    lignes: normaliserLignesReservation(lignes),
  };
}

function empreinteLignesGroupe(campaignId, lignes) {
  return JSON.stringify(
    lignes
      .map((ligne) => ({
        campaignId,
        productId: ligne.productId,
        contenance: ligne.contenance,
        quantite: ligne.quantite,
        prixFlashCents: ligne.prixFlashCents,
      }))
      .sort((a, b) => (
        `${a.productId}\u0000${a.contenance}`.localeCompare(`${b.productId}\u0000${b.contenance}`)
      ))
  );
}

function normaliserGroupesReservation(reservation) {
  if (!reservation || typeof reservation !== 'object' || Array.isArray(reservation)) {
    throw erreur(409, 'RESERVATION_FLASH_ILLISIBLE', 'Réservation flash illisible.');
  }

  const groupesPresents = Object.prototype.hasOwnProperty.call(reservation, 'groupes');
  if (!groupesPresents) {
    return [groupeReservation(reservation.campaignId, reservation.lignes)];
  }

  if (!Array.isArray(reservation.groupes) || reservation.groupes.length === 0) {
    throw erreur(409, 'RESERVATION_FLASH_ILLISIBLE', 'La liste des groupes de la réservation est illisible.');
  }

  const groupes = [];
  const identifiants = new Set();
  for (const groupe of reservation.groupes) {
    if (!groupe || typeof groupe !== 'object' || Array.isArray(groupe)) {
      throw erreur(409, 'RESERVATION_FLASH_ILLISIBLE', 'Groupe de réservation flash illisible.');
    }
    const normalise = groupeReservation(groupe.campaignId, groupe.lignes);
    if (identifiants.has(normalise.campaignId)) {
      throw erreur(
        409,
        'RESERVATION_GROUPE_DUPLIQUE',
        'La même campagne est répétée dans la réservation.'
      );
    }
    identifiants.add(normalise.campaignId);
    groupes.push(normalise);
  }

  const racinePresente = Object.prototype.hasOwnProperty.call(reservation, 'campaignId');
  const lignesPresentes = Object.prototype.hasOwnProperty.call(reservation, 'lignes');
  if (groupes.length > 1 && (racinePresente || lignesPresentes)) {
    throw erreur(
      409,
      'RESERVATION_FORMAT_INCOHERENT',
      'Une réservation à plusieurs campagnes ne peut pas reprendre l’ancien champ unique.'
    );
  }
  if (groupes.length === 1 && racinePresente !== lignesPresentes) {
    throw erreur(
      409,
      'RESERVATION_FORMAT_INCOHERENT',
      'Les champs campaignId et lignes doivent être présents ensemble ou absents ensemble.'
    );
  }
  if (groupes.length === 1 && racinePresente && lignesPresentes) {
    if (identifiantCampagneReservation(reservation.campaignId) !== groupes[0].campaignId) {
      throw erreur(
        409,
        'RESERVATION_FORMAT_INCOHERENT',
        'L’ancien identifiant de campagne ne correspond pas au groupe.'
      );
    }
    const lignesAnciennes = normaliserLignesReservation(reservation.lignes);
    if (empreinteLignesGroupe(groupes[0].campaignId, lignesAnciennes)
      !== empreinteLignesGroupe(groupes[0].campaignId, groupes[0].lignes)) {
      throw erreur(
        409,
        'RESERVATION_FORMAT_INCOHERENT',
        'Les anciennes lignes ne correspondent pas au groupe.'
      );
    }
  }

  return groupes;
}

function empreinteGroupes(groupes) {
  const normalises = normaliserGroupesReservation({ groupes });
  return JSON.stringify(
    normalises
      .map((groupe) => ({
        campaignId: groupe.campaignId,
        lignes: JSON.parse(empreinteLignesGroupe(groupe.campaignId, groupe.lignes)),
      }))
      .sort((a, b) => a.campaignId.localeCompare(b.campaignId))
  );
}

function reservationCompatibleAvecGroupes(reservation, attendu) {
  if (!reservation || reservation.status !== RESERVATION_RESERVEE) return false;
  if (!identiteReservation(reservation, attendu)) return false;
  if (reservation.montantCents !== attendu.montantCents) return false;
  if (
    reservation.paymentIntentId
    && String(reservation.paymentIntentId) !== String(attendu.paymentIntentId || '')
  ) {
    return false;
  }
  try {
    return empreinteGroupes(normaliserGroupesReservation(reservation))
      === empreinteGroupes(normaliserGroupesReservation(attendu));
  } catch (error) {
    return false;
  }
}

function identifiantsCampagneIdentiques(reservation, campagne, campaignIdAttendu, documentCampaignId) {
  const identifiant = String(reservation?.campaignId || '');
  return Boolean(
    identifiant
    && identifiant === String(campaignIdAttendu || '')
    && identifiant === String(documentCampaignId || '')
    && campagne
    && identifiant === String(campagne.campaignId || '')
  );
}

function erreurMetierFlash(error) {
  const status = error && error.status;
  const code = error && error.code;
  return Number.isInteger(status)
    && status >= 400
    && status < 500
    && typeof code === 'string'
    && code.trim() !== '';
}

function refuserOuPropager(error) {
  if (!erreurMetierFlash(error)) throw error;
  return { action: 'refuser', reason: error.code };
}

function campagneFournie(campaignId, campagne, campagnesParId) {
  const lue = campagneDejaLue(campagnesParId, campaignId);
  if (lue && String(lue.campaignId || '') === campaignId) return lue;
  if (campagne && String(campagne.campaignId || '') === campaignId) return campagne;
  return null;
}

function planifierMouvementCompteurs({
  reservation,
  campagne,
  campagnesParId,
  campaignIdAttendu,
  documentCampaignId,
  mode,
}) {
  const action = mode === 'consommer' ? 'consommer' : 'liberer';
  if (!Object.prototype.hasOwnProperty.call(reservation, 'groupes')) {
    if (!identifiantsCampagneIdentiques(reservation, campagne, campaignIdAttendu, documentCampaignId)) {
      return { action: 'refuser', reason: 'Identifiants de campagne incohérents' };
    }
    try {
      return {
        action,
        produitsDetail: modifierCompteurs(campagne.produitsDetail, reservation.lignes, mode),
      };
    } catch (error) {
      return refuserOuPropager(error);
    }
  }

  let groupes;
  try {
    groupes = normaliserGroupesReservation(reservation);
  } catch (error) {
    return refuserOuPropager(error);
  }

  const documents = [];
  const vus = new Set();
  for (const groupe of groupes) {
    if (vus.has(groupe.campaignId)) {
      return { action: 'refuser', reason: 'Identifiants de campagne incohérents' };
    }
    vus.add(groupe.campaignId);
    const document = campagneFournie(groupe.campaignId, campagne, campagnesParId);
    if (!document) {
      return { action: 'refuser', reason: 'Campagne flash introuvable.' };
    }
    if (groupes.length === 1) {
      const attendu = campaignIdAttendu == null || campaignIdAttendu === ''
        ? groupe.campaignId
        : String(campaignIdAttendu);
      const documentId = documentCampaignId == null || documentCampaignId === ''
        ? groupe.campaignId
        : String(documentCampaignId);
      if (attendu !== groupe.campaignId || documentId !== groupe.campaignId) {
        return { action: 'refuser', reason: 'Identifiants de campagne incohérents' };
      }
    }
    documents.push(document);
  }

  const campagnes = [];
  try {
    for (let index = 0; index < groupes.length; index += 1) {
      campagnes.push({
        campaignId: groupes[index].campaignId,
        produitsDetail: modifierCompteurs(
          documents[index].produitsDetail,
          groupes[index].lignes,
          mode
        ),
      });
    }
  } catch (error) {
    return refuserOuPropager(error);
  }

  if (campagnes.length === 1) {
    return { action, produitsDetail: campagnes[0].produitsDetail, campagnes };
  }
  return { action, campagnes };
}

function deciderConsommationFlash({
  reservation,
  campagne,
  campagnesParId,
  uid,
  commandeId,
  attemptId,
  paymentIntentId,
  montantRecu,
  currency,
  identiteVerifiee,
  campaignIdAttendu,
  documentCampaignId,
}) {
  if (!reservation) {
    return { action: 'refuser', reason: 'Réservation flash absente' };
  }
  if (
    !identiteReservation(reservation, { uid, commandeId, attemptId })
    || currency !== 'eur'
    || !Number.isSafeInteger(montantRecu)
    || reservation.montantCents !== montantRecu
  ) {
    return { action: 'refuser', reason: 'Réservation flash non correspondante' };
  }
  if (identiteVerifiee !== true || !paymentIntentId) {
    return { action: 'refuser', reason: 'Identité du PaymentIntent non vérifiée' };
  }
  if (
    reservation.paymentIntentId
    && String(reservation.paymentIntentId) !== String(paymentIntentId)
  ) {
    return { action: 'refuser', reason: 'PaymentIntent différent de la réservation' };
  }
  if (
    reservation.status === RESERVATION_CONSOMMEE
    && String(reservation.paymentIntentId || '') === String(paymentIntentId)
  ) {
    return { action: 'deja' };
  }
  if (reservation.status !== RESERVATION_RESERVEE) {
    return { action: 'refuser', reason: 'Réservation flash dans un état terminal' };
  }
  return planifierMouvementCompteurs({
    reservation,
    campagne,
    campagnesParId,
    campaignIdAttendu,
    documentCampaignId,
    mode: 'consommer',
  });
}

function deciderLiberationFlash({
  reservation,
  campagne,
  campagnesParId,
  uid,
  commandeId,
  attemptId,
  paymentIntentId,
  montantIntent,
  currency,
  identiteVerifiee,
  campaignIdAttendu,
  documentCampaignId,
  absencePaymentIntentProuvee,
}) {
  if (!reservation) {
    return { action: 'refuser', reason: 'Réservation flash absente' };
  }
  if (
    !identiteReservation(reservation, { uid, commandeId, attemptId })
    || currency !== 'eur'
    || !Number.isSafeInteger(montantIntent)
    || reservation.montantCents !== montantIntent
  ) {
    return { action: 'refuser', reason: 'Réservation flash non correspondante' };
  }
  const absenceProuvee = absencePaymentIntentProuvee === true
    && !reservation.paymentIntentId
    && !paymentIntentId;
  if (!absenceProuvee && (identiteVerifiee !== true || !paymentIntentId)) {
    return { action: 'refuser', reason: 'Identité du PaymentIntent non vérifiée' };
  }
  if (
    reservation.paymentIntentId
    && String(reservation.paymentIntentId) !== String(paymentIntentId)
  ) {
    return { action: 'refuser', reason: 'PaymentIntent différent de la réservation' };
  }
  if (
    reservation.status === RESERVATION_LIBEREE
    && (
      !reservation.paymentIntentId
      || String(reservation.paymentIntentId) === String(paymentIntentId)
    )
  ) {
    return { action: 'deja' };
  }
  if (reservation.status !== RESERVATION_RESERVEE) {
    return { action: 'refuser', reason: 'Réservation flash dans un état terminal' };
  }
  return planifierMouvementCompteurs({
    reservation,
    campagne,
    campagnesParId,
    campaignIdAttendu,
    documentCampaignId,
    mode: 'liberer',
  });
}

module.exports = {
  STATUT_BROUILLON,
  STATUT_FERMEE,
  RESERVATION_RESERVEE,
  RESERVATION_CONSOMMEE,
  RESERVATION_LIBEREE,
  calculerQuantiteDisponible,
  validerProduitsCampagne,
  reponsePublicationFlashDesactivee,
  construireProjectionActiveSale,
  creerCampagneBrouillon,
  archiverCampagne,
  publierCampagneBrouillon,
  retirerProjectionFlash,
  listerCampagnes,
  lireCampagne,
  articleRevendiqueFlash,
  centimesPrixFlash,
  verifierCampagnePayable,
  trouverLigneCampagne,
  preparerReservationFlash,
  reservationCompatibleAvecPaiement,
  normaliserGroupesReservation,
  empreinteGroupes,
  reservationCompatibleAvecGroupes,
  deciderConsommationFlash,
  deciderLiberationFlash,
};
