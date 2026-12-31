'use strict';

const COLLECTION_SESSIONS = 'sessions_invitees';
const COLLECTION_INDEX_COMMANDES = 'commandes_sessions_invitees';
const COLLECTION_LIMITES = 'limites_sessions_invitees';
const COLLECTION_GENERATIONS = 'generations_identites';
const COLLECTION_GENERATIONS_ACTIVES = 'generations_actives';
const COLLECTION_VERROUS_SUPPRESSION = 'suppressions_en_cours';
const COLLECTION_CLES_COMMANDES_COMPTE = 'cles_commandes_compte';
const CHAMPS_CORPS_COMMANDE_COMPTE = new Set(['clientOrderKey', 'articles']);
const ETAT_GENERATION_ACTIVE = 'active';
const ETAT_GENERATION_SUPPRESSION = 'suppression_en_cours';
const ETAT_GENERATION_SUPPRIMEE = 'supprimee';
const ETAT_GENERATION_ORPHELINE = 'orpheline';
const SCHEMA_VERSION = 1;
const DUREE_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_COMMANDES_PAR_SESSION = 20;
const MAX_ARTICLES = 100;
const LONGUEUR_MAX_CLIENT_ORDER_KEY = 128;
const LONGUEUR_MAX_PRODUCT_ID = 64;
const LONGUEUR_MAX_CONTENANCE = 32;

const STATUT_OUVERTE = 'ouverte';
const STATUT_MIGREE = 'migree';
const STATUT_REVOQUEE = 'revoquee';
const STATUT_EXPIREE = 'expiree';

function lireEntierPositif(nom, defaut) {
  const valeur = Number(process.env[nom]);
  return Number.isSafeInteger(valeur) && valeur > 0 ? valeur : defaut;
}

