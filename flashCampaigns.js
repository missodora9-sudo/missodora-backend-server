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
    .filter((ligne) => quantiteDisponibleSiCoherente(ligne) !== null)
    .map((ligne) => ({
      productId: ligne.productId,
      contenance: ligne.contenance,
      prixFlash: ligne.prixFlash,
      flashId: typeof ligne.flashId === 'string' ? ligne.flashId : null,
      quantiteDisponible: quantiteDisponibleSiCoherente(ligne),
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

const RAISON_EXPIREE = 'expired';
const RAISON_QUOTA = 'quota';

function instantDepuisDate(date) {
  if (!(date instanceof Date)) return null;
  const ms = date.getTime();
  if (!Number.isSafeInteger(ms) || ms < 0) return null;
  return ms;
}

function instantDepuisSecondes(seconds, nanoseconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
  if (!Number.isSafeInteger(nanoseconds) || nanoseconds < 0 || nanoseconds >= 1_000_000_000) {
    return null;
  }
  const millisDansLaSeconde = Math.floor(nanoseconds / 1_000_000);
  if (seconds > Math.floor((Number.MAX_SAFE_INTEGER - millisDansLaSeconde) / 1000)) {
    return null;
  }
  const ms = seconds * 1000 + millisDansLaSeconde;
  if (!Number.isSafeInteger(ms) || ms < 0) return null;
  return ms;
}

function instantSuivi(valeur) {
  if (typeof valeur === 'number' && Number.isSafeInteger(valeur) && valeur >= 0) {
    return valeur;
  }
  if (valeur instanceof Date) {
    return instantDepuisDate(valeur);
  }
  if (!valeur || typeof valeur !== 'object' || Array.isArray(valeur)) {
    return null;
  }
  if (typeof valeur.toDate === 'function') {
    try {
      return instantDepuisDate(valeur.toDate());
    } catch {
      return null;
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(valeur, 'seconds')
    && Object.prototype.hasOwnProperty.call(valeur, 'nanoseconds')
  ) {
    return instantDepuisSecondes(valeur.seconds, valeur.nanoseconds);
  }
  return null;
}

function ligneQuotaCoherente(ligne) {
  if (!ligne || typeof ligne !== 'object' || Array.isArray(ligne)) return false;
  for (const champ of ['quotaInitial', 'quantiteReservee', 'quantiteConsommee']) {
    if (!Number.isSafeInteger(ligne[champ]) || ligne[champ] < 0) return false;
  }
  return ligne.quantiteReservee + ligne.quantiteConsommee <= ligne.quotaInitial;
}

function quantiteDisponibleSiCoherente(ligne) {
  if (!ligneQuotaCoherente(ligne)) return null;
  return calculerQuantiteDisponible(ligne);
}

function campagnePublieeActive(campagne) {
  return Boolean(
    campagne
    && typeof campagne === 'object'
    && !Array.isArray(campagne)
    && campagne.status === STATUT_ACTIVE
    && campagne.published === true
  );
}

function lignesDisponibles(campagne) {
  const lignes = campagne?.produitsDetail;
  if (!Array.isArray(lignes) || lignes.length === 0) return null;
  const disponibles = [];
  for (const ligne of lignes) {
    const disponible = quantiteDisponibleSiCoherente(ligne);
    if (disponible === null) return null;
    disponibles.push(disponible);
  }
  return disponibles;
}

function campagneEpuisee(campagne) {
  const disponibles = lignesDisponibles(campagne);
  if (!disponibles) return false;
  return disponibles.every((disponible) => disponible === 0);
}

function campagneADuDisponible(campagne) {
  const disponibles = lignesDisponibles(campagne);
  if (!disponibles) return false;
  return disponibles.some((disponible) => disponible > 0);
}

function clotureQuotaLevee(campagne) {
  if (!campagne || campagne.saleCloseReason !== RAISON_QUOTA) return false;
  const fermee = instantSuivi(campagne.saleClosedAt);
  const rouverte = instantSuivi(campagne.saleReopenedAt);
  if (fermee === null || rouverte === null) return false;
  return rouverte > fermee;
}

function clotureEnVigueur(campagne) {
  if (!campagne || campagne.saleClosedAt === undefined || campagne.saleClosedAt === null) {
    return false;
  }
  if (instantSuivi(campagne.saleClosedAt) === null) return true;
  return !clotureQuotaLevee(campagne);
}

function campagneVendable(campagne, maintenantMs) {
  const instant = instantSuivi(maintenantMs);
  if (instant === null) return false;
  if (!campagnePublieeActive(campagne)) return false;
  if (campagneExpiree(campagne, instant)) return false;
  if (clotureEnVigueur(campagne)) return false;
  return campagneADuDisponible(campagne);
}

const LIBELLE_EPUISEE_ATTENTE = 'Épuisée – paiement(s) en attente de confirmation';
const LIBELLE_EXPIREE_ATTENTE = 'Expirée – paiement(s) en attente de confirmation';

function quantiteReserveePositive(campagne) {
  const lignes = Array.isArray(campagne?.produitsDetail) ? campagne.produitsDetail : [];
  return lignes.some((ligne) => (
    Number.isSafeInteger(ligne?.quantiteReservee) && ligne.quantiteReservee > 0
  ));
}

function classerCampagne(campagne, maintenantMs) {
  if (!campagnePublieeActive(campagne)) {
    return { espace: 'encours', libelle: null };
  }

  const instant = instantSuivi(maintenantMs);
  if (instant !== null && campagneExpiree(campagne, instant)) {
    return {
      espace: 'historique',
      libelle: quantiteReserveePositive(campagne) ? LIBELLE_EXPIREE_ATTENTE : null,
    };
  }

  if (campagneVendable(campagne, maintenantMs)) {
    return { espace: 'encours', libelle: null };
  }

  if (campagneEpuisee(campagne) && instant !== null && !campagneExpiree(campagne, instant)) {
    return {
      espace: 'encours',
      libelle: quantiteReserveePositive(campagne) ? LIBELLE_EPUISEE_ATTENTE : null,
    };
  }

  return { espace: 'historique', libelle: null };
}

function campagneVisibleBoutique(campagne, maintenantMs) {
  const instant = instantSuivi(maintenantMs);
  if (instant === null) return false;
  if (!campagnePublieeActive(campagne)) return false;
  if (campagneExpiree(campagne, instant)) return false;
  return lignesDisponibles(campagne) !== null;
}

function reouvertureValable(campagne, maintenantMs) {
  const instant = instantSuivi(maintenantMs);
  if (instant === null) return false;
  if (!campagnePublieeActive(campagne)) return false;
  if (campagneExpiree(campagne, instant)) return false;
  if (!campagne || campagne.saleCloseReason !== RAISON_QUOTA) return false;
  if (instantSuivi(campagne.saleClosedAt) === null) return false;
  if (clotureQuotaLevee(campagne)) return false;
  return campagneADuDisponible(campagne);
}

function deciderClotureOuReouverture(campagne, maintenantMs) {
  const aucune = { action: 'aucune', reason: null };
  const instant = instantSuivi(maintenantMs);
  if (instant === null || !campagnePublieeActive(campagne)) return aucune;

  if (campagneExpiree(campagne, instant)) {
    const fermee = instantSuivi(campagne.saleClosedAt);
    const rouverte = instantSuivi(campagne.saleReopenedAt);
    if (campagne.saleCloseReason === RAISON_EXPIREE && fermee !== null) {
      if (rouverte !== null && rouverte > fermee) {
        return { action: 'cloturer', reason: RAISON_EXPIREE };
      }
      return aucune;
    }
    return { action: 'cloturer', reason: RAISON_EXPIREE };
  }

  if (campagneEpuisee(campagne)) {
    const fermeePourQuota = campagne.saleCloseReason === RAISON_QUOTA
      && instantSuivi(campagne.saleClosedAt) !== null
      && !clotureQuotaLevee(campagne);
    if (fermeePourQuota) return aucune;
    if (campagne.saleCloseReason === RAISON_EXPIREE && instantSuivi(campagne.saleClosedAt) !== null) {
      return aucune;
    }
    return { action: 'cloturer', reason: RAISON_QUOTA };
  }

  if (reouvertureValable(campagne, instant)) {
    return { action: 'rouvrir', reason: RAISON_QUOTA };
  }

  return aucune;
}

function instantStrictementApres(precedent, maintenantMs) {
  const instant = instantSuivi(maintenantMs);
  if (instant === null) return null;
  if (precedent === null) return instant;
  if (instant > precedent) return instant;
  if (precedent >= Number.MAX_SAFE_INTEGER) return null;
  return precedent + 1;
}

function champsSuiviApresMouvement(campagne, produitsDetail, maintenantMs) {
  if (!campagne || typeof campagne !== 'object' || Array.isArray(campagne)) return null;
  const decision = deciderClotureOuReouverture(
    { ...campagne, produitsDetail },
    maintenantMs
  );
  if (decision.action === 'cloturer') {
    const horodatage = instantStrictementApres(
      instantSuivi(campagne.saleReopenedAt),
      maintenantMs
    );
    if (horodatage === null) return null;
    return {
      saleClosedAt: new Date(horodatage),
      saleCloseReason: decision.reason,
    };
  }
  if (decision.action === 'rouvrir') {
    const horodatage = instantStrictementApres(
      instantSuivi(campagne.saleClosedAt),
      maintenantMs
    );
    if (horodatage === null) return null;
    return {
      saleReopenedAt: new Date(horodatage),
      leverMasquage: true,
    };
  }
  return null;
}

function effetProjectionBoutique({
  campaignId,
  campagne,
  produitsDetail,
  suivi,
  maintenantMs,
  mode: _mode,
}) {
  const id = typeof campaignId === 'string' ? campaignId.trim() : '';
  if (!id || id === 'active_sale') return null;
  if (!campagne || typeof campagne !== 'object' || Array.isArray(campagne)) return null;

  const vue = { ...campagne, produitsDetail };
  const instant = instantSuivi(maintenantMs);
  const suiviObjet = suivi && typeof suivi === 'object' && !Array.isArray(suivi) ? suivi : null;
  const rouverte = Boolean(
    suiviObjet
    && suiviObjet.leverMasquage === true
    && suiviObjet.saleReopenedAt != null
  );
  const cloturee = Boolean(
    suiviObjet
    && suiviObjet.saleClosedAt != null
    && (suiviObjet.saleCloseReason === 'quota' || suiviObjet.saleCloseReason === 'expired')
  );
  const expiree = instant !== null && campagneExpiree(vue, instant);
  const clotureExpiree = Boolean(
    cloturee && suiviObjet && suiviObjet.saleCloseReason === 'expired'
  );

  if (expiree || clotureExpiree || !campagnePublieeActive(vue)) {
    return { action: 'retirer' };
  }
  if (rouverte) return { action: 'creer' };
  return { action: 'actualiser' };
}

function preparerEtatProjection({
  campaignId,
  existe,
  campagne,
  produitsDetail,
  suivi,
  maintenantMs,
  mode,
}) {
  const id = typeof campaignId === 'string' ? campaignId.trim() : '';
  if (!id || id === 'active_sale') return null;
  const decision = effetProjectionBoutique({
    campaignId: id,
    campagne,
    produitsDetail,
    suivi,
    maintenantMs,
    mode,
  });
  if (!decision) return { existe: existe === true, effet: null };
  if (decision.action === 'retirer') {
    if (existe === true) {
      return { existe: true, effet: 'retirer' };
    }
    return { existe: false, effet: null };
  }

  const projection = construireProjectionActiveSale({
    ...campagne,
    campaignId: id,
    produitsDetail,
  });
  if (decision.action === 'creer') {
    if (existe === true) {
      return { existe: true, effet: 'actualiser', projection };
    }
    return { existe: false, effet: 'creer', projection };
  }
  if (existe === true) {
    return { existe: true, effet: 'actualiser', projection };
  }
  const vue = { ...campagne, campaignId: id, produitsDetail };
  if (campagneVisibleBoutique(vue, maintenantMs)) {
    return { existe: false, effet: 'creer', projection };
  }
  return { existe: false, effet: null };
}

function projectionPubliqueIdentique(actuelle, attendue) {
  if (!actuelle || typeof actuelle !== 'object' || Array.isArray(actuelle)) return false;
  if (actuelle.campaignId !== attendue.campaignId) return false;
  if (actuelle.endTimestamp !== attendue.endTimestamp) return false;
  const lignesActuelles = Array.isArray(actuelle.produitsDetail) ? actuelle.produitsDetail : null;
  const lignesAttendues = Array.isArray(attendue.produitsDetail) ? attendue.produitsDetail : null;
  if (!lignesActuelles || !lignesAttendues || lignesActuelles.length !== lignesAttendues.length) {
    return false;
  }
  return lignesAttendues.every((ligne, index) => {
    const actuelleLigne = lignesActuelles[index] || {};
    return actuelleLigne.productId === ligne.productId
      && actuelleLigne.contenance === ligne.contenance
      && actuelleLigne.prixFlash === ligne.prixFlash
      && (actuelleLigne.flashId || null) === (ligne.flashId || null)
      && actuelleLigne.quantiteDisponible === ligne.quantiteDisponible
      && actuelleLigne.quotaInitial === undefined
      && actuelleLigne.quantiteReservee === undefined
      && actuelleLigne.quantiteConsommee === undefined;
  });
}

async function reconcilierProjectionsPubliques({ db, adminUid, maintenantMs }) {
  exigerAdminUid(adminUid);
  const instant = maintenantMs === undefined ? Date.now() : instantSuivi(maintenantMs);
  if (instant === null) {
    throw erreur(400, 'DUREE_INVALIDE', 'Horodatage de réconciliation illisible.');
  }

  const snap = await db.collection('flash_sale_campaigns').get();
  const candidates = [];
  for (const docSnap of snap.docs) {
    if (docSnap.id === 'active_sale') continue;
    candidates.push(docSnap.id);
  }

  let creees = 0;
  let actualisees = 0;
  let inchangees = 0;
  let ignorees = 0;
  const erreurs = [];

  for (const id of candidates) {
    try {
      const resultat = await db.runTransaction(async (transaction) => {
        const campagneRef = db.collection('flash_sale_campaigns').doc(id);
        const projectionRef = db.collection('flash_sales').doc(id);
        const campagneSnap = await transaction.get(campagneRef);
        const projectionSnap = await transaction.get(projectionRef);
        if (!campagneSnap.exists) {
          return { action: 'ignoree' };
        }
        const campagne = campagneSnap.data() || {};
        if (!campagneVisibleBoutique(campagne, instant)) {
          return { action: 'ignoree' };
        }
        const projection = construireProjectionActiveSale({
          ...campagne,
          campaignId: campagne.campaignId || id,
        });
        if (!projectionSnap.exists) {
          transaction.create(projectionRef, projection);
          return { action: 'creee' };
        }
        if (projectionPubliqueIdentique(projectionSnap.data(), projection)) {
          return { action: 'inchangee' };
        }
        transaction.set(projectionRef, projection);
        return { action: 'actualisee' };
      });
      if (resultat.action === 'creee') creees += 1;
      else if (resultat.action === 'actualisee') actualisees += 1;
      else if (resultat.action === 'inchangee') inchangees += 1;
      else ignorees += 1;
    } catch (error) {
      erreurs.push({
        campaignId: id,
        code: typeof error?.code === 'string' ? error.code : 'RECONCILIATION_PROJECTION_ECHOUEE',
        message: typeof error?.message === 'string' ? error.message : 'Réconciliation de projection impossible.',
      });
    }
  }

  return {
    examinees: candidates.length,
    creees,
    actualisees,
    inchangees,
    ignorees,
    erreurs,
    complete: erreurs.length === 0,
  };
}

function reponseReconciliationProjections(resultat) {
  const complete = resultat?.complete === true
    && Array.isArray(resultat.erreurs)
    && resultat.erreurs.length === 0;
  return {
    status: complete ? 200 : 207,
    body: {
      success: complete,
      complete,
      examinees: resultat.examinees,
      creees: resultat.creees,
      actualisees: resultat.actualisees,
      inchangees: resultat.inchangees,
      ignorees: resultat.ignorees,
      erreurs: resultat.erreurs,
    },
  };
}

function campagneVuePourReservation(campagne, produitsDetail, maintenantMs) {
  if (!campagne || typeof campagne !== 'object' || Array.isArray(campagne)) return campagne;
  const libereeDansCetteTransaction = produitsDetail != null
    && produitsDetail !== campagne.produitsDetail;
  if (!libereeDansCetteTransaction) return campagne;
  const vue = { ...campagne, produitsDetail };
  if (deciderClotureOuReouverture(vue, maintenantMs).action !== 'rouvrir') return vue;
  const horodatage = instantStrictementApres(instantSuivi(campagne.saleClosedAt), maintenantMs);
  if (horodatage === null) return vue;
  return { ...vue, saleReopenedAt: new Date(horodatage) };
}

function entreePlanCampagne(campaignId, produitsDetail, campagne, maintenantMs) {
  const entree = { campaignId, produitsDetail };
  const suivi = champsSuiviApresMouvement(campagne, produitsDetail, maintenantMs);
  if (suivi) entree.suivi = suivi;
  return entree;
}

function origineReservation(campaignId, campagnesParId, campagneNouvelle, campagneAncienne) {
  const lue = campagneFournie(campaignId, null, campagnesParId);
  if (lue) return lue;
  if (campagneNouvelle && String(campagneNouvelle.campaignId || '') === String(campaignId)) {
    return campagneNouvelle;
  }
  if (campagneAncienne && String(campagneAncienne.campaignId || '') === String(campaignId)) {
    return campagneAncienne;
  }
  return null;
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
  try {
    verifierCampagnePayable(campagne, maintenantMs);
    return true;
  } catch (error) {
    if (error && error.code) return false;
    throw error;
  }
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

    if (campagne.produitsDetail.every((ligne) => ligne?.quotaInitial === 0)) {
      throw erreur(
        409,
        'CAMPAGNE_SANS_QUOTA',
        'Une campagne dont tous les quotas sont à zéro ne peut pas être publiée.'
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

function campagneArchiveeHistorique(campagne) {
  return Boolean(campagne && campagne.historyArchived === true);
}

function campagneTermineePourHistorique(campagne, maintenantMs) {
  if (!campagne || typeof campagne !== 'object' || Array.isArray(campagne)) {
    return false;
  }

  if (campagne.status === STATUT_FERMEE && campagne.published !== true) {
    return true;
  }

  const instant = instantSuivi(maintenantMs);
  if (instant === null || !campagnePublieeActive(campagne)) {
    return false;
  }

  if (campagneExpiree(campagne, instant)) {
    return true;
  }

  return false;
}

function motifRefusRetraitHistorique(campagne, maintenantMs) {
  if (campagne && campagne.status === STATUT_BROUILLON) {
    return 'Une campagne future ou non publiée ne peut pas être retirée de l\'historique.';
  }
  if (campagneVendable(campagne, maintenantMs)) {
    return 'Une campagne en cours ne peut pas être retirée de l\'historique.';
  }
  if (quantiteReserveePositive(campagne) && !campagneExpiree(campagne, instantSuivi(maintenantMs))) {
    return 'Cette campagne a encore des paiements en attente. Elle ne peut pas être retirée de l\'historique.';
  }
  return 'Seule une campagne terminée peut être retirée de l\'historique.';
}

async function listerCampagnes({ db, adminUid }) {
  exigerAdminUid(adminUid);

  const snap = await db.collection('flash_sale_campaigns').get();
  return snap.docs
    .map((docSnap) => docSnap.data())
    .filter((campagne) => !campagneArchiveeHistorique(campagne));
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

async function retirerCampagneHistorique({ db, adminUid, campaignId, maintenantMs }) {
  const historyArchivedBy = exigerAdminUid(adminUid);
  const id = typeof campaignId === 'string' ? campaignId.trim() : '';

  if (!id) {
    throw erreur(400, 'CAMPAGNE_ID_REQUIS', 'Identifiant de campagne obligatoire.');
  }

  const instant = maintenantMs === undefined ? Date.now() : instantSuivi(maintenantMs);
  if (instant === null) {
    throw erreur(400, 'DUREE_INVALIDE', 'Horodatage de retrait illisible.');
  }

  const ref = db.collection('flash_sale_campaigns').doc(id);

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);

    if (!snap.exists) {
      throw erreur(404, 'CAMPAGNE_INTROUVABLE', 'Campagne introuvable.');
    }

    const campagne = snap.data();

    if (campagneArchiveeHistorique(campagne)) {
      return { campagne, dejaArchivee: true };
    }

    if (!campagneTermineePourHistorique(campagne, instant)) {
      throw erreur(
        409,
        'CAMPAGNE_NON_TERMINEE',
        motifRefusRetraitHistorique(campagne, instant)
      );
    }

    const maj = {
      historyArchived: true,
      historyArchivedAt: new Date(),
      historyArchivedBy,
      updatedAt: new Date(),
    };

    transaction.update(ref, maj);

    return {
      campagne: { ...campagne, ...maj },
      dejaArchivee: false,
    };
  });
}

function preparerClotureExpiration(campagne, maintenantMs) {
  const instant = instantSuivi(maintenantMs);
  const aucuneEcriture = {
    ecrire: false,
    supprimerProjection: false,
    saleClosedAt: null,
    saleCloseReason: null,
  };
  if (instant === null) return aucuneEcriture;
  if (!campagnePublieeActive(campagne) || !campagneExpiree(campagne, instant)) {
    return aucuneEcriture;
  }

  const decision = deciderClotureOuReouverture(campagne, instant);
  const suivi = champsSuiviApresMouvement(campagne, campagne.produitsDetail, instant);
  const ecrire = decision.action === 'cloturer'
    && decision.reason === RAISON_EXPIREE
    && Boolean(suivi)
    && suivi.saleCloseReason === RAISON_EXPIREE
    && suivi.saleClosedAt != null;

  return {
    ecrire,
    supprimerProjection: true,
    saleClosedAt: ecrire ? suivi.saleClosedAt : null,
    saleCloseReason: ecrire ? RAISON_EXPIREE : null,
  };
}

const MARQUE_ANOMALIE_PROGRAMMATION = Symbol('anomalieProgrammationReconciliation');
const MARQUE_REJET_FIRESTORE = Symbol('rejetExecutionFirestore');

function decrireEchecReconciliation(campaignId, error) {
  const code = typeof error?.code === 'string' && error.code.trim() !== ''
    ? error.code.trim()
    : 'RECONCILIATION_ECHOUEE';
  const message = typeof error?.message === 'string' && error.message.trim() !== ''
    ? error.message
    : 'La réconciliation de cette campagne a échoué.';
  return { campaignId, code, message };
}

function anomalieProgrammation(error) {
  return error instanceof TypeError
    || error instanceof ReferenceError
    || error instanceof RangeError
    || error instanceof SyntaxError
    || error?.code === 'LECTURE_APRES_ECRITURE';
}

function marquerErreur(error, marque) {
  if (error && typeof error === 'object') {
    error[marque] = true;
    return error;
  }
  const enveloppe = new Error('Anomalie de programmation pendant la réconciliation.');
  enveloppe[marque] = true;
  enveloppe.cause = error;
  return enveloppe;
}

function operationsReconciliation(transaction) {
  async function executer(appel) {
    try {
      return await appel();
    } catch (error) {
      if (anomalieProgrammation(error) || error?.[MARQUE_ANOMALIE_PROGRAMMATION] === true) {
        throw marquerErreur(error, MARQUE_ANOMALIE_PROGRAMMATION);
      }
      throw marquerErreur(error, MARQUE_REJET_FIRESTORE);
    }
  }

  return {
    get(ref) {
      return executer(() => transaction.get(ref));
    },
    update(ref, data) {
      return executer(() => transaction.update(ref, data));
    },
    delete(ref) {
      return executer(() => transaction.delete(ref));
    },
  };
}

function reponseReconciliationExpiree(resultat) {
  const complete = resultat?.complete === true
    && Array.isArray(resultat.erreurs)
    && resultat.erreurs.length === 0;
  return {
    status: complete ? 200 : 207,
    body: {
      success: complete,
      complete,
      examinees: resultat.examinees,
      cloturees: resultat.cloturees,
      projectionsSupprimees: resultat.projectionsSupprimees,
      erreurs: resultat.erreurs,
    },
  };
}

async function reconcilierCampagnesExpirees({ db, adminUid, maintenantMs }) {
  exigerAdminUid(adminUid);
  const instant = maintenantMs === undefined ? Date.now() : instantSuivi(maintenantMs);
  if (instant === null) {
    throw erreur(400, 'DUREE_INVALIDE', 'Horodatage de réconciliation illisible.');
  }

  const snap = await db.collection('flash_sale_campaigns').get();
  const candidates = [];
  for (const docSnap of snap.docs) {
    if (docSnap.id === 'active_sale') continue;
    const data = docSnap.data() || {};
    if (!campagnePublieeActive(data) || !campagneExpiree(data, instant)) continue;
    candidates.push(docSnap.id);
  }

  let cloturees = 0;
  let projectionsSupprimees = 0;
  const erreurs = [];
  for (const id of candidates) {
    try {
      const resultat = await db.runTransaction(async (transaction) => {
        const ops = operationsReconciliation(transaction);
        try {
          const campagneRef = db.collection('flash_sale_campaigns').doc(id);
          const projectionRef = db.collection('flash_sales').doc(id);
          const campagneSnap = await ops.get(campagneRef);
          const projectionSnap = await ops.get(projectionRef);
          if (!campagneSnap.exists) {
            return { cloturee: false, projectionSupprimee: false };
          }

          const preparation = preparerClotureExpiration(campagneSnap.data(), instant);
          let cloturee = false;
          if (preparation.ecrire) {
            await ops.update(campagneRef, {
              saleClosedAt: preparation.saleClosedAt,
              saleCloseReason: preparation.saleCloseReason,
              updatedAt: new Date(instant),
            });
            cloturee = true;
          }
          let projectionSupprimee = false;
          if (preparation.supprimerProjection && projectionSnap.exists === true) {
            await ops.delete(projectionRef);
            projectionSupprimee = true;
          }
          return { cloturee, projectionSupprimee };
        } catch (error) {
          if (
            error?.[MARQUE_REJET_FIRESTORE] === true
            || error?.[MARQUE_ANOMALIE_PROGRAMMATION] === true
          ) {
            throw error;
          }
          throw marquerErreur(error, MARQUE_ANOMALIE_PROGRAMMATION);
        }
      });
      if (resultat.cloturee) cloturees += 1;
      if (resultat.projectionSupprimee) projectionsSupprimees += 1;
    } catch (error) {
      if (error?.[MARQUE_ANOMALIE_PROGRAMMATION] === true) throw error;
      erreurs.push(decrireEchecReconciliation(id, error));
    }
  }

  return {
    examinees: candidates.length,
    cloturees,
    projectionsSupprimees,
    erreurs,
    complete: erreurs.length === 0,
  };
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
  if (clotureEnVigueur(campagne) || !campagneADuDisponible(campagne)) {
    throw erreur(409, 'CAMPAGNE_EPUISEE', 'Cette campagne flash est épuisée.');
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
      const base = campagne
        ? (campagnesMaj.get(groupe.campaignId) || campagne.produitsDetail)
        : null;
      try {
        verifierCampagnePayable(
          campagneVuePourReservation(campagne, base, maintenantMs),
          maintenantMs
        );
      } catch (error) {
        return echecPreparation(error);
      }
      if (!campagne || String(campagne.campaignId) !== String(groupe.campaignId)) {
        return echecReservation(409, 'CAMPAGNE_NON_PAYABLE', 'La campagne flash ne correspond pas au calcul.');
      }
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
    campagnes: [...campagnesMaj.entries()].map(([campaignId, produitsDetail]) => (
      entreePlanCampagne(
        campaignId,
        produitsDetail,
        campagneDejaLue(campagnesParId, campaignId),
        maintenantMs
      )
    )),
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
    const baseReservation = campagneNouvelle
      ? (campagnesMaj.get(flash.campaignId) || campagneNouvelle.produitsDetail)
      : null;
    try {
      verifierCampagnePayable(
        campagneVuePourReservation(campagneNouvelle, baseReservation, maintenantMs),
        maintenantMs
      );
    } catch (error) {
      return echecReservation(error.status || 409, error.code || 'CAMPAGNE_NON_PAYABLE', error.message);
    }
    if (!campagneNouvelle || String(campagneNouvelle.campaignId) !== String(flash.campaignId)) {
      return echecReservation(409, 'CAMPAGNE_NON_PAYABLE', 'La campagne flash ne correspond pas au calcul.');
    }
    const base = baseReservation;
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
    campagnes: [...campagnesMaj.entries()].map(([campaignId, produitsDetail]) => (
      entreePlanCampagne(
        campaignId,
        produitsDetail,
        origineReservation(campaignId, campagnesParId, campagneNouvelle, campagneAncienne),
        maintenantMs
      )
    )),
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
  maintenantMs,
}) {
  const instant = maintenantMs === undefined ? Date.now() : maintenantMs;
  const action = mode === 'consommer' ? 'consommer' : 'liberer';
  if (!Object.prototype.hasOwnProperty.call(reservation, 'groupes')) {
    if (!identifiantsCampagneIdentiques(reservation, campagne, campaignIdAttendu, documentCampaignId)) {
      return { action: 'refuser', reason: 'Identifiants de campagne incohérents' };
    }
    try {
      const produitsDetail = modifierCompteurs(campagne.produitsDetail, reservation.lignes, mode);
      const entree = entreePlanCampagne(
        String(campagne.campaignId || ''),
        produitsDetail,
        campagne,
        instant
      );
      const resultat = { action, produitsDetail };
      if (entree.suivi) resultat.suivi = entree.suivi;
      return resultat;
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
      campagnes.push(entreePlanCampagne(
        groupes[index].campaignId,
        modifierCompteurs(
          documents[index].produitsDetail,
          groupes[index].lignes,
          mode
        ),
        documents[index],
        instant
      ));
    }
  } catch (error) {
    return refuserOuPropager(error);
  }

  if (campagnes.length === 1) {
    const resultat = { action, produitsDetail: campagnes[0].produitsDetail, campagnes };
    if (campagnes[0].suivi) resultat.suivi = campagnes[0].suivi;
    return resultat;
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
  maintenantMs,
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
    maintenantMs,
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
  maintenantMs,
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
    maintenantMs,
  });
}

module.exports = {
  STATUT_BROUILLON,
  STATUT_FERMEE,
  RESERVATION_RESERVEE,
  RESERVATION_CONSOMMEE,
  RESERVATION_LIBEREE,
  calculerQuantiteDisponible,
  campagneExpiree,
  campagneEpuisee,
  campagneVendable,
  campagneVisibleBoutique,
  classerCampagne,
  reouvertureValable,
  deciderClotureOuReouverture,
  validerProduitsCampagne,
  reponsePublicationFlashDesactivee,
  construireProjectionActiveSale,
  preparerEtatProjection,
  creerCampagneBrouillon,
  archiverCampagne,
  publierCampagneBrouillon,
  retirerProjectionFlash,
  listerCampagnes,
  lireCampagne,
  campagneArchiveeHistorique,
  campagneTermineePourHistorique,
  retirerCampagneHistorique,
  reconcilierCampagnesExpirees,
  reponseReconciliationExpiree,
  reconcilierProjectionsPubliques,
  reponseReconciliationProjections,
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