function creerModuleSessionsInvitees({
  db,
  FieldValue,
  crypto,
  requireUser,
  recalculerMontantCommande,
  trouverProduitsIndisponibles,
  trouverProduitsIndisponiblesTransaction,
  verifierCampagnePayable,
  productById,
  reponseProduitIndisponible,
}) {
  const limiteCreationMax = lireEntierPositif('MISSODORA_LIMITE_INVITE_CREATION_MAX', 30);
  const limiteCreationFenetreMs = lireEntierPositif(
    'MISSODORA_LIMITE_INVITE_CREATION_FENETRE_MS',
    15 * 60 * 1000,
  );
  const limiteRequetesMax = lireEntierPositif('MISSODORA_LIMITE_INVITE_REQUETES_MAX', 180);
  const limiteRequetesFenetreMs = lireEntierPositif(
    'MISSODORA_LIMITE_INVITE_REQUETES_FENETRE_MS',
    15 * 60 * 1000,
  );
  const limiteSecretMax = lireEntierPositif('MISSODORA_LIMITE_INVITE_SECRET_MAX', 20);
  const limiteSecretFenetreMs = lireEntierPositif(
    'MISSODORA_LIMITE_INVITE_SECRET_FENETRE_MS',
    15 * 60 * 1000,
  );

  function maintenantMs() {
    return Date.now();
  }

  function empreinteSha256(valeur) {
    return crypto.createHash('sha256').update(String(valeur), 'utf8').digest('hex');
  }

  function secretsEgaux(secretPresente, secretHashStocke) {
    if (typeof secretPresente !== 'string' || typeof secretHashStocke !== 'string') {
      return false;
    }
    const empreinte = empreinteSha256(secretPresente);
    const gauche = Buffer.from(empreinte, 'hex');
    const droite = Buffer.from(secretHashStocke, 'hex');
    if (gauche.length !== 32 || droite.length !== 32 || gauche.length !== droite.length) {
      return false;
    }
    return crypto.timingSafeEqual(gauche, droite);
  }

  function generationValide(valeur) {
    return /^[a-f0-9]{64}$/.test(String(valeur || ''));
  }

  function incarnationValide(valeur) {
    return /^[a-f0-9]{64}$/.test(String(valeur || ''));
  }

  function preuveAuthCorrespond(data, claimGenerationAuth, claimIncarnationAuth) {
    const generation = String(data && data.generation || '');
    if (!generationValide(generation)) return false;
    if (String(claimGenerationAuth || '') !== generation) return false;
    const incarnationStockee = String(data && data.incarnation || '');
    if (!incarnationStockee) return true;
    if (!incarnationValide(incarnationStockee)) return false;
    return String(claimIncarnationAuth || '') === incarnationStockee;
  }

  function refGenerationActive(uid) {
    return db.collection(COLLECTION_GENERATIONS_ACTIVES).doc(String(uid));
  }

  function refGenerationHistorique(generation) {
    return db.collection(COLLECTION_GENERATIONS).doc(String(generation));
  }

  function erreurGeneration(code) {
    const error = new Error(code);
    error.code = code;
    return error;
  }

  async function lireGenerationActive(uid) {
    if (!uid) return null;
    const snap = await refGenerationActive(uid).get();
    if (!snap.exists) return null;
    const data = snap.data() || {};
    if (String(data.uid || '') !== String(uid) || !generationValide(data.generation)) {
      throw erreurGeneration('GENERATION_INCOHERENTE');
    }
    return {
      uid: String(data.uid),
      generation: String(data.generation),
      etat: String(data.etat || ''),
      creationTime: String(data.creationTime || ''),
      incarnation: String(data.incarnation || ''),
      claimEcrit: data.claimEcrit === true,
    };
  }

  async function initialiserGenerationCompte({
    uid,
    creationTime,
    claimGenerationAuth = '',
    claimIncarnationAuth = '',
    autoriserOrphelinSansPreuve = false,
    exigerCompteVierge = false,
  }) {
    if (!uid || !creationTime) {
      throw erreurGeneration('IDENTITE_INCOMPLETE');
    }
    const refActive = refGenerationActive(uid);
    return db.runTransaction(async (transaction) => {
      const snap = await transaction.get(refActive);
      if (exigerCompteVierge === true) {
        const snapVerrou = await transaction.get(
          db.collection(COLLECTION_VERROUS_SUPPRESSION).doc(String(uid)),
        );
        if (snap.exists || snapVerrou.exists) {
          throw erreurGeneration('COMPTE_NON_VIERGE');
        }
      }
      let historiquePrecedente = null;
      let generationPrecedente = '';
      if (exigerCompteVierge !== true && snap.exists) {
        const data = snap.data() || {};
        if (String(data.uid || '') !== String(uid) || !generationValide(data.generation)) {
          throw erreurGeneration('GENERATION_INCOHERENTE');
        }
        const etat = String(data.etat || '');
        generationPrecedente = String(data.generation);
        if (etat === ETAT_GENERATION_SUPPRESSION) {
          throw erreurGeneration('GENERATION_SUPPRESSION_EN_COURS');
        }
        if (etat === ETAT_GENERATION_ACTIVE) {
          if (preuveAuthCorrespond(data, claimGenerationAuth, claimIncarnationAuth)) {
            return {
              generation: generationPrecedente,
              etat,
              creee: false,
              claimEcrit: data.claimEcrit === true,
              incarnation: String(data.incarnation || ''),
            };
          }
          if (autoriserOrphelinSansPreuve !== true) {
            return {
              attentePreuve: true,
              generation: generationPrecedente,
              etat,
              creee: false,
              claimEcrit: data.claimEcrit === true,
              incarnation: String(data.incarnation || ''),
            };
          }
          historiquePrecedente = await transaction.get(refGenerationHistorique(generationPrecedente));
          if (historiquePrecedente.exists) {
            transaction.update(refGenerationHistorique(generationPrecedente), {
              etat: ETAT_GENERATION_ORPHELINE,
              misAJourLe: FieldValue.serverTimestamp(),
            });
          } else {
            transaction.set(refGenerationHistorique(generationPrecedente), {
              uid,
              generation: generationPrecedente,
              incarnation: String(data.incarnation || ''),
              etat: ETAT_GENERATION_ORPHELINE,
              creationTime: String(data.creationTime || ''),
              claimEcrit: data.claimEcrit === true,
              misAJourLe: FieldValue.serverTimestamp(),
            });
          }
        } else if (etat !== ETAT_GENERATION_SUPPRIMEE && etat !== ETAT_GENERATION_ORPHELINE) {
          throw erreurGeneration('GENERATION_INDISPONIBLE');
        }
      }

      const generation = crypto.randomBytes(32).toString('hex');
      const incarnation = crypto.randomBytes(32).toString('hex');
      const document = {
        uid,
        generation,
        incarnation,
        etat: ETAT_GENERATION_ACTIVE,
        creationTime: String(creationTime),
        claimEcrit: false,
        misAJourLe: FieldValue.serverTimestamp(),
      };
      transaction.set(refActive, document);
      transaction.set(refGenerationHistorique(generation), document);
      return {
        generation,
        incarnation,
        etat: ETAT_GENERATION_ACTIVE,
        creee: true,
        claimEcrit: false,
      };
    });
  }

  async function marquerClaimGenerationEcrit(uid, generationAttendue) {
    const generation = String(generationAttendue || '');
    if (!uid || !generationValide(generation)) throw erreurGeneration('GENERATION_INCOHERENTE');
    const refActive = refGenerationActive(uid);
    return db.runTransaction(async (transaction) => {
      const snap = await transaction.get(refActive);
      if (!snap.exists) throw erreurGeneration('GENERATION_ABSENTE');
      const data = snap.data() || {};
      if (String(data.generation || '') !== generation || String(data.etat || '') !== ETAT_GENERATION_ACTIVE) {
        throw erreurGeneration('GENERATION_INCOHERENTE');
      }
      transaction.update(refActive, {
        claimEcrit: true,
        misAJourLe: FieldValue.serverTimestamp(),
      });
      transaction.set(refGenerationHistorique(generation), {
        claimEcrit: true,
        misAJourLe: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { claimEcrit: true };
    });
  }

  async function verrouillerGenerationSuppression(uid, generationAttendue) {
    const generation = String(generationAttendue || '');
    if (!uid || !generationValide(generation)) return { verrouillee: false };
    const refActive = refGenerationActive(uid);
    return db.runTransaction(async (transaction) => {
      const snap = await transaction.get(refActive);
      if (!snap.exists) throw erreurGeneration('GENERATION_ABSENTE');
      const data = snap.data() || {};
      if (String(data.uid || '') !== String(uid) || String(data.generation || '') !== generation) {
        throw erreurGeneration('GENERATION_INCOHERENTE');
      }
      const etat = String(data.etat || '');
      if (etat === ETAT_GENERATION_SUPPRESSION) return { verrouillee: true };
      if (etat !== ETAT_GENERATION_ACTIVE && etat !== ETAT_GENERATION_ORPHELINE) {
        throw erreurGeneration('GENERATION_INDISPONIBLE');
      }
      transaction.update(refActive, {
        etat: ETAT_GENERATION_SUPPRESSION,
        etatAvantSuppression: etat,
        misAJourLe: FieldValue.serverTimestamp(),
      });
      transaction.set(refGenerationHistorique(generation), {
        uid,
        generation,
        etat: ETAT_GENERATION_SUPPRESSION,
        etatAvantSuppression: etat,
        creationTime: String(data.creationTime || ''),
        misAJourLe: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { verrouillee: true };
    });
  }

  async function restaurerGenerationActive(uid, generationAttendue) {
    const generation = String(generationAttendue || '');
    if (!uid || !generationValide(generation)) return { restauree: false };
    const refActive = refGenerationActive(uid);
    return db.runTransaction(async (transaction) => {
      const snap = await transaction.get(refActive);
      if (!snap.exists) return { restauree: false };
      const data = snap.data() || {};
      if (String(data.generation || '') !== generation) return { restauree: false };
      if (String(data.etat || '') !== ETAT_GENERATION_SUPPRESSION) return { restauree: false };
      const etatRestaure = String(data.etatAvantSuppression || '') === ETAT_GENERATION_ORPHELINE
        ? ETAT_GENERATION_ORPHELINE
        : ETAT_GENERATION_ACTIVE;
      transaction.update(refActive, {
        etat: etatRestaure,
        misAJourLe: FieldValue.serverTimestamp(),
      });
      transaction.set(refGenerationHistorique(generation), {
        etat: etatRestaure,
        misAJourLe: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { restauree: true };
    });
  }

  async function marquerGenerationSupprimee(uid, generationAttendue) {
    const generation = String(generationAttendue || '');
    if (!generationValide(generation)) return { supprimee: false };
    const refActive = uid ? refGenerationActive(uid) : null;
    return db.runTransaction(async (transaction) => {
      const histRef = refGenerationHistorique(generation);
      const histSnap = await transaction.get(histRef);
      const activeSnap = refActive ? await transaction.get(refActive) : null;
      if (histSnap.exists) {
        transaction.set(histRef, {
          etat: ETAT_GENERATION_SUPPRIMEE,
          misAJourLe: FieldValue.serverTimestamp(),
        }, { merge: true });
      }
      if (activeSnap && activeSnap.exists) {
        const data = activeSnap.data() || {};
        if (String(data.generation || '') === generation) {
          transaction.update(refActive, {
            etat: ETAT_GENERATION_SUPPRIMEE,
            misAJourLe: FieldValue.serverTimestamp(),
          });
        }
      }
      return { supprimee: true };
    });
  }

  function identifiantSur(valeur, longueurMax) {
    if (typeof valeur !== 'string') return false;
    const identifiant = valeur.trim();
    if (!identifiant || identifiant.length > longueurMax) return false;
    if (identifiant.includes('/') || identifiant === '.' || identifiant === '..') return false;
    if (/^__.*__$/.test(identifiant)) return false;
    return /^[A-Za-z0-9._-]+$/.test(identifiant);
  }

  function lireSecretDepuisRequete(req) {
    const sessionId = String(req.get('X-Guest-Session-Id') || '').trim();
    const secret = String(req.get('X-Guest-Session-Secret') || '');
    return { sessionId, secret };
  }

  function adresseConnexion(req) {
    const adresse = String(req.socket?.remoteAddress || '').trim();
    return adresse || 'inconnu';
  }

  function expiresAtMs(session) {
    const valeur = session?.expiresAt;
    if (!valeur) return 0;
    if (typeof valeur.toMillis === 'function') return valeur.toMillis();
    if (valeur instanceof Date) return valeur.getTime();
    const parsed = new Date(valeur).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function sessionExpiree(session, maintenant) {
    const expiration = expiresAtMs(session);
    return expiration <= 0 || expiration <= maintenant;
  }

  function nouvelIdentifiantSession() {
    return crypto.randomBytes(16).toString('hex');
  }

  function nouveauSecretSession() {
    return crypto.randomBytes(32).toString('hex');
  }

  function nouvelIdentifiantCommandeInvitee() {
    return `GST-${crypto.randomBytes(16).toString('hex')}`;
  }

  function nouvelIdentifiantCommandeMigree() {
    return `CMD-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  }

  function articleRevendiqueFlashCanonique(article) {
    return article.estVenteFlash === true || Boolean(article.campaignId);
  }

  function canoniserArticles(articles) {
    if (!Array.isArray(articles)) {
      return { ok: false, status: 400, error: 'ARTICLES_INVALIDES', message: 'Articles invalides' };
    }
    const canoniques = [];
    for (const article of articles) {
      if (!article || typeof article !== 'object' || Array.isArray(article)) {
        return { ok: false, status: 400, error: 'ARTICLE_INVALIDE', message: 'Article invalide' };
      }
      if (typeof article.productId !== 'string' && typeof article.id !== 'string') {
        return { ok: false, status: 400, error: 'ARTICLE_INVALIDE', message: 'Identifiant produit invalide' };
      }
      const productId = String(article.productId || article.id || '')
        .trim()
        .replace(/-\d+ml$/i, '');
      if (!identifiantSur(productId, LONGUEUR_MAX_PRODUCT_ID)) {
        return { ok: false, status: 400, error: 'ARTICLE_INVALIDE', message: 'Identifiant produit invalide' };
      }
      if (typeof article.contenance !== 'string' || !article.contenance.trim()) {
        return { ok: false, status: 400, error: 'CONTENANCE_MANQUANTE', message: 'Contenance invalide' };
      }
      const contenance = article.contenance.trim();
      if (contenance.length > LONGUEUR_MAX_CONTENANCE) {
        return { ok: false, status: 400, error: 'CONTENANCE_MANQUANTE', message: 'Contenance invalide' };
      }
      if (!Object.prototype.hasOwnProperty.call(article, 'quantite')) {
        return { ok: false, status: 400, error: 'QUANTITE_INVALIDE', message: 'Quantité obligatoire' };
      }
      if (
        typeof article.quantite !== 'number'
        || !Number.isSafeInteger(article.quantite)
        || article.quantite < 1
      ) {
        return { ok: false, status: 400, error: 'QUANTITE_INVALIDE', message: 'Quantité invalide' };
      }
      const campaignId = typeof article.campaignId === 'string' ? article.campaignId.trim() : '';
      const flashId = typeof article.flashId === 'string' ? article.flashId.trim() : '';
      canoniques.push({
        productId,
        contenance,
        quantite: article.quantite,
        estVenteFlash: article.estVenteFlash === true,
        campaignId,
        flashId,
      });
    }
    return { ok: true, articles: canoniques };
  }

  function empreinteContenu(articlesCanoniques) {
    return empreinteSha256(JSON.stringify(articlesCanoniques));
  }

  function articlesPourStockage(articlesCanoniques, detail) {
    const indexDetail = new Map();
    for (const ligne of Array.isArray(detail) ? detail : []) {
      if (!ligne || typeof ligne !== 'object') continue;
      const flash = ligne.source === 'flash';
      const cle = `${ligne.productId}::${ligne.contenance}::${flash ? 'flash' : 'normal'}`;
      if (!indexDetail.has(cle)) indexDetail.set(cle, ligne);
    }

    return articlesCanoniques.map((article) => {
      const flash = articleRevendiqueFlashCanonique(article);
      const ligne = indexDetail.get(
        `${article.productId}::${article.contenance}::${flash ? 'flash' : 'normal'}`,
      );
      const produit = productById.get(article.productId);
      const stocke = {
        id: article.productId,
        productId: article.productId,
        contenance: article.contenance,
        quantite: article.quantite,
        nom: ligne?.nom || produit?.nom || '',
        prix: Number.isFinite(ligne?.prixUnitaire) ? ligne.prixUnitaire : 0,
        estVenteFlash: flash,
      };
      if (flash) {
        stocke.campaignId = article.campaignId;
        if (article.flashId) stocke.flashId = article.flashId;
        if (Number.isFinite(ligne?.prixUnitaire)) stocke.prixFlash = ligne.prixUnitaire;
      }
      return stocke;
    });
  }

  function extraireArticlesCorps(corps) {
    if (!corps || typeof corps !== 'object' || Array.isArray(corps)) {
      return { ok: false, status: 400, error: 'DONNEES_INVALIDES', message: 'Corps de requête invalide' };
    }
    const clientOrderKey =
      typeof corps.clientOrderKey === 'string' ? corps.clientOrderKey.trim() : '';
    if (!identifiantSur(clientOrderKey, LONGUEUR_MAX_CLIENT_ORDER_KEY)) {
      return { ok: false, status: 400, error: 'CLIENT_ORDER_KEY_INVALIDE', message: 'Clé de commande invalide' };
    }
    if (!Array.isArray(corps.articles) || corps.articles.length === 0 || corps.articles.length > MAX_ARTICLES) {
      return { ok: false, status: 400, error: 'ARTICLES_INVALIDES', message: 'Articles invalides' };
    }
    return { ok: true, clientOrderKey, articles: corps.articles };
  }

  async function validerEtRecalculer(articles) {
    try {
      const recalcul = await recalculerMontantCommande({ articles });
      return { ok: true, recalcul };
    } catch (error) {
      return {
        ok: false,
        status: error.status || 400,
        error: error.code || 'RECALCUL_IMPOSSIBLE',
        message: error.message || 'Recalcul impossible',
      };
    }
  }

  function sessionRef(guestSessionId) {
    return db.collection(COLLECTION_SESSIONS).doc(guestSessionId);
  }

  function indexCommandeRef(guestOrderId) {
    return db.collection(COLLECTION_INDEX_COMMANDES).doc(empreinteSha256(guestOrderId));
  }

  async function consommerLimite({ type, identifiant, max, fenetreMs }) {
    const maintenant = maintenantMs();
    const ref = db.collection(COLLECTION_LIMITES).doc(empreinteSha256(`${type}:${identifiant}`));
    return db.runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      const data = snap.exists ? snap.data() || {} : {};
      const recents = (Array.isArray(data.requestTimestamps) ? data.requestTimestamps : [])
        .map((valeur) => {
          if (typeof valeur === 'number') return valeur;
          if (valeur && typeof valeur.toMillis === 'function') return valeur.toMillis();
          if (valeur instanceof Date) return valeur.getTime();
          return new Date(valeur).getTime();
        })
        .filter((valeur) => Number.isFinite(valeur) && valeur > maintenant - fenetreMs && valeur <= maintenant + 1000)
        .sort((a, b) => a - b);

      if (recents.length >= max) {
        const attente = Math.max(1, Math.ceil((recents[0] + fenetreMs - maintenant) / 1000));
        return { ok: false, status: 429, error: 'TROP_DE_REQUETES', retryAfterSeconds: attente };
      }

      recents.push(maintenant);
      transaction.set(ref, {
        type,
        requestTimestamps: recents,
        updatedAt: maintenant,
        expiresAt: new Date(maintenant + fenetreMs),
      });
      return { ok: true };
    });
  }

  async function limiterRequete(req, res, type, max, fenetreMs) {
    const resultat = await consommerLimite({
      type,
      identifiant: adresseConnexion(req),
      max,
      fenetreMs,
    });
    if (!resultat.ok) {
      res.set('Retry-After', String(resultat.retryAfterSeconds || 1));
      res.status(429).json({
        error: 'TROP_DE_REQUETES',
        retryAfterSeconds: resultat.retryAfterSeconds,
      });
      return false;
    }
    return true;
  }

  async function secretDejaLimite(req) {
    const maintenant = maintenantMs();
    const ref = db
      .collection(COLLECTION_LIMITES)
      .doc(empreinteSha256(`secret:${adresseConnexion(req)}`));
    const snap = await ref.get();
    const data = snap.exists ? snap.data() || {} : {};
    const recents = (Array.isArray(data.requestTimestamps) ? data.requestTimestamps : [])
      .map((valeur) => {
        if (typeof valeur === 'number') return valeur;
        if (valeur && typeof valeur.toMillis === 'function') return valeur.toMillis();
        if (valeur instanceof Date) return valeur.getTime();
        return new Date(valeur).getTime();
      })
      .filter((valeur) => Number.isFinite(valeur) && valeur > maintenant - limiteSecretFenetreMs && valeur <= maintenant + 1000);
    return recents.length >= limiteSecretMax;
  }

  async function enregistrerSecretInvalide(req) {
    return consommerLimite({
      type: 'secret',
      identifiant: adresseConnexion(req),
      max: limiteSecretMax,
      fenetreMs: limiteSecretFenetreMs,
    });
  }

  async function creerSession() {
    const guestSessionId = nouvelIdentifiantSession();
    const guestSessionSecret = nouveauSecretSession();
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + DUREE_SESSION_MS);

    await sessionRef(guestSessionId).create({
      secretHash: empreinteSha256(guestSessionSecret),
      status: STATUT_OUVERTE,
      claimedUid: null,
      nombreCommandes: 0,
      createdAt,
      updatedAt: createdAt,
      expiresAt,
      schemaVersion: SCHEMA_VERSION,
    });

    return {
      guestSessionId,
      guestSessionSecret,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async function chargerSessionPourSecret(guestSessionId, secret) {
    if (!identifiantSur(guestSessionId, 64) || typeof secret !== 'string' || secret.length < 32) {
      return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
    }
    const snap = await sessionRef(guestSessionId).get();
    if (!snap.exists) {
      return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
    }
    const session = snap.data() || {};
    if (!secretsEgaux(secret, session.secretHash)) {
      return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
    }
    return { ok: true, session, ref: snap.ref };
  }

  function refusStatutSession(session, maintenant) {
    if (session.status === STATUT_REVOQUEE) {
      return { http: 410, body: { error: 'SESSION_REVOQUEE' } };
    }
    if (session.status === STATUT_EXPIREE || sessionExpiree(session, maintenant)) {
      return { http: 410, body: { error: 'SESSION_EXPIREE' } };
    }
    if (session.status === STATUT_MIGREE) {
      return { http: 409, body: { error: 'SESSION_DEJA_MIGREE' } };
    }
    if (session.status !== STATUT_OUVERTE) {
      return { http: 409, body: { error: 'SESSION_INDISPONIBLE' } };
    }
    return null;
  }

  async function creerCommandeInvitee({ guestSessionId, secret, clientOrderKey, articles }) {
    const charge = await chargerSessionPourSecret(guestSessionId, secret);
    if (!charge.ok) return charge;

    const maintenant = maintenantMs();
    const refusPrealable = refusStatutSession(charge.session, maintenant);
    if (refusPrealable) {
      if (refusPrealable.body.error === 'SESSION_EXPIREE' && charge.session.status === STATUT_OUVERTE) {
        const refSessionExpiree = sessionRef(guestSessionId);
        return db.runTransaction(async (transaction) => {
          const sessionSnap = await transaction.get(refSessionExpiree);
          if (!sessionSnap.exists) {
            return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
          }
          const session = sessionSnap.data() || {};
          if (!secretsEgaux(secret, session.secretHash)) {
            return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
          }
          const refus = refusStatutSession(session, maintenant);
          if (refus) {
            if (refus.body.error === 'SESSION_EXPIREE' && session.status === STATUT_OUVERTE) {
              transaction.update(refSessionExpiree, {
                status: STATUT_EXPIREE,
                updatedAt: FieldValue.serverTimestamp(),
              });
            }
            return { ok: false, status: refus.http, error: refus.body.error };
          }
          return { ok: false, status: 409, error: 'SESSION_INDISPONIBLE' };
        });
      }
      return { ok: false, status: refusPrealable.http, error: refusPrealable.body.error };
    }

    const validation = extraireArticlesCorps({ clientOrderKey, articles });
    if (!validation.ok) return validation;

    const canon = canoniserArticles(validation.articles);
    if (!canon.ok) return canon;

    const articlesCanoniques = canon.articles;
    const contenuHash = empreinteContenu(articlesCanoniques);
    const recalculResultat = await validerEtRecalculer(articlesCanoniques);
    if (!recalculResultat.ok) return recalculResultat;

    const articlesStockes = articlesPourStockage(
      articlesCanoniques,
      recalculResultat.recalcul.detail,
    );
    if (articlesStockes.some((article) => !article.nom || !(article.prix > 0))) {
      return { ok: false, status: 500, error: 'Erreur interne' };
    }

    const indisponibles = await trouverProduitsIndisponibles(
      db,
      articlesCanoniques,
      productById,
    );
    if (indisponibles.length > 0) {
      return {
        ok: false,
        status: 409,
        ...reponseProduitIndisponible(indisponibles),
      };
    }

    const refSession = sessionRef(guestSessionId);
    const refCle = refSession.collection('cles').doc(validation.clientOrderKey);

    return db.runTransaction(async (transaction) => {
      const sessionSnap = await transaction.get(refSession);
      const cleSnap = await transaction.get(refCle);

      if (!sessionSnap.exists) {
        return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
      }
      const session = sessionSnap.data() || {};
      if (!secretsEgaux(secret, session.secretHash)) {
        return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
      }

      const refus = refusStatutSession(session, maintenant);
      if (refus) {
        if (refus.body.error === 'SESSION_EXPIREE' && session.status === STATUT_OUVERTE) {
          transaction.update(refSession, {
            status: STATUT_EXPIREE,
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        return { ok: false, status: refus.http, error: refus.body.error };
      }

      if (cleSnap.exists) {
        const cle = cleSnap.data() || {};
        if (cle.contenuHash !== contenuHash) {
          return { ok: false, status: 409, error: 'CLIENT_ORDER_KEY_CONFLICT' };
        }
        const commandeExistante = await transaction.get(
          refSession.collection('commandes').doc(String(cle.guestOrderId || '')),
        );
        if (!commandeExistante.exists) {
          return { ok: false, status: 500, error: 'Erreur interne' };
        }
        const data = commandeExistante.data() || {};
        return {
          ok: true,
          status: 200,
          body: {
            resultat: 'existante',
            guestOrderId: commandeExistante.id,
            montantIndicatifCents: data.montantIndicatifCents,
            articles: data.articles,
          },
        };
      }

      const nombreCommandes = Number(session.nombreCommandes || 0);
      if (!Number.isInteger(nombreCommandes) || nombreCommandes >= MAX_COMMANDES_PAR_SESSION) {
        return { ok: false, status: 409, error: 'LIMITE_COMMANDES_SESSION' };
      }

      const guestOrderId = nouvelIdentifiantCommandeInvitee();
      const montantIndicatifCents = recalculResultat.recalcul.montantCents;
      const refIndex = indexCommandeRef(guestOrderId);
      const indexSnap = await transaction.get(refIndex);
      if (indexSnap.exists) {
        return { ok: false, status: 500, error: 'Erreur interne' };
      }

      transaction.create(refSession.collection('commandes').doc(guestOrderId), {
        guestOrderId,
        guestSessionId,
        clientOrderKey: validation.clientOrderKey,
        contenuHash,
        articles: articlesStockes,
        montantIndicatifCents,
        statut: 'en_attente',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.create(refCle, {
        guestOrderId,
        contenuHash,
        createdAt: FieldValue.serverTimestamp(),
      });
      transaction.create(refIndex, {
        guestOrderId,
        guestSessionId,
        createdAt: FieldValue.serverTimestamp(),
      });
      transaction.update(refSession, {
        nombreCommandes: nombreCommandes + 1,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true,
        status: 201,
        body: {
          resultat: 'creee',
          guestOrderId,
          montantIndicatifCents,
          articles: articlesStockes,
        },
      };
    });
  }

  async function listerCommandes({ guestSessionId, secret }) {
    const charge = await chargerSessionPourSecret(guestSessionId, secret);
    if (!charge.ok) return charge;
    const maintenant = maintenantMs();
    const refus = refusStatutSession(charge.session, maintenant);
    if (refus) {
      return { ok: false, status: refus.http, error: refus.body.error };
    }

    const snapshot = await sessionRef(guestSessionId).collection('commandes').get();
    const commandes = snapshot.docs.map((docSnap) => {
      const data = docSnap.data() || {};
      return {
        guestOrderId: docSnap.id,
        articles: data.articles || [],
        montantIndicatifCents: data.montantIndicatifCents,
        statut: data.statut,
        commandeId: data.commandeId || null,
      };
    });
    return {
      ok: true,
      status: 200,
      body: {
        guestSessionId,
        status: charge.session.status,
        commandes,
      },
    };
  }

  async function revoquerSession({ guestSessionId, secret }) {
    if (!identifiantSur(guestSessionId, 64) || typeof secret !== 'string' || secret.length < 32) {
      return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
    }
    const refSession = sessionRef(guestSessionId);
    return db.runTransaction(async (transaction) => {
      const sessionSnap = await transaction.get(refSession);
      if (!sessionSnap.exists) {
        return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
      }
      const session = sessionSnap.data() || {};
      if (!secretsEgaux(secret, session.secretHash)) {
        return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
      }
      if (session.status === STATUT_REVOQUEE) {
        return { ok: true, status: 200, body: { resultat: 'revoquee', guestSessionId } };
      }
      if (session.status === STATUT_MIGREE) {
        return { ok: false, status: 409, error: 'SESSION_DEJA_MIGREE' };
      }
      transaction.update(refSession, {
        status: STATUT_REVOQUEE,
        updatedAt: FieldValue.serverTimestamp(),
        revokedAt: FieldValue.serverTimestamp(),
      });
      return { ok: true, status: 200, body: { resultat: 'revoquee', guestSessionId } };
    });
  }

  function documentCommandeDepuisInvitee({
    commandeId,
    uid,
    guestOrderId,
    guestSessionId,
    commandeInvitee,
    generationCompte,
  }) {
    const articles = Array.isArray(commandeInvitee.articles) ? commandeInvitee.articles : [];
    const totalCents = Number(commandeInvitee.montantIndicatifCents || 0);
    return {
      id: commandeId,
      userId: uid,
      generationCompte,
      guestOrderId,
      guestSessionId,
      temp: false,
      statut: 'en_attente',
      articles,
      total: totalCents / 100,
      adresseLivraison: {},
      clientSnapshot: { prenom: '', nom: '', email: '', telephone: '' },
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
  }

  function extraireCorpsCommandeCompte(corps) {
    if (!corps || typeof corps !== 'object' || Array.isArray(corps)) {
      return { ok: false, status: 400, error: 'DONNEES_INVALIDES', message: 'Corps de requête invalide' };
    }
    for (const cle of Object.keys(corps)) {
      if (!CHAMPS_CORPS_COMMANDE_COMPTE.has(cle)) {
        return { ok: false, status: 400, error: 'DONNEES_INVALIDES', message: 'Champ interdit' };
      }
    }
    return extraireArticlesCorps(corps);
  }

  function articlesPourRecalculCompte(articlesOriginaux, articlesCanoniques) {
    return articlesCanoniques.map((article, index) => {
      const original = Array.isArray(articlesOriginaux) ? articlesOriginaux[index] : null;
      if (original && Object.prototype.hasOwnProperty.call(original, 'prixFlash')) {
        return { ...article, prixFlash: original.prixFlash };
      }
      return article;
    });
  }

  function identifiantsCampagneCanoniques(articlesCanoniques) {
    const identifiants = [];
    const vus = new Set();
    for (const article of Array.isArray(articlesCanoniques) ? articlesCanoniques : []) {
      if (!articleRevendiqueFlashCanonique(article)) continue;
      const campaignId = typeof article.campaignId === 'string' ? article.campaignId.trim() : '';
      if (!campaignId || vus.has(campaignId)) continue;
      vus.add(campaignId);
      identifiants.push(campaignId);
    }
    return identifiants;
  }

  function refCleCommandeCompte(uid, generationCompte, clientOrderKey) {
    return db.collection(COLLECTION_CLES_COMMANDES_COMPTE).doc(
      empreinteSha256(`${uid}\n${generationCompte}\n${clientOrderKey}`),
    );
  }

  function controlerGenerationTransaction(generationSnap, uid, generationJeton, incarnationJeton) {
    if (!generationValide(generationJeton)) {
      return { ok: false, status: 403, error: 'CLAIM_GENERATION_ABSENT' };
    }
    if (!generationSnap.exists) {
      return { ok: false, status: 403, error: 'GENERATION_ABSENTE' };
    }
    const data = generationSnap.data() || {};
    if (String(data.uid || '') !== String(uid) || !generationValide(data.generation)) {
      return { ok: false, status: 409, error: 'GENERATION_INCOHERENTE' };
    }
    if (String(data.etat || '') !== ETAT_GENERATION_ACTIVE) {
      return { ok: false, status: 409, error: 'GENERATION_NON_ACTIVE' };
    }
    if (String(data.generation) !== String(generationJeton)) {
      return { ok: false, status: 403, error: 'CLAIM_GENERATION_INVALIDE' };
    }
    const incarnationStockee = String(data.incarnation || '');
    if (incarnationStockee) {
      if (!incarnationValide(incarnationJeton)) {
        return { ok: false, status: 403, error: 'CLAIM_INCARNATION_ABSENT' };
      }
      if (String(incarnationJeton) !== incarnationStockee) {
        return { ok: false, status: 403, error: 'CLAIM_INCARNATION_INVALIDE' };
      }
    }
    return { ok: true, generationCompte: String(data.generation) };
  }

  function texteProfil(valeur) {
    return typeof valeur === 'string' ? valeur : '';
  }

  async function lireClientSnapshotCompte(uid) {
    const snap = await db.collection('users').doc(String(uid)).get();
    if (!snap.exists) {
      return { prenom: '', nom: '', email: '', telephone: '' };
    }
    const data = snap.data() || {};
    return {
      prenom: texteProfil(data.prenom),
      nom: texteProfil(data.nom),
      email: texteProfil(data.email),
      telephone: texteProfil(data.telephone),
    };
  }

  function facturationIncomplete(data) {
    const adresse = data && typeof data.adresseLivraison === 'object' && data.adresseLivraison
      ? data.adresseLivraison
      : {};
    const adresseTexte = typeof adresse.adresse === 'string' ? adresse.adresse.trim() : '';
    const ville = typeof adresse.ville === 'string' ? adresse.ville.trim() : '';
    const codePostal = typeof adresse.codePostal === 'string' ? adresse.codePostal.trim() : '';
    return !adresseTexte || !ville || !codePostal;
  }

  function corpsCommandeCompte(resultat, commandeId, data) {
    return {
      resultat,
      commandeId,
      statut: data.statut,
      montantIndicatifCents: data.montantIndicatifCents,
      articles: data.articles,
      facturationRequise: facturationIncomplete(data),
    };
  }

  async function rejouerCommandeCompte({ uid, generationJeton, incarnationJeton, clientOrderKey, contenuHash }) {
    const refGeneration = refGenerationActive(uid);
    return db.runTransaction(async (transaction) => {
      const generationSnap = await transaction.get(refGeneration);
      const controle = controlerGenerationTransaction(generationSnap, uid, generationJeton, incarnationJeton);
      if (!controle.ok) return controle;

      const generationCompte = controle.generationCompte;
      const refCle = refCleCommandeCompte(uid, generationCompte, clientOrderKey);
      const cleSnap = await transaction.get(refCle);
      if (!cleSnap.exists) {
        return { ok: false, status: 500, error: 'Erreur interne' };
      }
      const cle = cleSnap.data() || {};
      if (String(cle.contenuHash || '') !== contenuHash) {
        return { ok: false, status: 409, error: 'CLIENT_ORDER_KEY_CONFLICT' };
      }
      const commandeExistante = await transaction.get(
        db.collection('commandes').doc(String(cle.commandeId || '')),
      );
      if (!commandeExistante.exists) {
        return { ok: false, status: 500, error: 'Erreur interne' };
      }
      const data = commandeExistante.data() || {};
      if (
        String(data.userId || '') !== String(uid)
        || String(data.generationCompte || '') !== generationCompte
      ) {
        return { ok: false, status: 500, error: 'Erreur interne' };
      }
      return {
        ok: true,
        status: 200,
        body: corpsCommandeCompte('existante', commandeExistante.id, data),
      };
    });
  }

  async function creerCommandeCompte({
    uid,
    generationJeton,
    incarnationJeton,
    corps,
    pauseAvantTransaction = false,
  }) {
    if (!uid) {
      return { ok: false, status: 401, error: 'Authentification requise' };
    }
    if (!generationValide(generationJeton)) {
      return { ok: false, status: 403, error: 'CLAIM_GENERATION_ABSENT' };
    }
    if (typeof trouverProduitsIndisponiblesTransaction !== 'function') {
      return { ok: false, status: 503, error: 'DISPONIBILITE_INDISPONIBLE' };
    }

    const validation = extraireCorpsCommandeCompte(corps);
    if (!validation.ok) return validation;

    const canon = canoniserArticles(validation.articles);
    if (!canon.ok) return canon;

    const articlesCanoniques = canon.articles;
    const contenuHash = empreinteContenu(articlesCanoniques);
    const refGeneration = refGenerationActive(uid);
    const generationSnapAvant = await refGeneration.get();
    const controleAvant = controlerGenerationTransaction(
      generationSnapAvant,
      uid,
      generationJeton,
      incarnationJeton,
    );
    if (!controleAvant.ok) return controleAvant;

    const refCleAvant = refCleCommandeCompte(uid, controleAvant.generationCompte, validation.clientOrderKey);
    const cleSnapAvant = await refCleAvant.get();
    if (cleSnapAvant.exists) {
      const cleAvant = cleSnapAvant.data() || {};
      if (String(cleAvant.contenuHash || '') !== contenuHash) {
        return { ok: false, status: 409, error: 'CLIENT_ORDER_KEY_CONFLICT' };
      }
      return rejouerCommandeCompte({
        uid,
        generationJeton,
        incarnationJeton,
        clientOrderKey: validation.clientOrderKey,
        contenuHash,
      });
    }

    const articlesRecalcul = articlesPourRecalculCompte(validation.articles, articlesCanoniques);
    const recalculResultat = await validerEtRecalculer(articlesRecalcul);
    if (!recalculResultat.ok) return recalculResultat;

    const articlesStockes = articlesPourStockage(
      articlesCanoniques,
      recalculResultat.recalcul.detail,
    );
    if (articlesStockes.some((article) => !article.nom || !(article.prix > 0))) {
      return { ok: false, status: 500, error: 'Erreur interne' };
    }

    const clientSnapshot = await lireClientSnapshotCompte(uid);
    const campaignIds = identifiantsCampagneCanoniques(articlesCanoniques);
    const montantIndicatifCents = recalculResultat.recalcul.montantCents;
    const total = Number((montantIndicatifCents / 100).toFixed(2));

    if (pauseAvantTransaction === true && process.env.MISSODORA_ENV === 'test') {
      console.log('PAUSE_AVANT_TRANSACTION_COMMANDE', uid);
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }

    return db.runTransaction(async (transaction) => {
      const generationSnap = await transaction.get(refGeneration);
      const controle = controlerGenerationTransaction(
        generationSnap,
        uid,
        generationJeton,
        incarnationJeton,
      );
      if (!controle.ok) return controle;

      const generationCompte = controle.generationCompte;
      const refCle = refCleCommandeCompte(uid, generationCompte, validation.clientOrderKey);
      const cleSnap = await transaction.get(refCle);

      if (cleSnap.exists) {
        const cle = cleSnap.data() || {};
        if (String(cle.contenuHash || '') !== contenuHash) {
          return { ok: false, status: 409, error: 'CLIENT_ORDER_KEY_CONFLICT' };
        }
        const commandeExistante = await transaction.get(
          db.collection('commandes').doc(String(cle.commandeId || '')),
        );
        if (!commandeExistante.exists) {
          return { ok: false, status: 500, error: 'Erreur interne' };
        }
        const data = commandeExistante.data() || {};
        if (
          String(data.userId || '') !== String(uid)
          || String(data.generationCompte || '') !== generationCompte
        ) {
          return { ok: false, status: 500, error: 'Erreur interne' };
        }
        return {
          ok: true,
          status: 200,
          body: corpsCommandeCompte('existante', commandeExistante.id, data),
        };
      }

      const indisponiblesTransaction = await trouverProduitsIndisponiblesTransaction(
        transaction,
        db,
        articlesCanoniques,
        productById,
      );
      if (indisponiblesTransaction.length > 0) {
        return {
          ok: false,
          status: 409,
          ...reponseProduitIndisponible(indisponiblesTransaction),
        };
      }

      if (campaignIds.length > 0) {
        if (typeof verifierCampagnePayable !== 'function') {
          return { ok: false, status: 503, error: 'CAMPAGNE_INDISPONIBLE' };
        }
        const maintenantMs = Date.now();
        for (const campaignId of campaignIds) {
          const campagneSnap = await transaction.get(
            db.collection('flash_sale_campaigns').doc(campaignId),
          );
          if (!campagneSnap.exists) {
            return { ok: false, status: 404, error: 'CAMPAGNE_INTROUVABLE' };
          }
          try {
            verifierCampagnePayable(campagneSnap.data(), maintenantMs);
          } catch (error) {
            return {
              ok: false,
              status: error.status || 409,
              error: error.code || 'CAMPAGNE_NON_PAYABLE',
              message: error.message,
            };
          }
        }
      }

      const commandeId = nouvelIdentifiantCommandeMigree();
      const refCommande = db.collection('commandes').doc(commandeId);
      const commandeSnap = await transaction.get(refCommande);
      if (commandeSnap.exists) {
        return { ok: false, status: 500, error: 'Erreur interne' };
      }

      const documentCommande = {
        id: commandeId,
        userId: uid,
        generationCompte,
        clientOrderKey: validation.clientOrderKey,
        contenuHash,
        temp: false,
        statut: 'en_attente',
        articles: articlesStockes,
        total,
        montantIndicatifCents,
        adresseLivraison: {},
        clientSnapshot,
        facturationComplete: false,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };

      transaction.create(refCommande, documentCommande);
      transaction.create(refCle, {
        uid,
        generationCompte,
        clientOrderKey: validation.clientOrderKey,
        commandeId,
        contenuHash,
        createdAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true,
        status: 201,
        body: corpsCommandeCompte('creee', commandeId, documentCommande),
      };
    });
  }

  async function migrerSession({ uid, generationJeton, incarnationJeton, guestSessionId, secret }) {
    if (!uid) {
      return { ok: false, status: 401, error: 'Authentification requise' };
    }
    if (!generationValide(generationJeton)) {
      return { ok: false, status: 403, error: 'CLAIM_GENERATION_ABSENT' };
    }
    if (!identifiantSur(guestSessionId, 64) || typeof secret !== 'string' || secret.length < 32) {
      return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
    }
    const maintenant = maintenantMs();
    const refSession = sessionRef(guestSessionId);
    const refGeneration = refGenerationActive(uid);

    return db.runTransaction(async (transaction) => {
      const sessionSnap = await transaction.get(refSession);
      const generationSnap = await transaction.get(refGeneration);
      if (!sessionSnap.exists) {
        return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
      }
      const session = sessionSnap.data() || {};
      if (!secretsEgaux(secret, session.secretHash)) {
        return { ok: false, status: 401, error: 'SESSION_INVALIDE' };
      }
      if (!generationSnap.exists) {
        return { ok: false, status: 403, error: 'GENERATION_ABSENTE' };
      }
      const generationData = generationSnap.data() || {};
      if (
        String(generationData.uid || '') !== String(uid)
        || !generationValide(generationData.generation)
      ) {
        return { ok: false, status: 409, error: 'GENERATION_INCOHERENTE' };
      }
      if (String(generationData.etat || '') !== ETAT_GENERATION_ACTIVE) {
        return { ok: false, status: 409, error: 'GENERATION_NON_ACTIVE' };
      }
      if (String(generationData.generation) !== String(generationJeton)) {
        return { ok: false, status: 403, error: 'CLAIM_GENERATION_INVALIDE' };
      }
      const incarnationStockee = String(generationData.incarnation || '');
      if (incarnationStockee) {
        if (!incarnationValide(incarnationJeton)) {
          return { ok: false, status: 403, error: 'CLAIM_INCARNATION_ABSENT' };
        }
        if (String(incarnationJeton) !== incarnationStockee) {
          return { ok: false, status: 403, error: 'CLAIM_INCARNATION_INVALIDE' };
        }
      }
      const generationCompte = String(generationData.generation);

      if (session.status === STATUT_REVOQUEE) {
        return { ok: false, status: 410, error: 'SESSION_REVOQUEE' };
      }
      if (session.status === STATUT_EXPIREE || sessionExpiree(session, maintenant)) {
        if (session.status === STATUT_OUVERTE) {
          transaction.update(refSession, {
            status: STATUT_EXPIREE,
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        return { ok: false, status: 410, error: 'SESSION_EXPIREE' };
      }

      if (session.status === STATUT_MIGREE) {
        if (String(session.claimedUid || '') !== uid) {
          return { ok: false, status: 409, error: 'SESSION_AUTRE_COMPTE' };
        }
        if (String(session.generationCompte || '') !== generationCompte) {
          return { ok: false, status: 409, error: 'SESSION_AUTRE_GENERATION' };
        }
        return {
          ok: true,
          status: 200,
          body: {
            resultat: 'existante',
            guestSessionId,
            claimedUid: uid,
            commandes: Array.isArray(session.commandesMigrees) ? session.commandesMigrees : [],
          },
        };
      }

      if (session.status !== STATUT_OUVERTE) {
        return { ok: false, status: 409, error: 'SESSION_INDISPONIBLE' };
      }

      const commandesSnap = await transaction.get(refSession.collection('commandes'));
      const lectures = [];
      for (const docSnap of commandesSnap.docs) {
        const guestOrderId = docSnap.id;
        const attributionRef = db
          .collection('attributions_commandes_invitees')
          .doc(empreinteSha256(guestOrderId));
        const attributionSnap = await transaction.get(attributionRef);
        const historique = await transaction.get(
          db.collection('commandes').where('guestOrderId', '==', guestOrderId),
        );
        const indexSnap = await transaction.get(indexCommandeRef(guestOrderId));
        lectures.push({
          docSnap,
          guestOrderId,
          attributionRef,
          attributionSnap,
          historique,
          indexSnap,
        });
      }

      for (const lecture of lectures) {
        if (lecture.attributionSnap.exists || !lecture.historique.empty) {
          return { ok: false, status: 409, error: 'ATTRIBUTION_EXISTANTE' };
        }
      }

      const generationSnapEcriture = await transaction.get(refGeneration);
      const generationEcriture = generationSnapEcriture.data() || {};
      if (
        !generationSnapEcriture.exists
        || String(generationEcriture.etat || '') !== ETAT_GENERATION_ACTIVE
        || String(generationEcriture.generation || '') !== generationCompte
        || String(generationEcriture.generation || '') !== String(generationJeton)
      ) {
        return { ok: false, status: 409, error: 'GENERATION_NON_ACTIVE' };
      }
      const incarnationEcriture = String(generationEcriture.incarnation || '');
      if (incarnationEcriture && String(incarnationJeton || '') !== incarnationEcriture) {
        return { ok: false, status: 409, error: 'GENERATION_NON_ACTIVE' };
      }

      const commandesMigrees = [];
      for (const lecture of lectures) {
        const commandeInvitee = lecture.docSnap.data() || {};
        const commandeId = nouvelIdentifiantCommandeMigree();
        transaction.create(
          db.collection('commandes').doc(commandeId),
          documentCommandeDepuisInvitee({
            commandeId,
            uid,
            guestOrderId: lecture.guestOrderId,
            guestSessionId,
            commandeInvitee,
            generationCompte,
          }),
        );
        transaction.create(lecture.attributionRef, {
          guestOrderId: lecture.guestOrderId,
          uid,
          commandeId,
          guestSessionId,
          generationCompte,
          createdAt: FieldValue.serverTimestamp(),
        });
        if (!lecture.indexSnap.exists) {
          transaction.create(indexCommandeRef(lecture.guestOrderId), {
            guestOrderId: lecture.guestOrderId,
            guestSessionId,
            createdAt: FieldValue.serverTimestamp(),
          });
        }
        transaction.update(lecture.docSnap.ref, {
          commandeId,
          statut: 'migree',
          updatedAt: FieldValue.serverTimestamp(),
        });
        commandesMigrees.push({ guestOrderId: lecture.guestOrderId, commandeId });
      }

      transaction.update(refSession, {
        status: STATUT_MIGREE,
        claimedUid: uid,
        generationCompte,
        commandesMigrees,
        migratedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true,
        status: 201,
        body: {
          resultat: 'migree',
          guestSessionId,
          claimedUid: uid,
          commandes: commandesMigrees,
        },
      };
    });
  }

  async function supprimerSousCollection(refParent, nom) {
    const snapshot = await refParent.collection(nom).get();
    const docs = snapshot.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      for (const docSnap of docs.slice(i, i + 400)) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
    }
  }

  // Firestore TTL n'est pas active par le seul champ expiresAt.
  // Une politique TTL Console/gcloud sur sessions_invitees.expiresAt
  // supprimerait le document parent sans supprimer les sous-collections
  // commandes/ et cles/. Cette fonction applicative reste le nettoyage
  // coherent : sessions expirees non migrees + sous-collections.
  // Les sessions migrees, les commandes de premier niveau et les
  // attributions historiques sont conservees.
  async function nettoyerSessionsExpirees({ limite = 20 } = {}) {
    const maintenant = new Date();
    const snapshot = await db
      .collection(COLLECTION_SESSIONS)
      .where('expiresAt', '<=', maintenant)
      .limit(Math.max(1, Math.min(Number(limite) || 20, 50)))
      .get();

    let nettoyees = 0;
    for (const docSnap of snapshot.docs) {
      const session = docSnap.data() || {};
      if (session.status === STATUT_MIGREE) {
        continue;
      }
      await supprimerSousCollection(docSnap.ref, 'commandes');
      await supprimerSousCollection(docSnap.ref, 'cles');
      await docSnap.ref.delete();
      nettoyees += 1;
    }
    return { examinees: snapshot.size, nettoyees };
  }

  async function invaliderSessionsCompteSupprime(uid, generationAttendue, options = {}) {
    if (!uid) return { misesAJour: 0 };
    const generation = String(generationAttendue || '');
    const snapshot = await db.collection(COLLECTION_SESSIONS).where('claimedUid', '==', uid).get();
    const docs = snapshot.docs.filter((docSnap) => (docSnap.data() || {}).status === STATUT_MIGREE);
    if (process.env.MISSODORA_ENV === 'test' && Number(options.pauseAvantEcritureMs) > 0) {
      console.log('PAUSE_AVANT_ECRITURE_INVALIDATION', uid);
      await new Promise((resolve) => setTimeout(resolve, Number(options.pauseAvantEcritureMs)));
    }
    let misesAJour = 0;
    for (const docSnap of docs) {
      const misAJour = await db.runTransaction(async (transaction) => {
        const snap = await transaction.get(docSnap.ref);
        if (!snap.exists) return false;
        const data = snap.data() || {};
        if (String(data.status || '') !== STATUT_MIGREE) return false;
        if (String(data.claimedUid || '') !== String(uid)) return false;
        const generationSession = data.generationCompte;
        const absente = generationSession === undefined || generationSession === null || generationSession === '';
        if (!absente && (!generation || String(generationSession) !== generation)) return false;
        transaction.update(docSnap.ref, {
          secretHash: '',
          secretInvalide: true,
          compteSupprime: true,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return true;
      });
      if (misAJour) misesAJour += 1;
    }
    return { misesAJour };
  }

  function repondreErreur(res, resultat) {
    const status = resultat.status || 500;
    const corps = { error: resultat.error || 'Erreur interne' };
    if (resultat.message) corps.message = resultat.message;
    if (resultat.produits) corps.produits = resultat.produits;
    return res.status(status).json(corps);
  }

  async function traiterSecretInvalide(req, res, resultat) {
    if (resultat.status === 401 && resultat.error === 'SESSION_INVALIDE') {
      const limite = await enregistrerSecretInvalide(req);
      if (!limite.ok) {
        res.set('Retry-After', String(limite.retryAfterSeconds || 1));
        return res.status(429).json({
          error: 'TROP_DE_REQUETES',
          retryAfterSeconds: limite.retryAfterSeconds,
        });
      }
    }
    return repondreErreur(res, resultat);
  }

  function enregistrerRoutes(app) {
    app.post('/invite/sessions', async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({ error: 'Base de données indisponible' });
        }
        if (!(await limiterRequete(req, res, 'creation', limiteCreationMax, limiteCreationFenetreMs))) {
          return undefined;
        }
        if (req.body && (req.body.uid || req.body.claimedUid || req.body.userId)) {
          return res.status(400).json({ error: 'DONNEES_INVALIDES' });
        }
        const session = await creerSession();
        return res.status(201).json(session);
      } catch (error) {
        console.error('[SESSION INVITEE] Création impossible');
        return res.status(500).json({ error: 'Erreur interne' });
      }
    });

    app.post('/invite/commandes', async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({ error: 'Base de données indisponible' });
        }
        if (!(await limiterRequete(req, res, 'requetes', limiteRequetesMax, limiteRequetesFenetreMs))) {
          return undefined;
        }
        if (await secretDejaLimite(req)) {
          res.set('Retry-After', '1');
          return res.status(429).json({ error: 'TROP_DE_REQUETES', retryAfterSeconds: 1 });
        }
        const { sessionId, secret } = lireSecretDepuisRequete(req);
        const resultat = await creerCommandeInvitee({
          guestSessionId: sessionId,
          secret,
          clientOrderKey: req.body?.clientOrderKey,
          articles: req.body?.articles,
        });
        if (!resultat.ok) return traiterSecretInvalide(req, res, resultat);
        return res.status(resultat.status).json(resultat.body);
      } catch (error) {
        console.error('[SESSION INVITEE] Création de commande impossible');
        return res.status(500).json({ error: 'Erreur interne' });
      }
    });

    app.get('/invite/commandes', async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({ error: 'Base de données indisponible' });
        }
        if (!(await limiterRequete(req, res, 'requetes', limiteRequetesMax, limiteRequetesFenetreMs))) {
          return undefined;
        }
        if (await secretDejaLimite(req)) {
          res.set('Retry-After', '1');
          return res.status(429).json({ error: 'TROP_DE_REQUETES', retryAfterSeconds: 1 });
        }
        const { sessionId, secret } = lireSecretDepuisRequete(req);
        const resultat = await listerCommandes({ guestSessionId: sessionId, secret });
        if (!resultat.ok) return traiterSecretInvalide(req, res, resultat);
        return res.status(resultat.status).json(resultat.body);
      } catch (error) {
        console.error('[SESSION INVITEE] Lecture impossible');
        return res.status(500).json({ error: 'Erreur interne' });
      }
    });

    app.post('/invite/sessions/revoke', async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({ error: 'Base de données indisponible' });
        }
        if (!(await limiterRequete(req, res, 'requetes', limiteRequetesMax, limiteRequetesFenetreMs))) {
          return undefined;
        }
        if (await secretDejaLimite(req)) {
          res.set('Retry-After', '1');
          return res.status(429).json({ error: 'TROP_DE_REQUETES', retryAfterSeconds: 1 });
        }
        const { sessionId, secret } = lireSecretDepuisRequete(req);
        const resultat = await revoquerSession({ guestSessionId: sessionId, secret });
        if (!resultat.ok) return traiterSecretInvalide(req, res, resultat);
        return res.status(resultat.status).json(resultat.body);
      } catch (error) {
        console.error('[SESSION INVITEE] Révocation impossible');
        return res.status(500).json({ error: 'Erreur interne' });
      }
    });

    app.post('/commandes', requireUser, async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({ error: 'Base de données indisponible' });
        }
        const resultat = await creerCommandeCompte({
          uid: req.uid,
          generationJeton: req.missodoraGeneration,
          incarnationJeton: req.missodoraIncarnation,
          corps: req.body,
          pauseAvantTransaction:
            process.env.MISSODORA_ENV === 'test'
            && String(req.get('x-missodora-test-pause-avant-transaction-commande') || '') === '1',
        });
        if (!resultat.ok) return repondreErreur(res, resultat);
        return res.status(resultat.status).json(resultat.body);
      } catch (error) {
        console.error('[COMMANDE COMPTE] Création impossible');
        return res.status(500).json({ error: 'Erreur interne' });
      }
    });

    app.post('/commandes/migration-session', requireUser, async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({ error: 'Base de données indisponible' });
        }
        if (req.body && (req.body.uid || req.body.claimedUid || req.body.userId)) {
          return res.status(400).json({ error: 'DONNEES_INVALIDES' });
        }
        const guestSessionId = String(req.body?.guestSessionId || '').trim();
        const secret = String(req.body?.guestSessionSecret || '');
        const resultat = await migrerSession({
          uid: req.uid,
          generationJeton: req.missodoraGeneration,
          incarnationJeton: req.missodoraIncarnation,
          guestSessionId,
          secret,
        });
        if (!resultat.ok) return repondreErreur(res, resultat);
        return res.status(resultat.status).json(resultat.body);
      } catch (error) {
        console.error('[SESSION INVITEE] Migration impossible');
        return res.status(500).json({ error: 'Erreur interne' });
      }
    });
  }

  return {
    enregistrerRoutes,
    creerSession,
    creerCommandeInvitee,
    migrerSession,
    empreinteSha256,
    nettoyerSessionsExpirees,
    invaliderSessionsCompteSupprime,
    lireGenerationActive,
    initialiserGenerationCompte,
    marquerClaimGenerationEcrit,
    verrouillerGenerationSuppression,
    restaurerGenerationActive,
    marquerGenerationSupprimee,
  };
}

module.exports = {
  creerModuleSessionsInvitees,
  COLLECTION_SESSIONS,
  COLLECTION_INDEX_COMMANDES,
  MAX_COMMANDES_PAR_SESSION,
  DUREE_SESSION_MS,
};
